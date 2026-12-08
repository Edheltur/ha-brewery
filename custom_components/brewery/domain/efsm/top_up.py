"""Record water added during the boil to adjust wort gravity."""

from datetime import datetime
from math import isfinite
from typing import TYPE_CHECKING

from custom_components.brewery.domain.density import (
    DensityUnavailable,
    gravity_sg,
    normalize_density,
)
from custom_components.brewery.domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
    with_temperature,
)

if TYPE_CHECKING:
    from collections.abc import Mapping

    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import (
        Measurement1,
        Measurement2,
        StartedBrew,
    )
    from custom_components.brewery.models.generated.process import Action
    from custom_components.brewery.models.generated.tempered_volume import (
        TemperedVolumeType,
    )


def _pre_top_up_readings(
    brew: StartedBrew, stage: str, *, observed_at: datetime
) -> tuple[Measurement1, Measurement2] | None:
    """Find both readings after the latest addition, in journal event order."""
    timeline = [
        (datetime.fromisoformat(entry["occurred_at"].upper()), index, entry)
        for index, entry in enumerate(brew["journal"])
        if entry["stage"] == stage
        and entry["type"] in {"measurement", "top_up_water_added"}
    ]
    volume: Measurement1 | None = None
    density: Measurement2 | None = None
    for occurred_at, _, entry in sorted(timeline, reverse=True):
        if occurred_at > observed_at:
            continue
        if entry["type"] == "top_up_water_added":
            break
        if entry["type"] != "measurement":
            continue
        if volume is None and entry["metric"] == "volume" and "checkpoint" not in entry:
            volume = entry
        elif (
            density is None
            and entry["metric"] == "density"
            and "checkpoint" not in entry
        ):
            density = entry
        if volume is not None and density is not None:
            return volume, density
    return None


def _recommended_top_up(
    brew: StartedBrew, stage: str, *, observed_at: datetime
) -> TemperedVolumeType | DensityUnavailable | None:
    target = brew["recipe"]["beerjson"].get("original_gravity")
    if target is None:
        return None
    target_sg = gravity_sg(target["value"], target["unit"])
    if target_sg is None or target_sg <= 1:
        return None
    readings = _pre_top_up_readings(brew, stage, observed_at=observed_at)
    if readings is None:
        return None

    volume, density = readings
    profiles = {profile["name"]: profile for profile in brew["instruments"]}
    name = density["instrument"]
    if name not in profiles:
        raise ValueError(f"Missing instrument snapshot {name!r}")
    gravity = normalize_density(
        density["value"], density["temperature"], profiles[name]
    )
    if isinstance(gravity, DensityUnavailable):
        return gravity
    if gravity.sg <= target_sg:
        return None

    wort_l = TemperedVolume(volume["value"]).liters_at(REFERENCE_TEMPERATURE_C)
    added_l = wort_l * ((gravity.sg - target_sg) / (target_sg - 1))
    if not isfinite(added_l) or added_l <= 0:
        return None
    return with_temperature({"value": added_l, "unit": "l"}, REFERENCE_TEMPERATURE_C)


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
        """Offer manual entry and a recommendation when readings are comparable."""
        parameters: dict[str, object] = {
            "default_temperature": {"value": REFERENCE_TEMPERATURE_C, "unit": "C"}
        }
        brew = context["brew"]
        if "recipe_id" not in brew:
            recommended = _recommended_top_up(
                brew, state.stage, observed_at=observed_at
            )
            if isinstance(recommended, DensityUnavailable):
                parameters["density_unavailable"] = recommended
            elif recommended is not None:
                parameters["recommended_top_up_volume"] = recommended
        return parameters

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
