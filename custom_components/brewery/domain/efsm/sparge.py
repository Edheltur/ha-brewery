"""Track portions of sparge water against the pinned batch plan."""

from dataclasses import dataclass
from decimal import ROUND_CEILING, ROUND_HALF_UP, Decimal
from math import fsum
from typing import TYPE_CHECKING

from custom_components.brewery.domain.quantities import Volume
from custom_components.brewery.domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
    recalculate_volume_l,
    with_temperature,
)

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import datetime

    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.process import Action

SPARGE_TEMPERATURE_C = 80
_REMAINDER_TOLERANCE_L = 1e-9
_PORTION_STEP_L = Decimal("0.01")


@dataclass(frozen=True, slots=True)
class SpargeProgress:
    """Actual and planned sparge water in liters."""

    added_l: float
    planned_l: float

    @property
    def remaining_l(self) -> float:
        """Return the remainder with the absolute tolerance from T04."""
        remaining = self.planned_l - self.added_l
        return remaining if remaining > _REMAINDER_TOLERANCE_L else 0.0


def sparge_progress(batch: Batch) -> SpargeProgress | None:
    """Return card progress only for a started brew with a positive plan."""
    brew = batch["brew"]
    plan = batch.get("water_plan")
    if "recipe_id" in brew or plan is None or "sparge_water_volume" not in plan:
        return None
    target = plan["sparge_water_volume"]
    if target["volume"]["value"] == 0:
        return None
    return SpargeProgress(
        added_l=fsum(
            TemperedVolume(entry["volume"]).liters_at(REFERENCE_TEMPERATURE_C)
            for entry in brew["journal"]
            if entry["type"] == "sparge_water_added"
        ),
        planned_l=TemperedVolume(target).liters_at(REFERENCE_TEMPERATURE_C),
    )


def manual_sparge_parameters() -> dict[str, object]:
    """Describe the measured portion shared by live and historical entry."""
    return {
        "manual": True,
        "default_temperature": {"value": SPARGE_TEMPERATURE_C, "unit": "C"},
    }


class SpargeWaterHandler:
    """Offer and record sparge water using the current journal."""

    def validate(self, action: Action) -> None:
        """Check that the pinned action has a usable portion and target."""
        if (
            action["type"] != "portioned_addition"
            or action.get("target") != "sparge_water_volume"
            or (
                "portion" in action and Volume(action["portion"]).magnitude_in("l") <= 0
            )
        ):
            raise ValueError("Expected a positive portion of sparge water")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object] | None:
        """Offer a manual input or the exact volume that execution will record."""
        plan = context.get("water_plan")
        if "portion" not in action:
            return manual_sparge_parameters()
        if plan is None or "sparge_water_volume" not in plan:
            brew = context["brew"]
            if "recipe_id" not in brew and any(
                stage["name"] == state.stage
                and any(
                    "type" in command
                    and command["type"] == "portioned_addition"
                    and "portion" not in command
                    for command in stage.get("commands", ())
                )
                for stage in brew["process"]["stages"]
            ):
                return None
            return manual_sparge_parameters()
        progress = sparge_progress(context)
        if progress is None or progress.remaining_l == 0:
            return None
        portion = Volume(action["portion"]).magnitude_in("l")
        remaining_at_sparge = recalculate_volume_l(
            progress.remaining_l, REFERENCE_TEMPERATURE_C, SPARGE_TEMPERATURE_C
        )
        last_portion = remaining_at_sparge <= portion
        proposed = float(
            Decimal(str(min(portion, remaining_at_sparge))).quantize(
                _PORTION_STEP_L,
                rounding=ROUND_CEILING if last_portion else ROUND_HALF_UP,
            )
        )
        return {
            "volume": with_temperature(
                {
                    "value": proposed if 0 < proposed <= portion else portion,
                    "unit": "l",
                },
                SPARGE_TEMPERATURE_C,
            )
        }

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Check whether there is no planned sparge water left to add."""
        plan = context.get("water_plan")
        if plan is None or "sparge_water_volume" not in plan:
            return False
        progress = sparge_progress(context)
        return progress is None or progress.remaining_l == 0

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
        """Build a journal entry for schema validation by BrewJournal."""
        if parameters.get("manual"):
            if payload.keys() != {"volume"}:
                raise ValueError("Expected a manually entered sparge volume")
            volume = payload["volume"]
        else:
            if payload:
                raise ValueError("A planned sparge portion takes no payload")
            volume = parameters["volume"]
        return {"type": "sparge_water_added", "volume": volume}
