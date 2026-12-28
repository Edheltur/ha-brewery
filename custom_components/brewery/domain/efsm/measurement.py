"""Record wort measurements without converting the original readings."""

from collections.abc import Mapping
from datetime import datetime
from typing import TYPE_CHECKING

from custom_components.brewery.domain.density import NormalizedDensity, density_profiles
from custom_components.brewery.domain.density_pairs import available_pair_sources
from custom_components.brewery.domain.efsm.journal import current_end_volume_l
from custom_components.brewery.domain.efsm.transfer import (
    current_residual_l,
    wort_temperature_default,
)
from custom_components.brewery.domain.samples import (
    SAMPLE_READINGS,
    reference_density,
)
from custom_components.brewery.domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
    with_temperature,
)

if TYPE_CHECKING:
    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.process import Action


from .portions import portion_parameters, require_portion, uses_portion_ids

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
        brew = context["brew"]
        if (
            "recipe_id" not in brew
            and uses_portion_ids(brew)
            and action["name"] != "measure_residual"
            and parameters["metric"]
            in {"sample", "wort_observation", "density", "volume"}
        ):
            parameters = {**parameters, **portion_parameters(brew)}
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
        if parameters["metric"] == "sample":
            brew = context["brew"]
            if "recipe_id" in brew:
                raise ValueError("A sample requires a started brew")
            return {
                **parameters,
                "instruments": brew["instruments"],
                **(
                    {"unavailable_reason": "no_sample_instruments"}
                    if not brew["instruments"]
                    else {}
                ),
            }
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
        if state.stage == "boil" and (
            parameters["metric"] == "wort_observation"
            or parameters.get("temperature_input")
        ):
            return {
                **parameters,
                "default_temperature": {"value": BOIL_TEMPERATURE_C, "unit": "C"},
            }
        if (parameters["metric"] == "volume" and state.stage == "cooling") or (
            parameters["metric"] in {"volume", "wort_observation"}
            and state.stage == "transfer"
        ):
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
        if parameters["metric"] == "sample":
            samples = [
                (entry["occurred_at"], index, entry)
                for index, entry in enumerate(brew["journal"])
                if entry["type"] == "sample"
                and entry["stage"] == state.stage
                and entry.get("checkpoint") == parameters.get("checkpoint")
                and ("hydrometer" in entry or "refractometer" in entry)
            ]
            if not samples:
                return False
            latest = max(
                samples, key=lambda item: (datetime.fromisoformat(item[0]), item[1])
            )
            if state.stage == "boil" and parameters.get("checkpoint") == "end":
                order = (datetime.fromisoformat(latest[0]), latest[1])
                if any(
                    entry["type"] == "top_up_water_added"
                    and entry["stage"] == state.stage
                    and (datetime.fromisoformat(entry["occurred_at"]), index) > order
                    for index, entry in enumerate(brew["journal"])
                ):
                    return False
            return isinstance(
                reference_density(
                    latest[2],
                    density_profiles(brew["instruments"]),
                    hydrometer_only=brew["recipe"]["beerjson"]["type"] == "mead",
                ),
                NormalizedDensity,
            )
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
        metrics = (
            {"temperature", "volume"}
            if parameters["metric"] == "wort_observation"
            else {parameters["metric"]}
        )
        return any(
            entry["type"] == "measurement"
            and entry["stage"] == state.stage
            and not entry.get("automatic")
            and entry["metric"] in metrics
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
        if parameters.get("portion_required"):
            reading = {
                key: value for key, value in payload.items() if key != "portion_id"
            }
            portion = require_portion(
                payload.get("portion_id"), parameters.get("portion_options")
            )
            return {
                **self._entry(action, state, reading, parameters),
                "portion_id": portion,
            }
        return self._entry(action, state, payload, parameters)

    def _entry(
        self,
        action: Action,
        state: StageState,
        payload: Mapping[str, object],
        parameters: Mapping[str, object],
    ) -> Mapping[str, object]:
        measurement: Mapping[str, object] = action["parameters"]
        if measurement["metric"] == "sample":
            if not payload or payload.keys() - set(SAMPLE_READINGS):
                raise ValueError("Expected at least one sample reading")
            optical = payload.get("refractometer")
            if isinstance(optical, Mapping) and "temperature" in optical:
                raise ValueError("A new ATC reading does not accept a temperature")
            checkpoint = measurement.get("checkpoint")
            return {
                "type": "sample",
                **({"checkpoint": checkpoint} if checkpoint else {}),
                **payload,
            }
        if measurement["metric"] == "wort_observation":
            if (
                payload.keys() - {"volume", "temperature"}
                or "temperature" not in payload
            ):
                raise ValueError("Expected wort temperature and optional volume")
            if "volume" in payload:
                return {
                    "type": "measurement",
                    "metric": "volume",
                    "value": dict(payload),
                }
            return {
                "type": "measurement",
                "metric": "temperature",
                "value": payload["temperature"],
            }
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
        if measurement.get("temperature_input"):
            if payload.keys() != {"value"}:
                raise ValueError("Expected the measured volume with temperature")
            return {
                "type": "measurement",
                **{
                    key: value
                    for key, value in measurement.items()
                    if key != "temperature_input"
                },
                "value": payload["value"],
            }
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
