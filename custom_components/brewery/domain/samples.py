"""Validate and interpret the readings of one physical wort sample."""

from typing import TYPE_CHECKING

from .density import (
    DensityUnavailable,
    NormalizedDensity,
    normalize_density,
    validate_reading,
)

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from ..models.generated.brew import Sample  # noqa: TID252
    from ..models.generated.instruments import InstrumentProfile, PhInstrumentProfile  # noqa: TID252


SAMPLE_READINGS = ("hydrometer", "refractometer", "ph")


def validate_sample(
    sample: Sample, instruments: Sequence[InstrumentProfile | PhInstrumentProfile]
) -> None:
    """Check each original quantity against its pinned profile and principle."""
    profiles = {profile["name"]: profile for profile in instruments}
    hydrometer = sample.get("hydrometer")
    refractometer = sample.get("refractometer")
    for kind, reading, temperature in (
        ("hydrometer", hydrometer, hydrometer["temperature"] if hydrometer else None),
        ("refractometer", refractometer, None),
    ):
        if reading is None:
            continue
        profile = profiles.get(reading["instrument"])
        if (
            profile is None
            or profile["metric"] != "density"
            or profile["principle"] != kind
        ):
            raise ValueError(f"Expected a pinned {kind} profile")
        if kind == "refractometer" and "temperature" in reading:
            raise ValueError("A refractometer sample cannot have a temperature")
        validate_reading(reading["value"], temperature, profile)
    if "ph" in sample:
        reading_ph = sample["ph"]
        profile = profiles.get(reading_ph["instrument"])
        if profile is None or profile["metric"] != "ph":
            raise ValueError("Expected a pinned pH profile")
        value = reading_ph["value"]
        bounds = profile["reading"]
        if (
            value["unit"] != profile["unit"]
            or not bounds["minimum"] <= value["value"] <= bounds["maximum"]
        ):
            raise ValueError("Reading does not match the instrument scale")


def reference_density(
    sample: Sample,
    profiles: Mapping[str, InstrumentProfile],
    *,
    hydrometer_only: bool = False,
) -> NormalizedDensity | DensityUnavailable | None:
    """Use a suitable hydrometer, with fallback to optics from this sample."""
    result = None
    hydrometer = sample.get("hydrometer")
    for reading, temperature in (
        (hydrometer, hydrometer["temperature"] if hydrometer else None),
        (sample.get("refractometer"), None),
    ):
        if reading is None:
            continue
        profile = profiles[reading["instrument"]]
        candidate = (
            DensityUnavailable.WCF
            if hydrometer_only and profile["principle"] == "refractometer"
            else normalize_density(reading["value"], temperature, profile)
        )
        if isinstance(candidate, NormalizedDensity):
            return candidate
        if result is None:
            result = candidate
    return result
