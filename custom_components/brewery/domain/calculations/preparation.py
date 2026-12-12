"""Suggestions derived from the saved plan before brewing."""

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ...models.generated.batch import Clarifications  # noqa: TID252


def suggests_ice(clarifications: Clarifications) -> bool:
    """An enabled prechiller needs ice unless the plan explicitly has no chiller."""
    return clarifications.get("chiller_type") != "none" and clarifications.get(
        "use_prechiller", False
    )
