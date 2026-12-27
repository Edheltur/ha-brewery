"""Track portions of planned water against the pinned batch plan."""

from dataclasses import dataclass
from decimal import ROUND_CEILING, ROUND_HALF_UP, Decimal
from math import fsum
from typing import TYPE_CHECKING, Literal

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

type WaterTarget = Literal["mash_water_volume", "sparge_water_volume"]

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


def sparge_progress(
    batch: Batch, target_name: WaterTarget = "sparge_water_volume"
) -> SpargeProgress | None:
    """Return card progress only for a started brew with a positive plan."""
    brew = batch["brew"]
    plan = batch.get("water_plan")
    if "recipe_id" in brew or plan is None or target_name not in plan:
        return None
    target = plan[target_name]
    entry_type = water_entry_type(target_name)
    if target["volume"]["value"] == 0:
        return None
    return SpargeProgress(
        added_l=fsum(
            TemperedVolume(entry["volume"]).liters_at(REFERENCE_TEMPERATURE_C)
            for entry in brew["journal"]
            if entry["type"] == entry_type
        ),
        planned_l=TemperedVolume(target).liters_at(REFERENCE_TEMPERATURE_C),
    )


def water_entry_type(
    target: WaterTarget,
) -> Literal["mash_water_added", "sparge_water_added"]:
    """Map the pinned water target to its journal fact."""
    return "mash_water_added" if target == "mash_water_volume" else "sparge_water_added"


def manual_sparge_parameters(
    temperature_c: int | float = SPARGE_TEMPERATURE_C,
) -> dict[str, object]:
    """Describe the measured portion shared by live and historical entry."""
    return {
        "manual": True,
        "default_temperature": {"value": temperature_c, "unit": "C"},
    }


class SpargeWaterHandler:
    """Offer and record sparge water using the current journal."""

    def validate(self, action: Action) -> None:
        """Check that the pinned action has a usable portion and target."""
        if (
            action["type"] != "portioned_addition"
            or action.get("target") not in {"mash_water_volume", "sparge_water_volume"}
            or (
                "portion" in action and Volume(action["portion"]).magnitude_in("l") <= 0
            )
        ):
            raise ValueError("Expected a positive portion of planned water")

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
        target = action["target"]
        brew = context["brew"]
        non_grain = "recipe_id" not in brew and any(
            stage["name"] == "mixing" for stage in brew["process"]["stages"]
        )
        temperature = REFERENCE_TEMPERATURE_C if non_grain else SPARGE_TEMPERATURE_C
        if "portion" not in action:
            return manual_sparge_parameters(temperature)
        if plan is None or target not in plan:
            if "recipe_id" not in brew and any(
                stage["name"] == state.stage
                and any(
                    "type" in command
                    and command["type"] == "portioned_addition"
                    and command.get("target") == target
                    and "portion" not in command
                    for command in stage.get("commands", ())
                )
                for stage in brew["process"]["stages"]
            ):
                return None
            return manual_sparge_parameters(temperature)
        progress = sparge_progress(context, target)
        if progress is None or progress.remaining_l == 0:
            return None
        portion = Volume(action["portion"]).magnitude_in("l")
        remaining_at_sparge = recalculate_volume_l(
            progress.remaining_l, REFERENCE_TEMPERATURE_C, temperature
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
                temperature,
            )
        }

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Check whether there is no planned sparge water left to add."""
        plan = context.get("water_plan")
        target = action["target"]
        if plan is None or target not in plan:
            return False
        progress = sparge_progress(context, target)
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
        return {"type": water_entry_type(action["target"]), "volume": volume}
