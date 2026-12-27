"""Liquid-phase CO₂ balance for priming a confirmed beer portion."""

from math import isfinite
from sys import float_info

from custom_components.brewery.domain.calculations.carbonation import (
    OutsideEquilibriumRange,
    equilibrium_carbonation_vols,
)
from custom_components.brewery.domain.quantities import GaugePressure
from custom_components.brewery.models.generated.batch import Priming, PrimingCalculation

_FACTORS = {
    "sucrose": 3.828615,
    "dextrose_anhydrous": 4.030118,
    "dextrose_monohydrate": 4.433123,
}


def calculate_priming(
    priming: Priming, volume_l: float | None, target_vols: float | None
) -> PrimingCalculation:
    """Calculate an unrounded mass and retain the evidence for the recommendation."""
    result: PrimingCalculation = {"model": "priming-v1"}
    factor = _FACTORS.get(priming["primer"])
    if factor is not None:
        result["factor"] = factor
    for value in (
        volume_l,
        target_vols,
        priming.get("residual_vols"),
        priming.get("temperature_c"),
        priming.get("pressure_bar"),
        priming.get("actual_mass_g"),
    ):
        if value is not None and (
            isinstance(value, bool) or not -float_info.max <= value <= float_info.max
        ):
            raise ValueError("Priming values must be finite numbers")

    try:
        residual = _residual_vols(priming)
    except OutsideEquilibriumRange:
        residual = None
        result["reason"] = "outside_model"
    if residual is not None:
        result["residual_vols"] = residual
        if priming["source"] in {"atmospheric", "closed"}:
            result["limited_estimate"] = residual < 1.5

    if priming["fermentation"] == "unfinished":
        result["reason"] = "fermentation_unfinished"
    elif factor is None:
        result["reason"] = "other_primer"
    elif "reason" in result:
        return result
    elif residual is None or volume_l is None or target_vols is None:
        result["reason"] = "missing_inputs"
    elif volume_l <= 0 or not 1.5 <= target_vols <= 3.2:
        result["reason"] = "outside_model"
    elif residual >= target_vols:
        result["mass_g"] = 0.0
        result["reason"] = (
            "target_reached" if residual == target_vols else "target_exceeded"
        )
    else:
        mass = (target_vols - residual) * volume_l * factor
        if isfinite(mass):
            result["mass_g"] = mass
        else:
            result["reason"] = "outside_model"
    return result


def _residual_vols(priming: Priming) -> float | None:
    if "source_at" not in priming:
        return None
    match priming["source"]:
        case "manual_measurement" | "manual_estimate":
            residual = priming.get("residual_vols")
            if residual is not None and residual < 0:
                raise ValueError("Residual CO₂ must be nonnegative")
            return residual
        case "atmospheric" | "closed":
            temperature = priming.get("temperature_c")
            pressure = (
                0.0
                if priming["source"] == "atmospheric"
                else priming.get("pressure_bar")
            )
            if temperature is not None and pressure is not None:
                return equilibrium_carbonation_vols(
                    {"value": temperature, "unit": "C"},
                    GaugePressure({"value": pressure, "unit": "bar"}),
                )
    return None
