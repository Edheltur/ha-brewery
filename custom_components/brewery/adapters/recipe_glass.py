"""Project beverage glassware from authored drink facts."""

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ..models.generated.recipe_summary import RecipeDrinkFacts  # noqa: TID252
    from ..models.generated.websocket import RecipeGlass  # noqa: TID252


def beverage_glass(facts: RecipeDrinkFacts) -> tuple[RecipeGlass | None, bool | None]:
    """Choose a non-beer glass and preserve unknown carbonation."""
    if facts["drink_type"] == "soda":
        if "has_juice" not in facts:
            return "unknown", None
        glass: RecipeGlass = "highball" if facts["has_juice"] else "tumbler"
    elif facts["drink_type"] == "mead":
        glass = "mead_glass"
    else:
        return None, None
    return glass, facts.get("authored_carbonated")
