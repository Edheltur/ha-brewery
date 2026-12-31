"""Prepare an imported BeerJSON recipe for the brewery catalog."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from typing import TYPE_CHECKING

from ..domain.quantities import is_mass
from .export_water import is_replaced_preparation_salt
from .recipe_water import water_addition_mg_l
from .schema_loader import DocumentValidationError

if TYPE_CHECKING:
    from ..models.generated.vendor.beerjson.recipe import RecipeType
    from .schema_loader import DocumentLoader


class MissingYeastError(DocumentValidationError):
    """The recipe lacks a culture that can be recorded at transfer."""


def require_yeast(recipe: RecipeType, path: str) -> None:
    """Reject missing and empty lists at recipe acceptance boundaries."""
    if not recipe["ingredients"].get("culture_additions"):
        raise MissingYeastError(
            f"{path}.ingredients.culture_additions", "Add yeast in the recipe editor"
        )


def validate_soda_recipe(recipe: RecipeType, path: str) -> None:
    """Check that the imported soda uses only the mineral-water workflow."""
    ingredients = recipe["ingredients"]
    for field in ("fermentable_additions", "hop_additions", "culture_additions"):
        if ingredients.get(field):
            raise DocumentValidationError(
                f"{path}.ingredients.{field}",
                "Mineral water supports only water and mineral salts",
            )
    profiles = ingredients.get("water_additions", ())
    if len(profiles) > 1:
        raise DocumentValidationError(
            f"{path}.ingredients.water_additions",
            "Mineral water uses a single target profile",
        )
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
                f"{path}.{field}", "This process is unavailable for mineral water"
            )
    if recipe.get("carbonation", 0) < 0:
        raise DocumentValidationError(
            f"{path}.carbonation", "Carbonation must be nonnegative"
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
