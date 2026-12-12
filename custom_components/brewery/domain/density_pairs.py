"""Explicit pairs of density observations from unfermented wort."""

from dataclasses import dataclass
from datetime import datetime
from math import isfinite
from statistics import mean
from typing import TYPE_CHECKING

from .density import (
    DensityUnavailable,
    density_profiles,
    extract_from_sg,
    gravity_sg,
    temperature_corrected_reading,
)

if TYPE_CHECKING:
    from collections.abc import Iterator, Mapping

    from ..models.generated.brew import (  # noqa: TID252
        Measurement2,
        SampleHydrometer,
        SampleRefractometer,
        StartedBrew,
    )
    from ..models.generated.instruments import InstrumentProfile  # noqa: TID252


@dataclass(frozen=True, slots=True)
class SampleWcf:
    """Estimated WCF and corrected optical minus hydrometer SG for one sample."""

    hydrometer_entry_id: str
    refractometer_entry_id: str
    wcf: float
    sg_difference: float
    hydrometer_plato: float
    refractometer_brix_before_wcf: float


@dataclass(frozen=True, slots=True)
class ProfileWcf:
    """Comparable samples from the same two pinned instrument profiles."""

    hydrometer: str
    refractometer: str
    applied_wcf: float
    samples: tuple[SampleWcf, ...]

    @property
    def count(self) -> int:
        """Count samples."""
        return len(self.samples)

    @property
    def average(self) -> float:
        """Return the arithmetic mean."""
        return mean(sample.wcf for sample in self.samples)

    @property
    def delta(self) -> float:
        """Return observed mean minus applied correction factor."""
        return self.average - self.applied_wcf

    @property
    def minimum(self) -> float:
        """Return the smallest sample factor."""
        return min(sample.wcf for sample in self.samples)

    @property
    def maximum(self) -> float:
        """Return the largest sample factor."""
        return max(sample.wcf for sample in self.samples)


def _observations(brew: StartedBrew) -> Iterator[Measurement2]:
    for entry in brew["journal"]:
        if entry["type"] == "measurement" and entry["metric"] == "density":
            yield entry


def linked_samples(
    brew: StartedBrew, profiles: Mapping[str, InstrumentProfile]
) -> list[tuple[Measurement2, Measurement2]]:
    """Validate links and return each pair in hydrometer, refractometer order."""
    seen: dict[str, Measurement2] = {}
    paired: set[str] = set()
    samples: list[tuple[Measurement2, Measurement2]] = []
    for entry in _observations(brew):
        entry_id = entry["id"]
        if entry_id in seen:
            raise ValueError(f"Duplicate density observation {entry_id!r}")
        if "paired_with" in entry:
            source_id = entry["paired_with"]
            source = seen.get(source_id)
            if source is None or source_id in paired:
                raise ValueError("Expected an earlier unpaired density observation")
            if source["stage"] != entry["stage"] or source.get(
                "checkpoint"
            ) != entry.get("checkpoint"):
                raise ValueError("Paired observations must share a measurement context")
            principle = profiles[entry["instrument"]]["principle"]
            if profiles[source["instrument"]]["principle"] == principle:
                raise ValueError("A pair requires a hydrometer and a refractometer")
            paired.update((source_id, entry_id))
            samples.append(
                (source, entry) if principle == "refractometer" else (entry, source)
            )
        seen[entry_id] = entry
    return samples


def available_pair_sources(
    brew: StartedBrew,
    profiles: Mapping[str, InstrumentProfile],
    stage: str,
    checkpoint: object,
    observed_at: datetime,
) -> dict[str, list[str]]:
    """Offer unused source observations and compatible second instrument names."""
    paired = {
        entry["id"] for sample in linked_samples(brew, profiles) for entry in sample
    }
    sources: dict[str, list[str]] = {}
    for entry in _observations(brew):
        if (
            entry["id"] in paired
            or entry["stage"] != stage
            or entry.get("checkpoint") != checkpoint
            or datetime.fromisoformat(entry["occurred_at"].upper()) > observed_at
        ):
            continue
        principle = profiles[entry["instrument"]]["principle"]
        alternatives = [
            name
            for name, profile in profiles.items()
            if profile["principle"] != principle
        ]
        if alternatives:
            sources[entry["id"]] = alternatives
    return sources


def _sample_wcf(
    hydrometer: Measurement2 | SampleHydrometer,
    refractometer: Measurement2 | SampleRefractometer,
    hydro_profile: InstrumentProfile,
    optical_profile: InstrumentProfile,
    ids: tuple[str, str],
) -> SampleWcf | None:
    hydro = temperature_corrected_reading(
        hydrometer["value"], hydrometer["temperature"], hydro_profile
    )
    optical = temperature_corrected_reading(
        refractometer["value"],
        refractometer["temperature"] if "type" in refractometer else None,
        optical_profile,
    )
    if isinstance(hydro, DensityUnavailable) or isinstance(optical, DensityUnavailable):
        return None
    hydro_sg = gravity_sg(hydro, hydro_profile["unit"])
    optical_sg = gravity_sg(optical / optical_profile["wcf"], optical_profile["unit"])
    if hydro_sg is None or optical_sg is None:
        return None
    if hydro_profile["unit"] == "sg":
        # The polynomial has a nonzero intercept error at exactly SG 1.
        plato = extract_from_sg(hydro_sg) if hydro_sg > 1 else 0
    else:
        plato = hydro
    if plato <= 0:
        return None
    wcf = optical / plato
    if not isfinite(wcf):
        return None
    return SampleWcf(
        *ids,
        wcf,
        optical_sg - hydro_sg,
        plato,
        optical,
    )


def wort_correction_factors(brew: StartedBrew) -> tuple[ProfileWcf, ...]:
    """Estimate WCF from the brew journal, whose density observations describe wort."""
    profiles = density_profiles(brew["instruments"])
    groups: dict[tuple[str, str], list[SampleWcf]] = {}

    def record(
        hydro: Measurement2 | SampleHydrometer,
        optical: Measurement2 | SampleRefractometer,
        ids: tuple[str, str],
    ) -> None:
        names = hydro["instrument"], optical["instrument"]
        sample = _sample_wcf(
            hydro, optical, profiles[names[0]], profiles[names[1]], ids
        )
        if sample is not None:
            groups.setdefault(names, []).append(sample)

    for hydro, optical in linked_samples(brew, profiles):
        record(hydro, optical, (hydro["id"], optical["id"]))
    for entry in brew["journal"]:
        if (
            entry["type"] == "sample"
            and not entry.get("wcf_pair_broken")
            and "hydrometer" in entry
            and "refractometer" in entry
        ):
            record(
                entry["hydrometer"], entry["refractometer"], (entry["id"], entry["id"])
            )
    return tuple(
        ProfileWcf(hydro, optical, profiles[optical]["wcf"], tuple(samples))
        for (hydro, optical), samples in groups.items()
    )
