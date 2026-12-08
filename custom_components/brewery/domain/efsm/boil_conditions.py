"""Offer and record the declared heating power and lid position during boil."""

from datetime import datetime
from math import inf
from typing import TYPE_CHECKING, TypedDict

if TYPE_CHECKING:
    from collections.abc import Mapping

    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.process import Action


class BoilConditions(TypedDict):
    """The two values captured together in a boil observation."""

    power_w: float
    lid_open: bool


def boil_conditions(payload: Mapping[str, object]) -> BoilConditions:
    """Validate the pair for either a live command or a journal correction."""
    if payload.keys() != {"power_w", "lid_open"}:
        raise ValueError("Expected heating power and lid position")
    power = payload["power_w"]
    lid_open = payload["lid_open"]
    if (
        isinstance(power, bool)
        or not isinstance(power, (int, float))
        or not 0 <= power < inf
    ):
        raise ValueError("Expected finite non-negative heating power in watts")
    if not isinstance(lid_open, bool):
        raise ValueError("Expected a boolean lid position")
    return {"power_w": power, "lid_open": lid_open}


class BoilConditionsHandler:
    """Allow repeated observations throughout boil."""

    def validate(self, action: Action) -> None:
        """Check that the handler is bound to the correct action type."""
        if action["type"] != "boil_conditions":
            raise ValueError("Expected a boil conditions action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object] | None:
        """Suggest the latest pair at or before the observation time."""
        if state.stage != "boil":
            return None
        brew = context["brew"]
        latest_at: datetime | None = None
        defaults: Mapping[str, object] = {}
        if "recipe_id" not in brew:
            for entry in brew["journal"]:
                if entry["type"] != "boil_conditions":
                    continue
                occurred_at = datetime.fromisoformat(entry["occurred_at"].upper())
                if occurred_at <= observed_at and (
                    latest_at is None or occurred_at >= latest_at
                ):
                    latest_at = occurred_at
                    defaults = {
                        "power_w": entry["power_w"],
                        "lid_open": entry["lid_open"],
                    }
        return defaults

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Observations are optional and have no completion threshold."""
        return True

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
        """Build a single journal fact containing both fields."""
        conditions = boil_conditions(payload)
        return {"type": "boil_conditions", **conditions}
