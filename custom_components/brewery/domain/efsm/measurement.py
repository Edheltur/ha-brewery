"""Record wort measurements without converting the original readings."""

from typing import TYPE_CHECKING

from custom_components.brewery.domain.density import density_profiles
from custom_components.brewery.domain.density_pairs import available_pair_sources
from custom_components.brewery.domain.efsm.journal import current_end_volume_l
from custom_components.brewery.domain.efsm.transfer import (
    current_residual_l,
    wort_temperature_default,
)
from custom_components.brewery.domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
    with_temperature,
)

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import datetime

    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.process import Action


BOIL_TEMPERATURE_C = 100


class MeasurementHandler:
    """Combine the process-defined measurement context with the submitted reading."""

    def validate(self, action: Action) -> None:
        """Check the handler is bound to a measurement action."""
        if action["type"] != "measurement":
            raise ValueError("Expected a measurement action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object]:
        """Offer the context from the validated process snapshot."""
        parameters: Mapping[str, object] = action["parameters"]
        if parameters["metric"] == "mash_water_volume":
            plan = context.get("water_plan", {})
            defaults: dict[str, object] = {
                "default_temperature": {"value": REFERENCE_TEMPERATURE_C, "unit": "C"}
            }
            if "mash_water_volume" in plan:
                liters = TemperedVolume(plan["mash_water_volume"]).liters_at(
                    REFERENCE_TEMPERATURE_C
                )
                defaults["suggested_volume"] = with_temperature(
                    {"value": liters, "unit": "l"}, REFERENCE_TEMPERATURE_C
                )
            return {**parameters, **defaults}
        if parameters["metric"] == "density":
            brew = context["brew"]
            if "recipe_id" in brew:
                raise ValueError("Density measurement requires a started brew")
            profiles = density_profiles(brew["instruments"])
            return {
                **parameters,
                "instruments": list(profiles.values()),
                "pair_sources": available_pair_sources(
                    brew,
                    profiles,
                    state.stage,
                    parameters.get("checkpoint"),
                    observed_at,
                ),
                "default_density_instrument": next(iter(profiles))
                if len(profiles) == 1
                else None,
                **(
                    {"unavailable_reason": "no_density_instruments"}
                    if not profiles
                    else {}
                ),
            }
        if parameters["metric"] == "volume" and state.stage in {"cooling", "transfer"}:
            return {
                **parameters,
                "default_temperature": wort_temperature_default(
                    context, observed_at=observed_at
                ),
            }
        return parameters

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Check for a recorded measurement matching the pinned action."""
        brew = context["brew"]
        if "recipe_id" in brew:
            return False
        parameters: Mapping[str, object] = action["parameters"]
        if parameters["metric"] == "volume" and parameters.get("checkpoint") == "end":
            if state.stage == "boil":
                return (
                    current_end_volume_l(
                        brew, state.stage, invalidated_by="top_up_water_added"
                    )
                    is not None
                )
            if state.stage == "transfer":
                return current_residual_l(brew) is not None
        return any(
            entry["type"] == "measurement"
            and entry["stage"] == state.stage
            and entry["metric"] == parameters["metric"]
            and entry.get("checkpoint") == parameters.get("checkpoint")
            for entry in brew["journal"]
        )

    def execute(
        self,
        action: Action,
        state: StageState,
        context: object,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        """Build the entry for validation by the brew journal."""
        measurement: Mapping[str, object] = action["parameters"]
        allowed = {"value", "instrument", "temperature"}
        if measurement["metric"] == "density":
            if parameters.get("unavailable_reason"):
                raise ValueError("No density instruments were selected at brew start")
            allowed.add("paired_with")
        if payload.keys() - allowed:
            raise ValueError("Unexpected measurement payload fields")
        if measurement["metric"] == "mash_water_volume" and payload.keys() != {"value"}:
            raise ValueError(
                "Expected the confirmed mash water volume with temperature"
            )
        if measurement["metric"] == "volume" and state.stage == "boil":
            if payload.keys() != {"value"}:
                raise ValueError("Expected a boil volume without temperature")
            return {
                "type": "measurement",
                **measurement,
                "value": {
                    "volume": payload["value"],
                    "temperature": {"value": BOIL_TEMPERATURE_C, "unit": "C"},
                },
            }
        return {"type": "measurement", **measurement, **payload}
