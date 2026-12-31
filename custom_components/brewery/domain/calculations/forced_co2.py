"""Theoretical external CO₂ for forced carbonation of one beer portion."""

from dataclasses import dataclass
from math import isfinite
from sys import float_info
from typing import Literal

from custom_components.brewery.domain.calculations.carbonation import (
    NoNonnegativeGaugePressure,
    OutsideEquilibriumRange,
    equilibrium_carbonation_vols,
    equilibrium_gauge_pressure,
)
from custom_components.brewery.domain.calculations.water_carbonation import (
    water_equilibrium_gauge_bar,
    water_equilibrium_vols,
)
from custom_components.brewery.domain.quantities import GaugePressure
from custom_components.brewery.models.generated.batch import (
    ForcedCO2RequestInputs,
    ForcedCO2Result,
)

_ATMOSPHERE_BAR = 1.01325
_GRAMS_PER_LITER_PER_VOL = 1.969
_MOLAR_MASS_OVER_GAS_CONSTANT = 44.0095 / 0.08314462618


@dataclass(frozen=True, slots=True)
class ForcedCO2Inputs:
    """Volumes in liters, actual starting gauge pressure in bar and beer T in °C."""

    liquid_initial_l: float
    liquid_target_l: float
    target_temperature_c: float
    target_vols: float
    initial_temperature_c: float | None = None
    initial_pressure_bar: float | None = None
    initial_co2_fraction: float | None = None
    target_co2_fraction: float | None = None
    headspace_initial_l: float | None = None
    headspace_target_l: float | None = None
    residual_source: Literal[
        "manual_measurement", "manual_estimate", "equilibrium", "unknown"
    ] = "unknown"
    residual_vols: float | None = None


@dataclass(frozen=True, slots=True)
class ForcedCO2Calculation:
    """Unrounded signed changes and optional complete mass requirement."""

    reason: (
        Literal["unknown_headspace", "unknown_residual", "outside_model", "unknown_gas"]
        | None
    ) = None
    residual_vols: float | None = None
    limited_estimate: bool = False
    liquid_delta_g: float | None = None
    gas_delta_g: float | None = None
    required_g: float | None = None
    excess_g: float | None = None


def _validate_inputs(inputs: ForcedCO2Inputs) -> None:
    for value in (
        inputs.liquid_initial_l,
        inputs.liquid_target_l,
        inputs.initial_temperature_c,
        inputs.target_temperature_c,
        inputs.initial_pressure_bar,
        inputs.target_vols,
        inputs.initial_co2_fraction,
        inputs.target_co2_fraction,
        inputs.headspace_initial_l,
        inputs.headspace_target_l,
        inputs.residual_vols,
    ):
        if value is not None and (
            isinstance(value, bool) or not -float_info.max <= value <= float_info.max
        ):
            raise ValueError("Forced carbonation inputs must be finite numbers")
    fraction = inputs.initial_co2_fraction
    gas_initial = inputs.headspace_initial_l
    gas_target = inputs.headspace_target_l
    residual = inputs.residual_vols
    if (
        min(inputs.liquid_initial_l, inputs.liquid_target_l) <= 0
        or (fraction is not None and not 0 <= fraction <= 1)
        or (
            inputs.target_co2_fraction is not None
            and not 0 <= inputs.target_co2_fraction <= 1
        )
        or (gas_initial is not None and gas_initial < 0)
        or (gas_target is not None and gas_target < 0)
        or (residual is not None and residual < 0)
    ):
        raise ValueError("Invalid forced carbonation balance inputs")


def calculate_forced_co2(
    inputs: ForcedCO2Inputs, *, pure_water: bool = False
) -> ForcedCO2Calculation:
    """Resolve the liquid balance before attempting the optional gas balance."""
    _validate_inputs(inputs)
    initial_temperature = inputs.initial_temperature_c
    initial_pressure = inputs.initial_pressure_bar
    fraction = inputs.initial_co2_fraction
    gas_initial = inputs.headspace_initial_l
    gas_target = inputs.headspace_target_l
    residual = inputs.residual_vols
    if (
        (initial_temperature is not None and not 0 <= initial_temperature <= 25)
        or (initial_pressure is not None and not 0 <= initial_pressure <= 3.5)
        or not 1.5 <= inputs.target_vols <= 3.2
    ):
        return ForcedCO2Calculation(reason="outside_model")
    target_fraction = inputs.target_co2_fraction if pure_water else 1.0
    if target_fraction is None:
        return ForcedCO2Calculation(reason="unknown_gas")
    try:
        target_pressure = (
            water_equilibrium_gauge_bar(
                inputs.target_temperature_c,
                inputs.target_vols,
                co2_fraction=target_fraction,
            )
            if pure_water
            else equilibrium_gauge_pressure(
                {"value": inputs.target_temperature_c, "unit": "C"},
                {"value": inputs.target_vols, "unit": "vols"},
            ).magnitude_in("bar")
        )
        limited = False
        match inputs.residual_source:
            case "equilibrium":
                residual = None
                if (
                    (fraction == 1 or (pure_water and fraction is not None))
                    and initial_temperature is not None
                    and initial_pressure is not None
                ):
                    residual = (
                        water_equilibrium_vols(
                            initial_temperature, initial_pressure, co2_fraction=fraction
                        )
                        if pure_water and fraction is not None
                        else equilibrium_carbonation_vols(
                            {"value": initial_temperature, "unit": "C"},
                            GaugePressure({"value": initial_pressure, "unit": "bar"}),
                        )
                    )
                    limited = residual < 1.5
            case "unknown":
                residual = None
            case "manual_measurement" | "manual_estimate":
                pass
            case _:
                raise ValueError("Unknown residual CO₂ source")
    except OutsideEquilibriumRange, NoNonnegativeGaugePressure:
        return ForcedCO2Calculation(reason="outside_model")
    if residual is None:
        return ForcedCO2Calculation(reason="unknown_residual")

    liquid_delta = _GRAMS_PER_LITER_PER_VOL * (
        inputs.liquid_target_l * inputs.target_vols - inputs.liquid_initial_l * residual
    )
    if not isfinite(liquid_delta):
        return ForcedCO2Calculation(reason="outside_model")
    initial_inventory = None
    if gas_initial == 0:
        initial_inventory = 0.0
    elif (
        gas_initial is not None
        and fraction is not None
        and initial_temperature is not None
        and initial_pressure is not None
    ):
        initial_inventory = (
            fraction
            * (initial_pressure + _ATMOSPHERE_BAR)
            * gas_initial
            / (initial_temperature + 273.15)
        )
    if initial_inventory is None or gas_target is None:
        return ForcedCO2Calculation(
            reason="unknown_headspace",
            residual_vols=residual,
            limited_estimate=limited,
            liquid_delta_g=liquid_delta,
        )
    gas_delta = _MOLAR_MASS_OVER_GAS_CONSTANT * (
        (target_pressure + _ATMOSPHERE_BAR)
        * target_fraction
        * gas_target
        / (inputs.target_temperature_c + 273.15)
        - initial_inventory
    )
    total = liquid_delta + gas_delta
    if not isfinite(total):
        return ForcedCO2Calculation(reason="outside_model")
    return ForcedCO2Calculation(
        residual_vols=residual,
        limited_estimate=limited,
        liquid_delta_g=liquid_delta,
        gas_delta_g=gas_delta,
        required_g=max(0.0, total),
        excess_g=max(0.0, -total),
    )


def forced_co2_preview(
    inputs: ForcedCO2RequestInputs, basis: str = "beer"
) -> ForcedCO2Result:
    """Return the versioned representation shared by preview and storage."""
    if basis == "beer" and "target_co2_fraction" in inputs:
        raise ValueError("A target CO₂ fraction requires forced carbonation of water")
    if basis == "unqualified_juice":
        return {
            "model": "forced-co2-juice-unavailable-v1",
            "limited_estimate": False,
            "reason": "unqualified_juice",
        }
    if basis == "unqualified_water":
        return {
            "model": "forced-co2-water-weiss-v1",
            "limited_estimate": False,
            "reason": "unqualified_water",
        }
    pure_water = basis == "pure_water"
    result = calculate_forced_co2(ForcedCO2Inputs(**inputs), pure_water=pure_water)
    response: ForcedCO2Result = {
        "model": "forced-co2-water-weiss-v1" if pure_water else "forced-co2-v1",
        "limited_estimate": result.limited_estimate,
    }
    if result.reason is not None:
        response["reason"] = result.reason
    if result.residual_vols is not None:
        response["residual_vols"] = result.residual_vols
    if result.liquid_delta_g is not None:
        response["liquid_delta_g"] = result.liquid_delta_g
    if result.gas_delta_g is not None:
        response["gas_delta_g"] = result.gas_delta_g
    if result.required_g is not None:
        response["required_g"] = result.required_g
    if result.excess_g is not None:
        response["excess_g"] = result.excess_g
    return response
