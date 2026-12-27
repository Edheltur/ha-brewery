"""Time intervals and traces for batch carbonation."""

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True, slots=True)
class AssignmentInterval:
    """One source's half-open assignment."""

    source_id: str
    started_at: datetime
    ended_at: datetime | None = None

    def __post_init__(self) -> None:
        if self.ended_at is not None and self.ended_at < self.started_at:
            raise ValueError("Assignment ends before it starts")

    def contains(self, at: datetime) -> bool:
        """Return whether the source is assigned at this instant."""
        return self.started_at <= at and (self.ended_at is None or at < self.ended_at)

    def overlaps(self, other: AssignmentInterval) -> bool:
        """Empty intervals and adjacent boundaries never conflict."""
        return (
            self.source_id == other.source_id
            and self.started_at != self.ended_at
            and other.started_at != other.ended_at
            and (self.ended_at is None or other.started_at < self.ended_at)
            and (other.ended_at is None or self.started_at < other.ended_at)
        )


@dataclass(frozen=True, slots=True)
class RegulatorSetting:
    """A manual setting, or a disconnect if pressure_bar is absent."""

    at: datetime
    pressure_bar: float | None


@dataclass(frozen=True, slots=True)
class RegulatorSegment:
    """A span with one known regulator setting."""

    started_at: datetime
    ended_at: datetime
    pressure_bar: float


def regulator_segments(
    settings: Iterable[RegulatorSetting], *, until: datetime
) -> list[RegulatorSegment]:
    """Build the known setting intervals, discarding disconnected gaps."""
    segments: list[RegulatorSegment] = []
    end = until
    ordered_settings = sorted(settings, key=lambda setting: setting.at)
    for setting in reversed(ordered_settings):
        if setting.at >= end:
            continue
        if setting.pressure_bar is not None:
            segments.append(RegulatorSegment(setting.at, end, setting.pressure_bar))
        end = setting.at
    return list(reversed(segments))
