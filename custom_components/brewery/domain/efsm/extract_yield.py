"""Calculate wort extract and translate declared fermentable yields."""

# ruff: noqa: TID252

from math import isfinite
from typing import TYPE_CHECKING

from ..density import extract_from_sg, gravity_sg
from ..quantities import Mass, is_mass
from ..tempered_volumes import WATER_DENSITY_AT_20_C

if TYPE_CHECKING:
    from collections.abc import Sequence

    from ...models.generated.vendor.beerjson.fermentable import (
        FermentableAdditionType,
        YieldType,
    )

# Gravity points of the sucrose reference for pounds and US gallons.
_SUCROSE_PPG = 46.2


def _extract_fraction(declared: YieldType) -> float | None:
    if "potential" in declared:
        potential = declared["potential"]
        sg = gravity_sg(potential["value"], potential["unit"])
        fraction = (sg - 1) * 1000 / _SUCROSE_PPG if sg is not None else None
        # The reference SG and BeerJSON potential are commonly rounded to points.
        if fraction is not None and 0 <= fraction <= 1 + 1e-12:
            return min(fraction, 1.0)
    for value in (declared.get("fine_grind"), declared.get("coarse_grind")):
        if value is not None and 0 <= value["value"] <= 100:
            return value["value"] / 100
    return None


def extract_potential_kg(addition: FermentableAdditionType) -> float | None:
    """Estimate declared extract from a mass-based recipe addition."""
    amount = addition["amount"]
    if amount["value"] == 0:
        return 0.0
    if not is_mass(amount) or amount["value"] < 0:
        return None
    fraction = _extract_fraction(addition["yield"])
    if fraction is None:
        return None
    result = Mass(amount).magnitude_in("kg") * fraction
    return result if isfinite(result) else None


def wort_extract_kg(volume_l: float, sg: float, plato: float) -> float:
    """Calculate total extract in wort with volume and density referred to 20 °C."""
    return volume_l * sg * WATER_DENSITY_AT_20_C * plato / 100


def wort_sg(volume_l: float, extract_kg: float) -> float | None:
    """Invert the wort extract balance on the supported SG scale."""
    if not (isfinite(volume_l) and volume_l > 0 and isfinite(extract_kg)):
        return None
    if extract_kg == 0:
        return 1.0
    low, high = 1.0, 1.5
    concentration = extract_kg / volume_l
    if not 0 < concentration <= wort_extract_kg(1, high, extract_from_sg(high)):
        return None
    for _ in range(52):
        middle = (low + high) / 2
        if wort_extract_kg(1, middle, extract_from_sg(middle)) < concentration:
            low = middle
        else:
            high = middle
    return (low + high) / 2


def extract_after_changes(
    volume: float,
    extract: float,
    events: Sequence[tuple[float | None, float | None, bool]],
) -> float | None:
    """Apply changes to homogeneous wort at known volume."""
    for delta, mass, withdrawn in events:
        if delta is None or mass is None:
            return None
        remaining = volume + delta
        if not isfinite(remaining) or remaining <= 0:
            return None
        if withdrawn:
            extract *= remaining / volume
        extract += mass
        volume = remaining
    return extract
