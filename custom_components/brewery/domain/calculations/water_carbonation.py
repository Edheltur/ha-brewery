"""Equilibrium of dissolved CO₂ in pure water, using Weiss (1974), S=0."""

from math import exp, inf, log, nextafter

from .carbonation import NoNonnegativeGaugePressure, OutsideEquilibriumRange

_ATMOSPHERE_BAR = 1.01325
_MAX_GAUGE_BAR = 3.5
_MAX_VOLS = 3.2


def _vols_per_bar(temperature_c: float) -> float:
    if not 0 <= temperature_c <= 25:
        raise OutsideEquilibriumRange("Water temperature must be within 0–25 °C")
    reduced_temperature = (temperature_c + 273.15) / 100
    mol_per_liter_per_atm = exp(
        -58.0931 + 90.5069 / reduced_temperature + 22.294 * log(reduced_temperature)
    )
    return mol_per_liter_per_atm * 44.0095 / 1.969 / _ATMOSPHERE_BAR


def water_equilibrium_vols(
    temperature_c: float, gauge_pressure_bar: float, *, co2_fraction: float
) -> float:
    """Estimate dissolved CO₂ with a known wet gas-phase mole fraction."""
    factor = _vols_per_bar(temperature_c)
    if not 0 <= gauge_pressure_bar <= _MAX_GAUGE_BAR or not 0 <= co2_fraction <= 1:
        raise OutsideEquilibriumRange("Pressure or CO₂ fraction is outside the range")
    vols = (factor * co2_fraction) * (gauge_pressure_bar + _ATMOSPHERE_BAR)
    if vols > nextafter(_MAX_VOLS, inf):
        raise OutsideEquilibriumRange("Carbonation is above 3.2 vols")
    return min(vols, _MAX_VOLS)


def water_equilibrium_gauge_bar(
    temperature_c: float, target_vols: float, *, co2_fraction: float
) -> float:
    """Return gauge pressure at a known, nonzero gas-phase CO₂ fraction."""
    factor = _vols_per_bar(temperature_c)
    if not 0 <= target_vols <= _MAX_VOLS or not 0 < co2_fraction <= 1:
        raise OutsideEquilibriumRange(
            "Carbonation or CO₂ fraction is outside the range"
        )
    factor *= co2_fraction
    gauge_bar = (target_vols - factor * _ATMOSPHERE_BAR) / factor
    if gauge_bar < 0:
        raise NoNonnegativeGaugePressure("Target requires negative gauge pressure")
    if target_vols > factor * (_MAX_GAUGE_BAR + _ATMOSPHERE_BAR):
        raise OutsideEquilibriumRange("Gauge pressure must be within 0–3.5 bar")
    return min(gauge_bar, _MAX_GAUGE_BAR)
