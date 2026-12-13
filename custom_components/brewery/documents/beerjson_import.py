"""Prepare an imported BeerJSON recipe for the brewery catalog."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from typing import TYPE_CHECKING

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
    require_yeast(recipe, f"$.beerjson.recipes[{position}]")
    return recipe
