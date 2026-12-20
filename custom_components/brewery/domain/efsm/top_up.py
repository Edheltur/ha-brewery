"""Record water added during the boil to adjust wort gravity."""

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from math import fsum, isfinite
from typing import TYPE_CHECKING

from custom_components.brewery.domain.density import (
    DensityUnavailable,
    density_profiles,
    gravity_sg,
)
from custom_components.brewery.domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
    with_temperature,
)

from .report_measurements import journal_order, observed_density

_TOP_UP_STEP_L = Decimal("0.1")

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import datetime

    from custom_components.brewery.domain.density import NormalizedDensity
    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import (
        Measurement1,
        StartedBrew,
    )
    from custom_components.brewery.models.generated.process import Action
    from custom_components.brewery.models.generated.tempered_volume import (
        TemperedVolumeType,
    )


@dataclass(frozen=True, slots=True)
class KettleReadings:
    """Latest intermediate facts and any additions made after each."""

    volume_l: float | None
    volume_estimated: bool
    density: NormalizedDensity | DensityUnavailable | None
    density_stale: bool
    target_sg: float | None

    def recommendation(self) -> TemperedVolumeType | None:
        """Calculate a dose only from fresh comparable facts."""
        if (
            self.volume_l is None
            or self.volume_estimated
            or self.density_stale
            or isinstance(self.density, DensityUnavailable)
            or self.density is None
            or self.target_sg is None
            or self.target_sg <= 1
        ):
            return None
        added_l = self.volume_l * (
            (self.density.sg - self.target_sg) / (self.target_sg - 1)
        )
        if not isfinite(added_l) or added_l <= 0:
            return None
        return with_temperature(
            {"value": added_l, "unit": "l"}, REFERENCE_TEMPERATURE_C
        )


def kettle_readings(
    brew: StartedBrew, stage: str, *, observed_at: datetime
) -> KettleReadings:
    """Recompute the display and freshness from the journal as of the query."""
    volume: Measurement1 | None = None
    density: NormalizedDensity | DensityUnavailable | None = None
    additions: list[float] = []
    volume_additions: tuple[float, ...] = ()
    density_stale = False
    profiles = density_profiles(brew["instruments"])
    for occurred_at, _, entry in reversed(journal_order(brew)):
        if entry["stage"] != stage or occurred_at > observed_at:
            continue
        if entry["type"] == "top_up_water_added":
            additions.append(
                TemperedVolume(entry["volume"]).liters_at(REFERENCE_TEMPERATURE_C)
            )
            continue
        if "checkpoint" in entry:
            continue
        if (
            volume is None
            and entry["type"] == "measurement"
            and entry["metric"] == "volume"
        ):
            volume = entry
            volume_additions = tuple(additions)
        if density is None:
            density = observed_density(entry, profiles)
            if density is not None:
                density_stale = bool(additions)
        if volume is not None and density is not None:
            break

    target = brew["recipe"]["beerjson"].get("original_gravity")
    target_sg = (
        gravity_sg(target["value"], target["unit"]) if target is not None else None
    )
    volume_l = None
    if volume is not None:
        measured = TemperedVolume(volume["value"]).liters_at(REFERENCE_TEMPERATURE_C)
        volume_l = fsum((measured, *volume_additions))
    return KettleReadings(
        volume_l, bool(volume_additions), density, density_stale, target_sg
    )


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
            readings = kettle_readings(brew, state.stage, observed_at=observed_at)
            recommended = readings.recommendation()
            if (
                isinstance(readings.density, DensityUnavailable)
                and not readings.density_stale
            ):
                parameters["density_unavailable"] = readings.density
            if recommended is not None:
                liters = Decimal(str(recommended["volume"]["value"]))
                if liters < _TOP_UP_STEP_L / 2:
                    parameters["top_up_below_step"] = recommended
                else:
                    recommended["volume"]["value"] = float(
                        liters.quantize(_TOP_UP_STEP_L, rounding=ROUND_HALF_UP)
                    )
                    parameters["recommended_top_up_volume"] = recommended
            parameters["kettle"] = {
                "volume_l": readings.volume_l,
                "volume_estimated": readings.volume_estimated,
                "density_sg": readings.density.sg
                if readings.density is not None
                and not isinstance(readings.density, DensityUnavailable)
                else None,
                "density_stale": readings.density_stale,
                "target_sg": readings.target_sg,
            }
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
