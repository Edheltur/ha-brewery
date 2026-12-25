"""Haffmans equilibrium carbonation for beer under a CO₂ atmosphere."""

from math import exp, fma

from custom_components.brewery.domain.quantities import GaugePressure, temperature_c
from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
    CarbonationType,
    TemperatureType,
)

_ATMOSPHERE_BAR = 1.01325
_CO2_GRAMS_PER_LITER_PER_VOL = 1.969
_MAX_GAUGE_BAR = 3.5
_MAX_VOLS = 3.2


class OutsideEquilibriumRange(ValueError):
    """The input or result is outside the supported equilibrium range."""


class NoNonnegativeGaugePressure(ValueError):
    """The target would require a negative gauge pressure."""


def _vols_per_bar(temperature: TemperatureType) -> float:
    celsius = temperature_c(temperature)
    if not 0 <= celsius <= 25:
        raise OutsideEquilibriumRange("Beer temperature must be within 0–25 °C")
    return (10 / _CO2_GRAMS_PER_LITER_PER_VOL) * exp(
        -10.73797 + 2617.25 / (celsius + 273.15)
    )


def _gauge_pressure(factor: float, vols: float) -> GaugePressure:
    pressure_bar = (vols - factor * _ATMOSPHERE_BAR) / factor
    if pressure_bar < 0:
        raise NoNonnegativeGaugePressure("Target requires negative gauge pressure")
    if pressure_bar > _MAX_GAUGE_BAR:
        raise OutsideEquilibriumRange("Gauge pressure must be within 0–3.5 bar")
    return GaugePressure({"value": pressure_bar, "unit": "bar"})


def equilibrium_carbonation_vols(
    temperature: TemperatureType, gauge_pressure: GaugePressure
) -> float:
    """Estimate dissolved CO₂ in vols from gauge pressure and beer temperature."""
    factor = _vols_per_bar(temperature)
    pressure = gauge_pressure.to_dict()
    limit = _gauge_pressure(factor, _MAX_VOLS).magnitude_in(pressure["unit"])
    # Compare in the original unit so converted endpoint values stay inclusive.
    if not 0 <= pressure["value"] <= limit:
        raise OutsideEquilibriumRange("Gauge pressure is outside the equilibrium range")
    at_zero_pressure = factor * _ATMOSPHERE_BAR
    # Evaluate the same linear relation between its endpoints in this unit.
    return fma(
        pressure["value"] / limit, _MAX_VOLS - at_zero_pressure, at_zero_pressure
    )


def equilibrium_gauge_pressure(
    temperature: TemperatureType, carbonation: CarbonationType
) -> GaugePressure:
    """Calculate gauge pressure for a CO₂ concentration at beer temperature."""
    factor = _vols_per_bar(temperature)
    value = carbonation["value"]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError("Expected a numeric carbonation magnitude")
    match carbonation["unit"]:
        case "vols":
            units_per_vol = 1.0
        case "g/l":
            units_per_vol = _CO2_GRAMS_PER_LITER_PER_VOL
        case _:
            raise ValueError("Unsupported carbonation unit")

    if not 0 <= value <= _MAX_VOLS * units_per_vol:
        raise OutsideEquilibriumRange("Carbonation must be within 0–3.2 vols")
    at_zero_pressure = factor * _ATMOSPHERE_BAR
    if value == at_zero_pressure * units_per_vol:
        return GaugePressure({"value": 0.0, "unit": "bar"})
    if value < at_zero_pressure * units_per_vol:
        raise NoNonnegativeGaugePressure("Target requires negative gauge pressure")
    return _gauge_pressure(factor, value / units_per_vol)
