"""Scale recipe quantities and derive linked water volumes from the original."""

from copy import deepcopy
from math import isclose, isfinite
from re import sub
from typing import TYPE_CHECKING, Literal, NamedTuple

from ..quantities import Mass, Volume  # noqa: TID252
from .water_volumes import liters, water_volume_defaults

if TYPE_CHECKING:
    from collections.abc import Collection

    from custom_components.brewery.models.generated.recipe import Recipe
    from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
        MassType,
        UnitType,
        VolumeType,
    )

type WaterAnchor = Literal["mash", "sparge"]


class RecipeScalingError(ValueError):
    """The recipe or water volumes cannot be scaled as requested."""


class UnscalableIngredientError(RecipeScalingError):
    """The recipe contains an addition whose quantity cannot be scaled."""

    def __init__(self, ingredient: str) -> None:
        super().__init__(ingredient)
        self.ingredient = ingredient


class ScaledWaterVolumes(NamedTuple):
    """Linked volumes in liters at 20 °C and the original recipe multiplier."""

    mash: float
    sparge: float
    scale: float


def _basis(recipe: Recipe) -> tuple[float, float]:
    mash, sparge, _ = water_volume_defaults(recipe)
    if mash is None or sparge is None:
        raise RecipeScalingError("Scaling requires both original water volumes")
    if min(mash, sparge) < 0 or max(mash, sparge) == 0:
        raise RecipeScalingError("Scaling requires a positive original water volume")
    return mash, sparge


def _validate_scale(scale: float) -> None:
    if isinstance(scale, bool) or not isfinite(scale) or scale <= 0:
        raise RecipeScalingError("Recipe scale must be finite and positive")


def _scaled_volume(original: float, scale: float) -> float:
    scaled = original * scale
    if not isfinite(scaled) or (original > 0 and scaled == 0):
        raise RecipeScalingError("Scaled water volume is outside the numeric range")
    return scaled


def scale_water_volumes(
    recipe: Recipe, anchor: WaterAnchor, volume: float
) -> ScaledWaterVolumes:
    """Scale both volumes using the edited field and preserve that field exactly."""
    liters(volume)
    mash, sparge = _basis(recipe)
    original = mash if anchor == "mash" else sparge
    if original == 0:
        raise RecipeScalingError("An original volume of zero cannot set the scale")
    scale = volume / original
    _validate_scale(scale)
    if anchor == "mash":
        return ScaledWaterVolumes(volume, _scaled_volume(sparge, scale), scale)
    return ScaledWaterVolumes(_scaled_volume(mash, scale), volume, scale)


def validate_scaled_water_volumes(
    recipe: Recipe, scale: float, mash: float, sparge: float
) -> None:
    """Check that the saved volumes still match the current original recipe."""
    _validate_scale(scale)
    originals = _basis(recipe)
    for original, actual in zip(originals, (mash, sparge), strict=True):
        expected = _scaled_volume(original, scale)
        if not isclose(expected, actual, rel_tol=1e-14):
            raise RecipeScalingError("Water volumes no longer match the recipe scale")


def _scale_amount(
    amount: MassType | UnitType | VolumeType, scale: float, description: str
) -> None:
    try:
        value = amount["value"]
        if isinstance(value, bool) or not isfinite(value) or value < 0:
            raise ValueError("Expected a finite nonnegative amount")
        match amount["unit"]:
            case "mg" | "g" | "kg" | "lb" | "oz":
                result = (Mass(amount) * scale).to_dict()["value"]
            case "1" | "unit" | "each" | "dimensionless" | "pkg":
                result = value * scale
            case _:
                result = (Volume(amount) * scale).to_dict()["value"]
        if not isfinite(result) or (value > 0 and result == 0):
            raise ValueError("Scaled amount is outside the numeric range")
    except (TypeError, ValueError, OverflowError) as error:
        raise UnscalableIngredientError(description) from error
    amount["value"] = result


_ACID_NAMES = frozenset(
    {
        "citric_acid",
        "lactic_acid",
        "lactic_acid_80_percent",
        "phosphoric_acid",
        "лимонная_кислота",
        "молочная_кислота",
        "ортофосфорная_кислота",
    }
)


def scale_recipe(
    recipe: Recipe, scale: float, *, salt_names: Collection[str] = ()
) -> Recipe:
    """Copy the recipe and scale its planned extensive quantities in their units."""
    _validate_scale(scale)
    result = deepcopy(recipe)
    beerjson = result["beerjson"]
    _scale_amount(beerjson["batch_size"], scale, "batch_size")
    if (boil := beerjson.get("boil")) is not None and "pre_boil_size" in boil:
        _scale_amount(boil["pre_boil_size"], scale, "pre_boil_size")
    if (packaging := beerjson.get("packaging")) is not None:
        if "packaged_volume" in packaging:
            _scale_amount(packaging["packaged_volume"], scale, "packaged_volume")
    if (mash := beerjson.get("mash")) is not None:
        for step in mash["mash_steps"]:
            if "amount" in step:
                _scale_amount(step["amount"], scale, step["name"])
    ingredients = beerjson["ingredients"]
    for addition in (
        *ingredients["fermentable_additions"],
        *ingredients.get("hop_additions", []),
        *ingredients.get("culture_additions", []),
        *ingredients.get("water_additions", []),
    ):
        if "amount" in addition:
            _scale_amount(addition["amount"], scale, addition["name"])
    for addition in ingredients.get("miscellaneous_additions", []):
        name = addition["name"]
        if addition["type"] == "water agent":
            normalized = sub(r"[^\w]+", "_", name.casefold()).strip("_")
            if normalized in salt_names:
                continue
            if normalized not in _ACID_NAMES:
                raise UnscalableIngredientError(name)
        _scale_amount(addition["amount"], scale, name)
    return result
