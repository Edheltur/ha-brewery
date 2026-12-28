"""Normalize original wort readings using their pinned instrument profiles."""

from dataclasses import dataclass
from enum import StrEnum
from itertools import pairwise
from math import isclose, isfinite
from typing import TYPE_CHECKING

from .interpolation import bilinear, linear
from .quantities import temperature_c

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence

    from ..models.generated.instruments import (  # noqa: TID252
        InstrumentProfile,
        InstrumentRange,
        PhInstrumentProfile,
        TableCorrection,
    )
    from ..models.generated.vendor.beerjson.measureable_units import (  # noqa: TID252
        GravityType,
        TemperatureType,
    )


class DensityUnavailable(StrEnum):
    """Machine-readable reason why a valid reading has no comparable SG."""

    TEMPERATURE = "temperature_outside_correction"
    TABLE = "reading_outside_table"
    RESULT = "invalid_corrected_density"
    WCF = "wcf_applicability_unknown"


@dataclass(frozen=True, slots=True)
class NormalizedDensity:
    """Specific gravity at 20 °C."""

    sg: float


def _contains(bounds: InstrumentRange, value: float) -> bool:
    return bounds["minimum"] <= value <= bounds["maximum"]


def _validate_bounds(bounds: InstrumentRange) -> None:
    low, high = bounds["minimum"], bounds["maximum"]
    if not (isfinite(low) and isfinite(high) and low < high):
        raise ValueError("Expected finite, increasing instrument bounds")


def _validate_axis(axis: Sequence[float]) -> None:
    if (
        not axis
        or not all(map(isfinite, axis))
        or any(a >= b for a, b in pairwise(axis))
    ):
        raise ValueError("Expected a finite, strictly increasing correction axis")


def validate_profile(profile: InstrumentProfile | PhInstrumentProfile) -> None:
    """Check physical ranges and correction table invariants."""
    readings = profile["reading"]
    recommended = profile["recommended_c"]
    _validate_bounds(readings)
    _validate_bounds(recommended)
    if not isfinite(profile["resolution"]) or not 0 < profile["resolution"] <= (
        readings["maximum"] - readings["minimum"]
    ):
        raise ValueError("Invalid instrument resolution")
    maximum_sample_c = profile.get("maximum_sample_c")
    if maximum_sample_c is not None and (
        not isfinite(maximum_sample_c) or recommended["maximum"] > maximum_sample_c
    ):
        raise ValueError("Invalid maximum sample temperature")
    if profile["metric"] == "ph":
        if not 0 <= readings["minimum"] < readings["maximum"] <= 14:
            raise ValueError("Expected a pH scale within 0–14")
        return
    if profile["unit"] == "sg":
        if readings["minimum"] <= 0:
            raise ValueError("Expected a positive SG scale")
    elif not 0 <= readings["minimum"] < readings["maximum"] <= 100:
        raise ValueError("Expected a mass fraction scale within 0–100")
    correction = profile["correction"]
    if profile["principle"] == "refractometer":
        if (
            profile["unit"] != "brix"
            or "wcf" not in profile
            or not (isfinite(profile["wcf"]) and profile["wcf"] > 0)
        ):
            raise ValueError("Expected a Brix scale and positive finite WCF")
    elif "wcf" in profile or correction["type"] == "atc":
        raise ValueError("Invalid correction for a hydrometer")

    if correction["type"] == "none":
        reference = correction.get("reference_c")
        if reference is not None and not _contains(recommended, reference):
            raise ValueError("Invalid reference temperature")
        return
    allowed = correction["range_c"]
    _validate_bounds(allowed)
    if not all(
        _contains(allowed, value)
        for value in (recommended["minimum"], recommended["maximum"])
    ):
        raise ValueError("Recommended temperatures exceed the correction range")
    if correction["type"] != "table":
        return
    _validate_table(correction)


def _validate_table(correction: TableCorrection) -> None:
    allowed = correction["range_c"]
    temperatures = correction["temperatures_c"]
    _validate_axis(temperatures)
    reference = correction["reference_c"]
    if not (
        temperatures[0]
        <= allowed["minimum"]
        <= reference
        <= allowed["maximum"]
        <= temperatures[-1]
    ):
        raise ValueError("Invalid correction or reference temperature")
    columns = correction.get("readings")
    if columns is not None:
        _validate_axis(columns)
    width = 1 if columns is None else len(columns)
    rows = correction["offsets"]
    if len(rows) != len(temperatures) or any(
        len(row) != width or not all(map(isfinite, row)) for row in rows
    ):
        raise ValueError("Invalid correction table dimensions or offsets")
    if reference not in temperatures or any(rows[temperatures.index(reference)]):
        raise ValueError("Expected zero corrections at the reference temperature")


def index_profiles[
    Profile: (InstrumentProfile, InstrumentProfile | PhInstrumentProfile)
](
    profiles: Iterable[Profile],
) -> dict[str, Profile]:
    """Validate profiles and index them by their stable names."""
    indexed: dict[str, Profile] = {}
    for profile in profiles:
        name = profile["name"]
        if name in indexed:
            raise ValueError(f"Duplicate instrument profile {name!r}")
        validate_profile(profile)
        indexed[name] = profile
    return indexed


def density_profiles(
    profiles: Iterable[InstrumentProfile | PhInstrumentProfile],
) -> dict[str, InstrumentProfile]:
    """Index the frozen profiles eligible for a density reading."""
    return {
        profile["name"]: profile
        for profile in profiles
        if profile["metric"] == "density"
    }


def extract_from_sg(sg: float) -> float:
    """Evaluate the ASBC sucrose polynomial used for recipe targets."""
    return ((135.997 * sg - 630.272) * sg + 1111.14) * sg - 616.868


def gravity_sg(value: float, unit: str) -> float | None:
    """Convert a supported target or temperature-corrected reading to SG."""
    if not isfinite(value):
        return None
    if unit == "sg":
        return value if value > 0 else None
    if unit not in {"brix", "plato"} or not 0 <= value <= 100:
        return None
    if value == 0:
        return 1.0
    low, high = 1.0, 1.5
    if value > extract_from_sg(high):
        return None
    for _ in range(52):
        middle = (low + high) / 2
        if extract_from_sg(middle) < value:
            low = middle
        else:
            high = middle
    return (low + high) / 2


def validate_reading(
    value: GravityType, temperature: TemperatureType | None, profile: InstrumentProfile
) -> float | None:
    """Check a primary fact and return its temperature in Celsius, if recorded."""
    validate_profile(profile)
    if value["unit"] != profile["unit"] or not _contains(
        profile["reading"], value["value"]
    ):
        raise ValueError("Reading does not match the instrument scale")
    if temperature is None:
        if profile["correction"]["type"] != "atc":
            raise ValueError("A hydrometer reading requires a sample temperature")
        return None
    celsius = temperature_c(temperature)
    if "maximum_sample_c" in profile and celsius > profile["maximum_sample_c"]:
        raise ValueError("Sample temperature exceeds the instrument limit")
    return celsius


def outside_recommended_temperature(
    temperature: TemperatureType, profile: InstrumentProfile
) -> bool:
    """Indicate when the observation merits a temperature warning."""
    return not _contains(profile["recommended_c"], temperature_c(temperature))


def normalize_density(
    value: GravityType, temperature: TemperatureType | None, profile: InstrumentProfile
) -> NormalizedDensity | DensityUnavailable:
    """Convert a valid reading or report why its correction is unavailable."""
    reading = temperature_corrected_reading(value, temperature, profile)
    if isinstance(reading, DensityUnavailable):
        return reading
    sg = gravity_sg(reading / profile.get("wcf", 1), value["unit"])
    return DensityUnavailable.RESULT if sg is None else NormalizedDensity(sg)


def temperature_corrected_reading(
    value: GravityType, temperature: TemperatureType | None, profile: InstrumentProfile
) -> float | DensityUnavailable:
    """Return the reading in its instrument scale before any wort correction."""
    reading = value["value"]
    celsius = validate_reading(value, temperature, profile)
    if celsius is None:
        return reading
    correction = profile["correction"]
    if correction["type"] == "none":
        reference = correction.get("reference_c")
        if reference is not None and not isclose(
            celsius, reference, rel_tol=0, abs_tol=1e-9
        ):
            return DensityUnavailable.TEMPERATURE
    elif not _contains(correction["range_c"], celsius):
        return DensityUnavailable.TEMPERATURE
    if correction["type"] == "table" and not isclose(
        celsius, correction["reference_c"], rel_tol=0, abs_tol=1e-9
    ):
        temperatures = correction["temperatures_c"]
        offsets = correction["offsets"]
        if "readings" in correction:
            columns = correction["readings"]
            if not columns[0] <= reading <= columns[-1]:
                return DensityUnavailable.TABLE
            reading += bilinear(temperatures, columns, offsets, celsius, reading)
        else:
            reading += linear(temperatures, [row[0] for row in offsets], celsius)
    if profile["unit"] == "brix" and not 0 <= reading <= 100:
        return DensityUnavailable.RESULT
    return reading
