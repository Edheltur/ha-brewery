"""Prepare an imported BeerJSON recipe for the brewery catalog."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from typing import TYPE_CHECKING

from .schema_loader import DocumentValidationError

if TYPE_CHECKING:
    from ..domain.models.generated.vendor.beerjson.recipe import RecipeType
    from .schema_loader import DocumentLoader


def load_recipes(document: str, *, loader: DocumentLoader) -> list[RecipeType]:
    """Validate the interchange file and return recipes in source order."""
    try:
        return loader.beerjson(document)["beerjson"].get("recipes", [])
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

    return recipes[position]
