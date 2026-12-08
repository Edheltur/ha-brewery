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


def restore_stage(brew: StartedBrew) -> StageState:
    """Find the last accepted transition in append order."""
    for entry in reversed(brew["journal"]):
        if entry["type"] == "transition":
            return StageState(entry["to"], datetime.fromisoformat(entry["occurred_at"]))
    return StageState(
        brew["process"]["initial_stage"], datetime.fromisoformat(brew["started_at"])
    )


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
    latest_time: datetime | None = None
    volume: float | None = None
    for entry in brew["journal"]:
        if entry["stage"] != stage:
            continue
        if entry["type"] == invalidated_by:
            value = None
        elif (
            entry["type"] == "measurement"
            and entry["metric"] == "volume"
            and entry.get("checkpoint") == "end"
        ):
            value = TemperedVolume(entry["value"]).liters_at(REFERENCE_TEMPERATURE_C)
        else:
            continue
        occurred_at = datetime.fromisoformat(entry["occurred_at"].upper())
        if latest_time is None or occurred_at >= latest_time:
            latest_time, volume = occurred_at, value
    return volume
