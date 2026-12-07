"""Record water added during the boil to adjust wort gravity."""

from typing import TYPE_CHECKING

from custom_components.brewery.domain.tempered_volumes import REFERENCE_TEMPERATURE_C

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import datetime

    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.process import Action


class TopUpWaterHandler:
    """Always allow entry of the actual addition during the configured stage."""

    def validate(self, action: Action) -> None:
        """Check that the handler is bound to the top-up action."""
        if action["type"] != "top_up_water":
            raise ValueError("Expected a water top-up action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object]:
        """Offer a manual volume with the water temperature default."""
        return {"default_temperature": {"value": REFERENCE_TEMPERATURE_C, "unit": "C"}}

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Check if any water was added during the stage."""
        brew = context["brew"]
        return "recipe_id" not in brew and any(
            entry["type"] == "top_up_water_added" and entry["stage"] == state.stage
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
        """Build the actual addition for validation by the brew journal."""
        if payload.keys() != {"volume"}:
            raise ValueError("Expected the actual top-up volume with temperature")
        return {"type": "top_up_water_added", "volume": payload["volume"]}
