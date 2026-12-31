"""Resolve prepared soda from its pinned recipe and journal."""

from typing import TYPE_CHECKING

from ..domain.efsm.journal import restore_stage  # noqa: TID252
from ..domain.efsm.report_measurements import journal_order  # noqa: TID252
from ..domain.quantities import temperature_c  # noqa: TID252
from ..domain.tempered_volumes import REFERENCE_TEMPERATURE_C, TemperedVolume  # noqa: TID252
from .recipe_water import recipe_targets_mg_l

if TYPE_CHECKING:
    from ..models.generated.batch import Batch  # noqa: TID252
    from ..models.generated.brew import StartedBrew  # noqa: TID252


def soda_water(brew: StartedBrew) -> TemperedVolume | None:
    """Return the latest recorded finished-water quantity, when measured."""
    for _, _, row in reversed(journal_order(brew)):
        if (
            row["type"] == "measurement"
            and row["metric"] == "volume"
            and row["stage"] in {"water_mineralization", "water_cooling"}
        ):
            return TemperedVolume(row["value"])
    return None


def soda_mixture(brew: StartedBrew) -> TemperedVolume | None:
    """Return a finished mixture measured at the reference temperature."""
    expected = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    confirmed = {
        row["recipe_addition_index"]
        for row in brew["journal"]
        if row["type"] == "ingredient_added" and row["ingredient_kind"] == "fermentable"
    }
    if not expected or not confirmed.issuperset(range(len(expected))):
        return None
    for _, _, row in reversed(journal_order(brew)):
        if row["stage"] != "mixing":
            continue
        if (
            row["type"] == "ingredient_added"
            and row["ingredient_kind"] == "fermentable"
        ):
            return None
        if row["type"] == "measurement" and row["metric"] == "volume":
            value = row["value"]
            if (
                temperature_c(value["temperature"]) == REFERENCE_TEMPERATURE_C
                and value["volume"]["value"] > 0
            ):
                return TemperedVolume(value)
            return None
    return None


def water_carbonation_basis(batch: Batch) -> str:
    """Resolve the liquid matrix conservatively from accepted batch evidence."""
    brew = batch["brew"]
    if "recipe" not in brew:
        return "unqualified_water"
    if brew["recipe"]["beerjson"]["type"] != "soda":
        return "beer"
    recipe = brew["recipe"]
    ingredients = recipe["beerjson"]["ingredients"]
    if ingredients["fermentable_additions"]:
        return "unqualified_juice"
    plan = batch.get("water_plan", {})
    if (
        restore_stage(brew).stage != "completed"
        or next(
            (
                row.get("water_composition")
                for row in reversed(brew["journal"])
                if row["type"] == "transition" and row["to"] == "completed"
            ),
            None,
        )
        != "pure_ro"
        or any(recipe_targets_mg_l(recipe).values())
        or any(
            item["amount"]["value"]
            for item in ingredients.get("miscellaneous_additions", ())
        )
        or any(
            dose["value"]
            for salts in plan.get("salt_additions", {}).values()
            for dose in (salts.get("mash"), salts.get("sparge"))
            if dose is not None
        )
        or any(
            key not in {"name", "amount", "producer"} and value["value"] != 0
            for profile in ingredients.get("water_additions", ())
            for key, value in profile.items()
            if isinstance(value, dict)
        )
    ):
        return "unqualified_water"
    return "pure_water"
