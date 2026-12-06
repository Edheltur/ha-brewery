"""Record wort transfers and derive their yield and current kettle residual."""

from datetime import datetime
from math import fsum
from typing import TYPE_CHECKING

from custom_components.brewery.domain.quantities import Volume

if TYPE_CHECKING:
    from collections.abc import Mapping

    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import StartedBrew
    from custom_components.brewery.models.generated.process import Action


def transferred_volume_l(brew: StartedBrew) -> float:
    """Sum actual transfers in liters."""
    return fsum(
        Volume(entry["volume"]).magnitude_in("l")
        for entry in brew["journal"]
        if entry["stage"] == "transfer" and entry["type"] == "transfer"
    )


def current_residual_l(brew: StartedBrew) -> float | None:
    """Return the end measurement if no transfer occurred after it."""
    latest_time: datetime | None = None
    residual: float | None = None
    for entry in brew["journal"]:
        if entry["stage"] != "transfer":
            continue
        if entry["type"] == "transfer":
            value = None
        elif (
            entry["type"] == "measurement"
            and entry["metric"] == "volume"
            and entry.get("checkpoint") == "end"
        ):
            value = Volume(entry["value"]).magnitude_in("l")
        else:
            continue
        occurred_at = datetime.fromisoformat(entry["occurred_at"].upper())
        if latest_time is None or occurred_at >= latest_time:
            latest_time, residual = occurred_at, value
    return residual


class TransferHandler:
    """Record a transfer using the existing journal contract."""

    def validate(self, action: Action) -> None:
        """Check the handler is bound to a transfer action."""
        if action["type"] != "transfer":
            raise ValueError("Expected a transfer action")

    def offer(
        self, action: Action, state: StageState, context: Batch
    ) -> Mapping[str, object]:
        """Offer manual entry of the transferred volume and optional device."""
        return {}

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Check whether at least one transfer was recorded in the stage."""
        brew = context["brew"]
        return "recipe_id" not in brew and any(
            entry["type"] == "transfer" and entry["stage"] == state.stage
            for entry in brew["journal"]
        )

    def execute(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        """Build a transfer entry for validation by the brew journal."""
        if payload.keys() - {"volume", "fermentation_device_id"}:
            raise ValueError("Unexpected transfer payload fields")
        return {"type": "transfer", **payload}
