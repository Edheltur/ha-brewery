"""Translate declared BeerJSON fermentable yield into extract mass."""

# ruff: noqa: TID252

from math import isfinite
from typing import TYPE_CHECKING

from ..density import gravity_sg
from ..quantities import Mass, is_mass

if TYPE_CHECKING:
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
