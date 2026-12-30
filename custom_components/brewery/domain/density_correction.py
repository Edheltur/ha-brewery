"""Mass balance for gravity correction of wort normalized to 20 °C."""

from dataclasses import dataclass
from decimal import Decimal
from math import isfinite

from .density import extract_from_sg
from .tempered_volumes import WATER_DENSITY_AT_20_C

MIN_SG = 1.010
MAX_SG = 1.150


def in_correction_range(sg: float) -> bool:
    """Check the inclusive range agreed for automatic recommendations."""
    return MIN_SG <= sg <= MAX_SG


def close_to_target(sg: float, target_sg: float) -> bool:
    """Compare the SG difference without floating-point cancellation at the boundary."""
    return abs(Decimal(str(sg)) - Decimal(str(target_sg))) <= Decimal("0.001")


@dataclass(frozen=True, slots=True)
class DensityCorrection:
    """A positive dose and the modeled final volume at 20 °C."""

    added_kg: float
    final_volume_l: float


def density_correction(
    volume_l: float, sg: float, target_sg: float, *, extract_fraction: float
) -> DensityCorrection | None:
    """Calculate a dose with known soluble extract fraction (zero for water)."""
    if not (
        isfinite(volume_l)
        and volume_l > 0
        and in_correction_range(sg)
        and in_correction_range(target_sg)
        and 0 <= extract_fraction <= 1
    ):
        return None

    p1 = extract_from_sg(sg) / 100
    p2 = extract_from_sg(target_sg) / 100
    difference = target_sg - sg
    concentration_difference = extract_fraction - p2
    if difference * concentration_difference <= 0:
        return None

    mass_kg = volume_l * WATER_DENSITY_AT_20_C * sg
    added_kg = mass_kg * ((p2 - p1) / concentration_difference)
    final_volume_l = (mass_kg + added_kg) / (WATER_DENSITY_AT_20_C * target_sg)
    if not (isfinite(added_kg) and added_kg > 0 and isfinite(final_volume_l)):
        return None
    return DensityCorrection(added_kg, final_volume_l)


def boil_down_volume(volume_l: float, sg: float, target_sg: float) -> float | None:
    """Find the smaller V20 at target gravity with the same dissolved extract mass."""
    if not (
        isfinite(volume_l)
        and volume_l > 0
        and in_correction_range(sg)
        and in_correction_range(target_sg)
        and sg < target_sg
    ):
        return None
    ratio = (sg * extract_from_sg(sg)) / (target_sg * extract_from_sg(target_sg))
    target_l = volume_l * ratio
    return target_l if 0 < target_l < volume_l else None
