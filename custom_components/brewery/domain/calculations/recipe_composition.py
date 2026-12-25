"""Calculate catalog-only ingredient proportions from a single recipe."""

from dataclasses import dataclass, field
from math import isfinite
from typing import TYPE_CHECKING, Literal

from custom_components.brewery.domain.quantities import Mass, Volume, is_mass

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
        MassType,
        UnitType,
        VolumeType,
    )
    from custom_components.brewery.models.generated.vendor.beerjson.recipe import (
        RecipeType,
    )


type CompositionArray = Literal[
    "fermentable_additions",
    "hop_additions",
    "culture_additions",
    "miscellaneous_additions",
]
type CompositionUnit = Literal["%", "g/l", "ml/l", "each/l"]


@dataclass(frozen=True)
class IngredientProportion:
    """One unrounded dose identified by its position in BeerJSON."""

    array: CompositionArray
    index: int
    value: float
    unit: CompositionUnit


@dataclass
class RecipeComposition:
    """Normalized doses and the denominator failures relevant to diagnostics."""

    doses: list[IngredientProportion] = field(default_factory=list)
    invalid_grain: set[int] = field(default_factory=set)
    invalid_grain_total: bool = False
    invalid_batch_volume: bool = False


def _dose(
    amount: MassType | VolumeType | UnitType,
) -> tuple[float, Literal["g/l", "ml/l", "each/l"]] | None:
    try:
        if is_mass(amount):
            return Mass(amount).magnitude_in("g"), "g/l"
        if amount["unit"] == "unit" or amount["unit"] == "each":
            return amount["value"], "each/l"
        if (
            amount["unit"] != "pkg"
            and amount["unit"] != "dimensionless"
            and amount["unit"] != "1"
        ):
            return Volume(
                {"unit": amount["unit"], "value": amount["value"]}
            ).magnitude_in("ml"), "ml/l"
    except ValueError, TypeError:
        return None
    return None


def recipe_composition(recipe: RecipeType) -> RecipeComposition:
    """Preserve each addition's original array and index."""
    result = RecipeComposition()
    ingredients = recipe["ingredients"]
    grain: dict[int, float] = {}
    for index, item in enumerate(ingredients["fermentable_additions"]):
        if item["type"] != "grain":
            continue
        amount = item["amount"]
        dose = _dose(amount) if is_mass(amount) else None
        if dose is None or dose[0] < 0:
            result.invalid_grain.add(index)
        else:
            grain[index] = dose[0]
    total = sum(grain.values())
    result.invalid_grain_total = (
        bool(grain) and not result.invalid_grain and (not isfinite(total) or total <= 0)
    )
    try:
        batch_size = recipe.get("batch_size")
        liters = Volume(batch_size).magnitude_in("l") if batch_size is not None else 0
    except ValueError, TypeError:
        liters = 0

    array: CompositionArray
    for array, additions in (
        ("fermentable_additions", ingredients["fermentable_additions"]),
        ("hop_additions", ingredients.get("hop_additions", [])),
        ("culture_additions", ingredients.get("culture_additions", [])),
        ("miscellaneous_additions", ingredients.get("miscellaneous_additions", [])),
    ):
        for index, addition in enumerate(additions):
            if array == "fermentable_additions" and (
                index in grain or index in result.invalid_grain
            ):
                if not result.invalid_grain and not result.invalid_grain_total:
                    result.doses.append(
                        IngredientProportion(
                            array, index, grain[index] / total * 100, "%"
                        )
                    )
                continue
            if addition.get("type") == "water agent":
                continue
            raw_dose = addition.get("amount")
            dose = _dose(raw_dose) if raw_dose is not None else None
            if dose is None or not isfinite(dose[0]) or dose[0] < 0:
                continue
            if liters <= 0:
                result.invalid_batch_volume = True
                continue
            value = dose[0] / liters
            if isfinite(value):
                result.doses.append(IngredientProportion(array, index, value, dose[1]))
    return result
