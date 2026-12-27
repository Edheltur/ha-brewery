"""Project final pre-fermentation volume from the accepted journal."""

from dataclasses import dataclass
from datetime import datetime
from math import fsum
from typing import TYPE_CHECKING, Literal

from custom_components.brewery.domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
)

from .portions import is_kettle_residual, portion_labels
from .report_measurements import journal_order
from .top_up import affects_pitch_composition
from .transfer import fermentation_anchors, transfer_pair

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.brew import StartedBrew

    from .transfer import FermentationAnchor


type VolumeIssue = Literal["missing", "stale", "unusable", "ambiguous"]


@dataclass(frozen=True, slots=True)
class PortionVolume:
    """Final volume in liters at 20 °C, with its journal identifiers."""

    anchor_id: str
    portion_id: str | None
    liters: float | None
    issue: VolumeIssue | None


@dataclass(frozen=True, slots=True)
class FinalVolume:
    """Complete output is available only when all portions are accounted for."""

    portions: tuple[PortionVolume, ...]
    liters: float | None
    issue: VolumeIssue | None


def pitch_index(brew: StartedBrew, anchor: FermentationAnchor, pitch: datetime) -> int:
    """Recover the exclusive journal boundary for a pitch at the same instant."""
    if (
        anchor.get("yeast_at_recording")
        and datetime.fromisoformat(anchor["occurred_at"]) == pitch
    ):
        return next(
            index
            for index, entry in enumerate(brew["journal"])
            if entry["id"] == anchor["id"]
        )
    return next(
        (
            index + 1
            for index, entry in enumerate(brew["journal"])
            if entry["id"] == anchor.get("yeast_after_entry_id")
        ),
        0,
    )


def _portion_liters(
    brew: StartedBrew,
    anchor: FermentationAnchor,
    portion_id: str,
    observed_at: datetime,
) -> tuple[float | None, VolumeIssue | None]:
    pitch_text = anchor.get("yeast_occurred_at")
    pitch = datetime.fromisoformat(pitch_text) if pitch_text is not None else None
    boundary = pitch_index(brew, anchor, pitch) if pitch is not None else None
    ordered = journal_order(brew)
    if (
        pitch is not None
        and pitch <= observed_at
        and any(
            moment == pitch
            and entry.get("portion_id") in {None, portion_id}
            and (boundary == 0 or entry.get("pitch_order_uncertain"))
            and affects_pitch_composition(entry)
            for moment, _, entry in ordered
        )
    ):
        return None, "ambiguous"

    for moment, index, entry in reversed(ordered):
        if moment > observed_at or entry.get("portion_id") not in {None, portion_id}:
            continue
        if (
            pitch is not None
            and boundary is not None
            and (moment > pitch or (moment == pitch and index >= boundary))
            and entry["id"] != anchor["id"]
        ):
            continue
        if entry["id"] == anchor["id"] and (
            anchor["type"] == "transfer" or "measured_volume" in anchor
        ):
            if pitch is not None and moment > pitch:
                return None, "ambiguous"
            pair = transfer_pair(anchor)
        elif affects_pitch_composition(entry) or (
            entry["type"] == "transition"
            and entry["stage"] in {"boil", "heating"}
            and entry["to"] == "cooling"
        ):
            return None, "stale"
        elif (
            entry.get("portion_id") == portion_id
            and entry["type"] == "measurement"
            and entry["metric"] == "volume"
            and not is_kettle_residual(entry)
        ):
            pair = entry["value"]
        else:
            continue
        if pair is None:
            return None, "missing"
        try:
            return TemperedVolume(pair).liters_at(REFERENCE_TEMPERATURE_C), None
        except ValueError:
            return None, "unusable"
    return None, "missing"


def final_volume(brew: StartedBrew, observed_at: datetime) -> FinalVolume:
    """Resolve final volume per stable portion and anchor without substituting plans."""
    known = portion_labels(brew)
    portions = tuple(
        PortionVolume(anchor["id"], portion_id, *reading)
        for anchor in fermentation_anchors(brew)
        if datetime.fromisoformat(anchor["occurred_at"]) <= observed_at
        for portion_id in [anchor.get("portion_id")]
        for reading in [
            _portion_liters(brew, anchor, portion_id, observed_at)
            if portion_id is not None and portion_id in known
            else (None, "ambiguous")
        ]
    )
    complete = (
        bool(portions)
        and {portion.portion_id for portion in portions} == set(known)
        and all(portion.liters is not None for portion in portions)
    )
    if not complete:
        issue: VolumeIssue = next(
            (portion.issue for portion in portions if portion.issue is not None),
            "missing",
        )
        return FinalVolume(portions, None, issue)
    return FinalVolume(
        portions,
        fsum(portion.liters for portion in portions if portion.liters is not None),
        None,
    )
