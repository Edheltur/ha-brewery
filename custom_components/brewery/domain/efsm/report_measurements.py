"""Read report measurements from the current brew journal."""

from datetime import datetime
from typing import TYPE_CHECKING, Literal

from custom_components.brewery.domain.density import (
    NormalizedDensity,
    index_profiles,
    normalize_density,
)
from custom_components.brewery.domain.tempered_volumes import TemperedVolume

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.brew import (
        Measurement1,
        Measurement2,
        StartedBrew,
    )


def actual_mash_water(brew: StartedBrew) -> TemperedVolume | None:
    """Return the latest confirmed mash water, including an explicit zero."""
    readings = (
        (datetime.fromisoformat(entry["occurred_at"].upper()), index, entry["value"])
        for index, entry in enumerate(brew["journal"])
        if entry["type"] == "measurement"
        and entry["stage"] == "mashing"
        and entry["metric"] == "mash_water_volume"
    )
    latest = max(readings, default=None)
    return TemperedVolume(latest[2]) if latest is not None else None


def boil_boundary_readings(
    brew: StartedBrew, checkpoint: Literal["start", "end"]
) -> tuple[TemperedVolume, NormalizedDensity] | None:
    """Pair explicit boundary readings from the same interval between additions."""
    timeline = [
        (datetime.fromisoformat(entry["occurred_at"].upper()), index, entry)
        for index, entry in enumerate(brew["journal"])
        if entry["stage"] == "boil"
        and entry["type"] in {"measurement", "top_up_water_added", "ingredient_added"}
    ]
    volume: Measurement1 | None = None
    density: Measurement2 | None = None
    for _, _, entry in sorted(timeline, reverse=True):
        if entry["type"] != "measurement":
            # A complete start pair remains historical evidence from before an addition.
            if checkpoint == "end" or volume is not None or density is not None:
                return None
            continue
        if entry.get("checkpoint") != checkpoint:
            continue
        if volume is None and entry["metric"] == "volume":
            volume = entry
        elif density is None and entry["metric"] == "density":
            density = entry
        if volume is not None and density is not None:
            profiles = index_profiles(brew["instruments"])
            result = normalize_density(
                density["value"],
                density["temperature"],
                profiles[density["instrument"]],
            )
            if isinstance(result, NormalizedDensity):
                return TemperedVolume(volume["value"]), result
            return None
    return None
