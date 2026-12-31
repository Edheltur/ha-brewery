"""Prepare the recipe's water targets and selectable profiles in mg/L."""

from math import isfinite
from typing import TYPE_CHECKING

from ..domain.calculations.mineralization import ION_NAMES  # noqa: TID252

if TYPE_CHECKING:
    from ..models.generated.ions import Ions  # noqa: TID252
    from ..models.generated.recipe import Recipe, WaterAdditionType  # noqa: TID252


def _mg_l(value: float, unit: str) -> float:
    # BeerJSON ppm and ppb are mass ratios. For dilute brewing water, use 1 kg/L.
    return (value + 0.0) / 1000 if unit == "ppb" else value + 0.0


def concentrations_mg_l(values: Ions, unit: str) -> Ions:
    """Convert the specified ions from a common unit, preserving missing fields."""
    result: Ions = {}
    for ion in ION_NAMES:
        if ion in values:
            result[ion] = _mg_l(values[ion], unit)
    return result


def recipe_targets_mg_l(recipe: Recipe) -> Ions:
    """Return the recipe's editable targets, including explicit zeroes."""
    targets = recipe.get("target_ions")
    if targets is not None:
        return concentrations_mg_l(targets["values"], targets["unit"])
    beerjson = recipe["beerjson"]
    if beerjson["type"] == "soda":
        profiles = beerjson["ingredients"].get("water_additions", ())
        if len(profiles) == 1:
            return water_addition_mg_l(profiles[0]) or {}
    return {}


def water_addition_mg_l(addition: WaterAdditionType) -> Ions | None:
    """Copy representable ion concentrations without the author's water volume."""
    result: Ions = {}
    for ion in ION_NAMES:
        if ion not in addition:
            continue
        amount = addition[ion]
        try:
            value = _mg_l(amount["value"], amount["unit"])
        except OverflowError:
            continue
        if not isfinite(value):
            continue
        if value < 0:
            return None
        result[ion] = value
    return result or None
