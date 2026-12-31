"""Calculate water volume suggestions and validate explicit volumes."""

from math import fsum
from typing import TYPE_CHECKING, NamedTuple

from ..quantities import Volume, is_mass  # noqa: TID252

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.recipe import Recipe, RecipeType
    from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
        VolumeType,
    )


class UnsupportedMashError(ValueError):
    """The recipe contains a mash step unsupported by batch planning."""


class WaterVolumeDefaults(NamedTuple):
    """Suggested volumes in liters, with None for missing recipe values."""

    mash_water_volume: float | None
    sparge_water_volume: float | None
    sparge_water_reserve_volume: float = 2


def uses_total_water(recipe: Recipe) -> bool:
    """Identify recipes whose water allocation can be edited independently."""
    return recipe["beerjson"]["type"] in {"extract", "mead", "soda"}


def extract_main_water_required(recipe: Recipe, main_l: float | None) -> bool:
    """Identify an explicit zero main charge that blocks the extract route."""
    return recipe["beerjson"]["type"] == "extract" and main_l == 0


def has_juice_base(recipe: Recipe) -> bool:
    """Recognize explicitly quantified juice as a liquid base in mead."""
    if recipe["beerjson"]["type"] != "mead":
        return False
    return any(
        entry["type"] == "juice"
        and not is_mass(amount := entry["amount"])
        and Volume(amount).magnitude_in("l") > 0
        for entry in recipe["beerjson"]["ingredients"]["fermentable_additions"]
    )


def soda_juice_l(recipe: RecipeType) -> float:
    """Sum the independently specified juice charges in a soda recipe."""
    return fsum(
        Volume(amount).magnitude_in("l")
        for entry in recipe["ingredients"]["fermentable_additions"]
        if entry["type"] == "juice" and not is_mass(amount := entry["amount"])
    )


def soda_recipe_water_l(recipe: RecipeType) -> float:
    """Read authored water, inferring the nominal residual if no amount was supplied."""
    batch_l = Volume(recipe["batch_size"]).magnitude_in("l")
    juice_l = soda_juice_l(recipe)
    if juice_l:
        for addition in recipe["ingredients"].get("water_additions", ()):
            if (amount := addition.get("amount")) is not None:
                return Volume(amount).magnitude_in("l")
    return batch_l - juice_l


def water_volume_defaults(recipe: Recipe) -> WaterVolumeDefaults:
    """Derive complete water volume suggestions in liters from the recipe."""
    if recipe["beerjson"]["type"] == "soda":
        volume = soda_recipe_water_l(recipe["beerjson"])
        return WaterVolumeDefaults(volume if volume > 0 else None, 0, 0)
    if uses_total_water(recipe):
        additions = recipe["beerjson"]["ingredients"].get("water_additions", [])
        amounts = []
        for addition in additions:
            if (amount := addition.get("amount")) is None or amount["value"] < 0:
                return WaterVolumeDefaults(None, 0)
            amounts.append(Volume(amount).magnitude_in("l"))
        return WaterVolumeDefaults(fsum(amounts) if amounts else None, 0)

    mash = recipe["beerjson"].get("mash")
    mash_amounts: list[float] = []
    sparge_amounts: list[float] = []
    mash_incomplete = sparge_incomplete = False
    for step in mash["mash_steps"] if mash is not None else ():
        kind = step["type"]
        if kind not in {"infusion", "temperature", "sparge"}:
            raise UnsupportedMashError(kind)
        amount = step.get("amount")
        if amount is None:
            mash_incomplete |= kind == "infusion"
            sparge_incomplete |= kind == "sparge"
        else:
            amounts = sparge_amounts if kind == "sparge" else mash_amounts
            amounts.append(Volume(amount).magnitude_in("l"))
    return WaterVolumeDefaults(
        fsum(mash_amounts) if mash_amounts and not mash_incomplete else None,
        fsum(sparge_amounts) if sparge_amounts and not sparge_incomplete else None,
    )


def liters(value: float) -> VolumeType:
    """Validate an explicit nonnegative volume in liters."""
    try:
        volume = Volume({"unit": "l", "value": value})
    except (TypeError, ValueError) as error:
        raise ValueError("Expected a finite nonnegative volume in liters") from error
    if value < 0:
        raise ValueError("Expected a finite nonnegative volume in liters")
    return volume.to_dict()
