"""Availability of the specialized hop refinement command."""

from typing import TYPE_CHECKING

from . import CommandUnavailable
from .addition_timing import build_action_time_plan
from .journal import restore_stage
from .non_grain import is_non_grain

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import datetime

    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import StartedBrew
    from custom_components.brewery.models.generated.process import Action

    from . import StageState


def require_refinement_window(
    brew: StartedBrew, observed_at: datetime
) -> datetime | None:
    """Admit changes only during heating or before the first due boil addition."""
    stage = restore_stage(brew)
    if (
        is_non_grain(brew)
        or stage.stage not in {"pre_boil", "boil"}
        or not any(
            action.get("type") == "hop_refinement"
            for item in brew["process"]["stages"]
            if item["name"] == stage.stage
            for action in item.get("commands", [])
        )
        or any(
            entry["type"] == "ingredient_added" and entry["ingredient_kind"] == "hop"
            for entry in brew["journal"]
        )
    ):
        raise CommandUnavailable("hop_refinement_closed")
    exited = {
        entry["stage"] for entry in brew["journal"] if entry["type"] == "transition"
    }
    deadline = None
    for row in build_action_time_plan(brew):
        if row.addition is None or row.addition.kind != "hop":
            continue
        if row.stage in exited and row.stage != stage.stage:
            raise CommandUnavailable("hop_refinement_closed")
        if (
            row.stage == stage.stage
            and (due := row.due_at(stage.entered_at)) is not None
        ):
            if observed_at > due:
                raise CommandUnavailable("hop_refinement_closed")
            deadline = due if deadline is None else min(deadline, due)
    return deadline


class HopRefinementHandler:
    """Offer the command in process order, with execution reserved for its WS API."""

    def validate(self, action: Action) -> None:
        """Require the optional exit policy for a repeatable command."""
        if action["type"] != "hop_refinement" or action["on_stage_exit"] != "allow":
            raise ValueError("Expected an optional hop refinement")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object] | None:
        """Expose the current window without running a calculation."""
        brew = context["brew"]
        if "recipe_id" in brew:
            return None
        try:
            deadline = require_refinement_window(brew, observed_at)
        except CommandUnavailable:
            return None
        return {"deadline": deadline.isoformat()} if deadline is not None else {}

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Refinement is repeatable and has no completion fact."""
        return False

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
        """Reject generic execution before it can record a fact."""
        raise CommandUnavailable("Hop refinement requires a specialized command")
