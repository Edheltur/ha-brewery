"""Restore the stage of a started brew from its journal."""

from datetime import datetime
from typing import TYPE_CHECKING

from custom_components.brewery.domain.efsm import StageState
from custom_components.brewery.domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
)

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.brew import StartedBrew


def restored_stage_fact(brew: StartedBrew) -> tuple[str, str]:
    """Return the restored stage and its original timestamp in append order."""
    for entry in reversed(brew["journal"]):
        if entry["type"] == "transition":
            return entry["to"], entry["occurred_at"]
    return brew["process"]["initial_stage"], brew["started_at"]


def restore_stage(brew: StartedBrew) -> StageState:
    """Restore the current stage and parse its entry time."""
    stage, occurred_at = restored_stage_fact(brew)
    return StageState(stage, datetime.fromisoformat(occurred_at))


def confirmed_operations(brew: StartedBrew, stage: str) -> frozenset[str]:
    """Read the unique operation names already confirmed for this stage."""
    return frozenset(
        entry["action"]
        for entry in brew["journal"]
        if entry["type"] == "operation_completed" and entry["stage"] == stage
    )


def current_end_volume_l(
    brew: StartedBrew, stage: str, *, invalidated_by: str
) -> float | None:
    """Return the latest end volume at 20 °C if it follows the last change."""
    reading = current_end_volume(brew, stage, invalidated_by=invalidated_by)
    return reading[0] if reading is not None else None


def current_end_volume(
    brew: StartedBrew, stage: str, *, invalidated_by: str
) -> tuple[float, tuple[datetime, int]] | None:
    """Return the standalone end volume and its position among the facts."""
    latest_order: tuple[datetime, int] | None = None
    reading = None
    for index, entry in enumerate(brew["journal"]):
        if entry["stage"] != stage:
            continue
        if entry["type"] in {invalidated_by, "gravity_ingredient_added"}:
            value = None
        elif (
            entry["type"] == "measurement"
            and entry["metric"] == "volume"
            and entry.get("checkpoint") == "end"
        ):
            try:
                value = TemperedVolume(entry["value"]).liters_at(
                    REFERENCE_TEMPERATURE_C
                )
            except ValueError, OverflowError:
                value = None
        else:
            continue
        order = (datetime.fromisoformat(entry["occurred_at"].upper()), index)
        if latest_order is None or order > latest_order:
            latest_order = order
            reading = (value, order) if value is not None else None
    return reading
