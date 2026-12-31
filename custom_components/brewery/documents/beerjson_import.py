"""Prepare an imported BeerJSON recipe for the brewery catalog."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from math import isclose
from typing import TYPE_CHECKING

from ..domain.calculations.water_volumes import soda_juice_l, soda_recipe_water_l
from ..domain.quantities import Volume, is_mass
from .export_water import is_replaced_preparation_salt
from .recipe_water import water_addition_mg_l
from .schema_loader import DocumentValidationError

if TYPE_CHECKING:
    from ..models.generated.vendor.beerjson.recipe import RecipeType
    from .schema_loader import DocumentLoader


class MissingYeastError(DocumentValidationError):
    """The recipe lacks a culture that can be recorded at transfer."""


class SodaNominalVolumeError(DocumentValidationError):
    """The author's nominal volume disagrees with the declared charges."""


def require_yeast(recipe: RecipeType, path: str) -> None:
    """Reject missing and empty lists at recipe acceptance boundaries."""
    if not recipe["ingredients"].get("culture_additions"):
        raise MissingYeastError(
            f"{path}.ingredients.culture_additions", "Add yeast in the recipe editor"
        )


def validate_soda_recipe(recipe: RecipeType, path: str) -> None:
    """Validate a water or cold juice mixture for the soda workflow."""
    ingredients = recipe["ingredients"]
    for field in ("hop_additions", "culture_additions"):
        if ingredients.get(field):
            raise DocumentValidationError(
                f"{path}.ingredients.{field}",
                "Soda does not support hops or cultures",
            )
    juices = ingredients["fermentable_additions"]
    for index, juice in enumerate(juices):
        juice_amount = juice["amount"]
        timing = juice.get("timing", {})
        if (
            juice["type"] != "juice"
            or is_mass(juice_amount)
            or juice_amount["value"] <= 0
            or timing
        ):
            raise DocumentValidationError(
                f"{path}.ingredients.fermentable_additions[{index}]",
                "Soda requires a positive volume of ready-to-use pasteurized juice "
                "without a timed addition",
            )
    profiles = ingredients.get("water_additions", ())
    if len(profiles) > 1:
        raise DocumentValidationError(
            f"{path}.ingredients.water_additions",
            "Mineral water uses a single target profile",
        )
    if juices:
        _validate_soda_nominal(recipe, path)
    for index, addition in enumerate(ingredients.get("miscellaneous_additions", ())):
        name = addition["name"]
        amount = addition["amount"]
        if (
            addition["type"] != "water agent"
            or not is_replaced_preparation_salt(name, potassium_replaced=True)
            or not is_mass(amount)
            or amount["value"] < 0
        ):
            raise DocumentValidationError(
                f"{path}.ingredients.miscellaneous_additions[{index}]",
                "Mineral water supports known mineral salts by weight",
            )
        if amount["value"] and (not profiles or not water_addition_mg_l(profiles[0])):
            raise DocumentValidationError(
                f"{path}.ingredients.water_additions",
                "Mineral salts require a representable target profile",
            )
    for field in (
        "fermentation",
        "mash",
        "boil",
        "original_gravity",
        "final_gravity",
        "ibu_estimate",
        "style",
        "color_estimate",
        "alcohol_by_volume",
        "apparent_attenuation",
        "beer_pH",
    ):
        if field in recipe:
            raise DocumentValidationError(
                f"{path}.{field}", "This process is unavailable for soda"
            )
    if recipe.get("carbonation", 0) < 0:
        raise DocumentValidationError(
            f"{path}.carbonation", "Carbonation must be nonnegative"
        )


def _validate_soda_nominal(recipe: RecipeType, path: str) -> None:
    profiles = recipe["ingredients"].get("water_additions", ())
    water_l = soda_recipe_water_l(recipe)
    if water_l <= 0:
        raise DocumentValidationError(
            f"{path}.batch_size", "Schorle requires a positive water charge"
        )
    if profiles and "amount" in profiles[0]:
        nominal_l = Volume(recipe["batch_size"]).magnitude_in("l")
        component_l = water_l + soda_juice_l(recipe)
        if not isclose(nominal_l, component_l, rel_tol=1e-12):
            raise SodaNominalVolumeError(
                f"{path}.batch_size",
                f"Schorle batch size ({nominal_l:g} L) must equal the declared water and juice ({component_l:g} L)",
            )


def _validate_text(value: object, path: str) -> None:
    if isinstance(value, str):
        try:
            value.encode("utf-8")
        except UnicodeEncodeError as error:
            raise DocumentValidationError(path, "Invalid Unicode string") from error
    elif isinstance(value, list):
        for index, item in enumerate(value):
            _validate_text(item, f"{path}[{index}]")
    elif isinstance(value, dict):
        for key, item in value.items():
            _validate_text(key, path)
            _validate_text(item, f"{path}.{key}")


def load_recipes(document: str, *, loader: DocumentLoader) -> list[RecipeType]:
    """Validate the interchange file and return recipes in source order."""
    try:
        recipes = loader.beerjson(document)["beerjson"].get("recipes", [])
        _validate_text(recipes, "$.beerjson.recipes")
        return recipes
    except DocumentValidationError:
        raise
    except (ValueError, RecursionError) as error:
        raise DocumentValidationError("$", str(error)) from error


def import_recipe(
    document: str,
    position: int,
    *,
    loader: DocumentLoader,
) -> RecipeType:
    """Return the complete recipe at a zero-based BeerJSON position."""
    recipes = load_recipes(document, loader=loader)
    if type(position) is not int or not 0 <= position < len(recipes):
        raise DocumentValidationError(
            "$.beerjson.recipes", f"position {position!r} is outside the recipe list"
        )

    recipe = recipes[position]
    path = f"$.beerjson.recipes[{position}]"
    if recipe["type"] == "soda":
        validate_soda_recipe(recipe, path)
    else:
        require_yeast(recipe, path)
    return recipe
