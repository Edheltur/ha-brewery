"""Scale recipe quantities and derive linked water volumes from the original."""

from copy import deepcopy
from math import fsum, isclose, isfinite
from typing import TYPE_CHECKING, Literal, NamedTuple

from ..quantities import Mass, Volume, is_mass  # noqa: TID252
from .water_volumes import liters, uses_total_water, water_volume_defaults

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence

    from custom_components.brewery.models.generated.recipe import Recipe
    from custom_components.brewery.models.generated.vendor.beerjson.culture import (
        CultureAdditionType,
    )
    from custom_components.brewery.models.generated.vendor.beerjson.fermentable import (
        FermentableAdditionType,
    )
    from custom_components.brewery.models.generated.vendor.beerjson.hop import (
        HopAdditionType,
    )
    from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
        MassType,
        UnitType,
        VolumeType,
    )
    from custom_components.brewery.models.generated.vendor.beerjson.misc import (
        MiscellaneousAdditionType,
    )
    from custom_components.brewery.models.generated.vendor.beerjson.water import (
        WaterAdditionType,
    )

    from .water_volumes import WaterVolumeDefaults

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


def scaling_basis(mash: float | None, sparge: float | None) -> tuple[float, float]:
    """Validate the original water volumes for proportional scaling."""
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
    mash, sparge = scaling_basis(*water_volume_defaults(recipe)[:2])
    original = mash if anchor == "mash" else sparge
    if original == 0:
        raise RecipeScalingError("An original volume of zero cannot set the scale")
    scale = volume / original
    _validate_scale(scale)
    if anchor == "mash":
        return ScaledWaterVolumes(volume, _scaled_volume(sparge, scale), scale)
    return ScaledWaterVolumes(_scaled_volume(mash, scale), volume, scale)


def scale_total_water(recipe: Recipe, mash: float, sparge: float) -> float:
    """Scale by the sum of the two independently entered water portions."""
    original, _ = scaling_basis(*water_volume_defaults(recipe)[:2])
    return _total_water_scale(original, mash, sparge)


def _total_water_scale(original: float, mash: float, sparge: float) -> float:
    scale = fsum((liters(mash)["value"], liters(sparge)["value"])) / original
    _validate_scale(scale)
    return scale


def validate_scaled_water_volumes(
    recipe: Recipe,
    scale: float,
    mash: float,
    sparge: float,
    *,
    original_volumes: WaterVolumeDefaults | None = None,
) -> None:
    """Check that the saved volumes still match the current original recipe."""
    _validate_scale(scale)
    originals = scaling_basis(*(original_volumes or water_volume_defaults(recipe))[:2])
    if uses_total_water(recipe):
        implied_scale = _total_water_scale(originals[0], mash, sparge)
        if not isclose(implied_scale, scale, rel_tol=1e-14):
            raise RecipeScalingError("Water volumes no longer match the recipe scale")
        return
    for original, actual in zip(originals, (mash, sparge), strict=True):
        expected = _scaled_volume(original, scale)
        if not isclose(expected, actual, rel_tol=1e-14):
            raise RecipeScalingError("Water volumes no longer match the recipe scale")


def scaled_amount(
    amount: MassType | UnitType | VolumeType, scale: float, description: str
) -> float:
    """Scale an original dose in its own unit using the production rules."""
    try:
        value = amount["value"]
        if isinstance(value, bool) or not isfinite(value) or value < 0:
            raise ValueError("Expected a finite nonnegative amount")
        if is_mass(amount):
            result = (Mass(amount) * scale).to_dict()["value"]
        else:
            match amount["unit"]:
                case "1" | "unit" | "each" | "dimensionless" | "pkg":
                    result = value * scale
                case _:
                    result = (Volume(amount) * scale).to_dict()["value"]
        if not isfinite(result) or (value > 0 and result == 0):
            raise ValueError("Scaled amount is outside the numeric range")
    except (TypeError, ValueError, OverflowError) as error:
        raise UnscalableIngredientError(description) from error
    return result


def scale_recipe(recipe: Recipe, scale: float) -> Recipe:
    """Copy the recipe and scale its planned extensive quantities in their units."""
    _validate_scale(scale)
    result = deepcopy(recipe)
    beerjson = result["beerjson"]
    beerjson["batch_size"]["value"] = scaled_amount(
        beerjson["batch_size"], scale, "batch_size"
    )
    if (boil := beerjson.get("boil")) is not None and "pre_boil_size" in boil:
        boil["pre_boil_size"]["value"] = scaled_amount(
            boil["pre_boil_size"], scale, "pre_boil_size"
        )
    if (packaging := beerjson.get("packaging")) is not None:
        if "packaged_volume" in packaging:
            packaging["packaged_volume"]["value"] = scaled_amount(
                packaging["packaged_volume"], scale, "packaged_volume"
            )
    if (mash := beerjson.get("mash")) is not None:
        for step in mash["mash_steps"]:
            if "amount" in step:
                step["amount"]["value"] = scaled_amount(
                    step["amount"], scale, step["name"]
                )
    for _, _, addition in scalable_ingredients(result):
        amount = addition.get("amount")
        if amount is not None:
            amount["value"] = scaled_amount(amount, scale, addition["name"])
    return result


type IngredientArray = Literal[
    "fermentable_additions",
    "hop_additions",
    "culture_additions",
    "water_additions",
    "miscellaneous_additions",
]


type ScalableIngredient = (
    FermentableAdditionType
    | HopAdditionType
    | CultureAdditionType
    | WaterAdditionType
    | MiscellaneousAdditionType
)


def scalable_ingredients(
    recipe: Recipe,
) -> Iterator[tuple[IngredientArray, int, ScalableIngredient]]:
    """Yield source identities and ingredients covered by proportional scaling."""
    ingredients = recipe["beerjson"]["ingredients"]
    arrays: tuple[tuple[IngredientArray, Sequence[ScalableIngredient]], ...] = (
        ("fermentable_additions", ingredients["fermentable_additions"]),
        ("hop_additions", ingredients.get("hop_additions", [])),
        ("culture_additions", ingredients.get("culture_additions", [])),
        ("water_additions", ingredients.get("water_additions", [])),
        ("miscellaneous_additions", ingredients.get("miscellaneous_additions", [])),
    )
    for array, additions in arrays:
        for index, addition in enumerate(additions):
            if (
                array != "miscellaneous_additions"
                or addition.get("type") != "water agent"
            ):
                yield array, index, addition
