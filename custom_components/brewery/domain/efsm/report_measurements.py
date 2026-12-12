"""Read report measurements from the current brew journal."""

from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Literal

from custom_components.brewery.domain.density import (
    NormalizedDensity,
    density_profiles,
    normalize_density,
)
from custom_components.brewery.domain.tempered_volumes import TemperedVolume

if TYPE_CHECKING:
    from collections.abc import Mapping

    from custom_components.brewery.models.generated.brew import (
        BoilConditions,
        IngredientAdded,
        Measurement,
        Measurement1,
        Measurement2,
        Note,
        OperationCompleted,
        StartedBrew,
        Transfer,
        Transition,
        WaterAddition,
    )
    from custom_components.brewery.models.generated.instruments import InstrumentProfile


def journal_order(
    brew: StartedBrew,
) -> list[
    tuple[
        datetime,
        int,
        Transition
        | Measurement
        | IngredientAdded
        | BoilConditions
        | WaterAddition
        | Transfer
        | Note
        | OperationCompleted,
    ]
]:
    """Order facts by observation time, then by append order."""
    return sorted(
        (datetime.fromisoformat(entry["occurred_at"].upper()), index, entry)
        for index, entry in enumerate(brew["journal"])
    )


def actual_mash_water(brew: StartedBrew) -> TemperedVolume | None:
    """Return the latest confirmed mash water, including an explicit zero."""
    for _, _, entry in reversed(journal_order(brew)):
        if (
            entry["type"] == "measurement"
            and entry["stage"] == "mashing"
            and entry["metric"] == "mash_water_volume"
        ):
            return TemperedVolume(entry["value"])
    return None


def normalize_observation(
    entry: Measurement2, profiles: Mapping[str, InstrumentProfile]
) -> NormalizedDensity | None:
    """Use only the profile pinned to this observation."""
    result = normalize_density(
        entry["value"], entry["temperature"], profiles[entry["instrument"]]
    )
    return result if isinstance(result, NormalizedDensity) else None


@dataclass(frozen=True, slots=True)
class BoilCheckpoint:
    """Report facts and their order relative to changes in the kettle."""

    volume: TemperedVolume | None
    density: NormalizedDensity | None
    paired: bool
    order: tuple[datetime, int] | None


def boil_checkpoint(
    brew: StartedBrew, checkpoint: Literal["start", "end"]
) -> BoilCheckpoint:
    """Prefer a same-interval pair, while retaining independent facts if needed."""
    volume: Measurement1 | None = None
    density: Measurement2 | None = None
    volume_order: tuple[datetime, int] | None = None
    density_order: tuple[datetime, int] | None = None
    volume_fact = None
    density_fact = None
    profiles = density_profiles(brew["instruments"])
    for time, index, entry in reversed(journal_order(brew)):
        if entry["stage"] != "boil":
            continue
        if entry["type"] in {"top_up_water_added", "ingredient_added"}:
            if checkpoint == "end":
                break
            volume = density = None
            volume_order = density_order = None
            continue
        if entry["type"] != "measurement" or entry.get("checkpoint") != checkpoint:
            continue
        if volume is None and entry["metric"] == "volume":
            volume, volume_order = entry, (time, index)
            if volume_fact is None:
                volume_fact = TemperedVolume(entry["value"]), volume_order
        elif density is None and entry["metric"] == "density":
            density, density_order = entry, (time, index)
            if density_fact is None:
                density_fact = normalize_observation(entry, profiles), density_order
        if volume is not None and density is not None:
            result = normalize_observation(density, profiles)
            if TYPE_CHECKING:
                assert volume_order is not None
                assert density_order is not None
            return BoilCheckpoint(
                TemperedVolume(volume["value"]),
                result,
                result is not None,
                max(volume_order, density_order)
                if result is not None
                else volume_order,
            )
    return BoilCheckpoint(
        volume_fact[0] if volume_fact is not None else None,
        density_fact[0] if density_fact is not None else None,
        False,
        volume_fact[1]
        if volume_fact is not None
        else (density_fact[1] if density_fact is not None else None),
    )


def boil_boundary_readings(
    brew: StartedBrew, checkpoint: Literal["start", "end"]
) -> tuple[TemperedVolume, NormalizedDensity] | None:
    """Pair explicit boundary readings from the same interval between additions."""
    point = boil_checkpoint(brew, checkpoint)
    if point.paired and point.volume is not None and point.density is not None:
        return point.volume, point.density
    return None
