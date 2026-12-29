"""Suggestions derived from the saved plan before brewing."""

from math import isfinite
from typing import TYPE_CHECKING, Literal, NamedTuple

from ..tempered_volumes import REFERENCE_TEMPERATURE_C, TemperedVolume  # noqa: TID252

if TYPE_CHECKING:
    from ...models.generated.batch import Batch, Clarifications  # noqa: TID252
    from ...models.generated.recipe import Recipe  # noqa: TID252


type PreparationKind = Literal["freeze_prechiller_ice", "collect_ro_water"]


class PreparationSuggestion(NamedTuple):
    """One preparation action for a batch."""

    kind: PreparationKind
    recipe_name: str
    water_l: float | None = None


def suggests_ice(clarifications: Clarifications) -> bool:
    """An enabled prechiller needs ice unless the plan explicitly has no chiller."""
    return clarifications.get("chiller_type") != "none" and clarifications.get(
        "use_prechiller", False
    )


def preparation_tasks(
    batch: Batch, recipe: Recipe, *, cooling: bool = True
) -> list[PreparationSuggestion]:
    """Derive ice and water tasks from the saved plan and its recipe basis."""
    name = recipe["beerjson"]["name"]
    tasks: list[PreparationSuggestion] = []
    if cooling and suggests_ice(batch.get("clarifications", {})):
        tasks.append(PreparationSuggestion("freeze_prechiller_ice", name))
    water = batch.get("water_plan", {})
    mash = water.get("mash_water_volume")
    sparge = water.get("sparge_water_volume")
    reserve = water.get("sparge_water_reserve_volume")
    if mash is not None and sparge is not None and reserve is not None:
        total = sum(
            TemperedVolume(volume).liters_at(REFERENCE_TEMPERATURE_C)
            for volume in (mash, sparge, reserve)
        )
        if total > 0 and isfinite(total):
            tasks.append(PreparationSuggestion("collect_ro_water", name, water_l=total))
    return tasks
