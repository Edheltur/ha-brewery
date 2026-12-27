"""Read report measurements from the current brew journal."""

from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Literal

from custom_components.brewery.domain.density import (
    DensityUnavailable,
    NormalizedDensity,
    density_profiles,
    normalize_density,
)
from custom_components.brewery.domain.efsm.transfer import transfers
from custom_components.brewery.domain.samples import reference_density
from custom_components.brewery.domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
)

if TYPE_CHECKING:
    from collections.abc import Mapping

    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import (
        BoilConditions,
        FermenterPreparation,
        GravityIngredientAdded,
        IngredientAdded,
        Measurement,
        Measurement1,
        Measurement2,
        Measurement5,
        Note,
        OperationCompleted,
        Sample,
        StartedBrew,
        Transfer,
        Transition,
        WaterAddition,
    )
    from custom_components.brewery.models.generated.instruments import InstrumentProfile
    from custom_components.brewery.models.generated.tempered_volume import (
        TemperedVolumeType,
    )


type JournalRow = tuple[
    datetime,
    int,
    Transition
    | Measurement
    | GravityIngredientAdded
    | IngredientAdded
    | BoilConditions
    | WaterAddition
    | Transfer
    | FermenterPreparation
    | Sample
    | Note
    | OperationCompleted,
]


def journal_order(brew: StartedBrew) -> list[JournalRow]:
    """Order facts by observation time, then by append order."""
    return sorted(
        (datetime.fromisoformat(entry["occurred_at"].upper()), index, entry)
        for index, entry in enumerate(brew["journal"])
    )


type MashWaterSource = Literal["plan", "recorded"]


def measures_mash_water_on_heating(brew: StartedBrew) -> bool:
    """Distinguish pinned flows by the location of their measurement."""
    return any(
        stage["name"] == "mash_water_heating"
        and any(
            command.get("name") == "confirm_mash_water"
            and command.get("type") == "measurement"
            for command in stage.get("commands", ())
        )
        for stage in brew["process"]["stages"]
    )


def _mash_water_reading(brew: StartedBrew, stage: str) -> Measurement5 | None:
    for _, _, entry in reversed(journal_order(brew)):
        if (
            entry["type"] == "measurement"
            and entry["stage"] == stage
            and entry["metric"] == "mash_water_volume"
        ):
            return entry
    return None


def actual_mash_water(brew: StartedBrew) -> TemperedVolume | None:
    """Return the latest confirmed mash water, including an explicit zero."""
    stage = "mash_water_heating" if measures_mash_water_on_heating(brew) else "mashing"
    reading = _mash_water_reading(brew, stage)
    return TemperedVolume(reading["value"]) if reading is not None else None


def mash_water_balance(
    batch: Batch, brew: StartedBrew
) -> tuple[float | None, MashWaterSource | None, bool]:
    """Resolve the observed volume or the plan for a brew that entered mashing."""
    if not measures_mash_water_on_heating(brew):
        actual = actual_mash_water(brew)
        return (
            (actual.liters_at(REFERENCE_TEMPERATURE_C), None, False)
            if actual
            else (None, None, False)
        )

    source: MashWaterSource
    value: TemperedVolumeType | None
    reading = _mash_water_reading(brew, "mash_water_heating")
    if reading is not None:
        value, source = reading["value"], "recorded"
    elif any(
        entry["type"] == "transition" and entry["to"] == "mashing"
        for entry in brew["journal"]
    ):
        value, source = batch.get("water_plan", {}).get("mash_water_volume"), "plan"
    else:
        return None, None, False
    if value is not None:
        try:
            liters = TemperedVolume(value).liters_at(REFERENCE_TEMPERATURE_C)
        except ValueError:
            return None, None, source == "recorded"
        return liters, source, False
    return None, None, False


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
    volume_order: tuple[datetime, int] | None
    latest_volume: tuple[TemperedVolume, tuple[datetime, int]] | None
    density_recorded: bool = False


def pre_boil_checkpoint_stage(brew: StartedBrew) -> str:
    """Locate the start boundary in the process pinned to this brew."""
    return next(
        (
            stage["name"]
            for stage in brew["process"]["stages"]
            if any(
                "type" in command
                and command["type"] == "measurement"
                and command["parameters"].get("checkpoint") == "start"
                and command["parameters"]["metric"] == "volume"
                for command in stage.get("commands", ())
            )
        ),
        "boil",
    )


def _checkpoint_matches(
    entry: Mapping[str, object],
    checkpoint: str,
    portion_id: str | None,
    untagged: bool,
) -> bool:
    return entry.get("checkpoint") == (None if untagged else checkpoint) and (
        portion_id is None or entry.get("portion_id") == portion_id
    )


def boil_checkpoint(
    brew: StartedBrew,
    checkpoint: Literal["start", "end"],
    *,
    portion_id: str | None = None,
    untagged_pre_boil: bool = False,
) -> BoilCheckpoint:
    """Prefer a same-interval pair, while retaining independent facts if needed."""
    volume: Measurement1 | None = None
    density_seen = False
    result: NormalizedDensity | None = None
    volume_order: tuple[datetime, int] | None = None
    density_order: tuple[datetime, int] | None = None
    volume_fact = None
    density_fact = None
    profiles = density_profiles(brew["instruments"])
    stage = (
        "pre_boil"
        if untagged_pre_boil
        else pre_boil_checkpoint_stage(brew)
        if checkpoint == "start"
        else "boil"
    )
    separated = False
    ordered = (
        (time, index, entry)
        for time, index, entry in reversed(journal_order(brew))
        if entry["stage"] == stage
        and (portion_id is None or entry.get("portion_id") in {None, portion_id})
    )
    for time, index, entry in ordered:
        if untagged_pre_boil and entry["type"] in {
            "gravity_ingredient_added",
            "ingredient_added",
            "mash_water_added",
            "sparge_water_added",
            "top_up_water_added",
        }:
            break
        if stage != "boil" and entry["type"] == "sparge_water_added":
            separated |= volume is not None or density_seen
            continue
        if (
            entry["type"] == "ingredient_added"
            and entry["ingredient_kind"] == "fermentable"
        ):
            separated |= (volume is not None or density_seen) and entry["amount"][
                "value"
            ] != 0
            continue
        if stage == "boil" and entry["type"] in {
            "top_up_water_added",
            "gravity_ingredient_added",
            "ingredient_added",
        }:
            if checkpoint == "end":
                break
            volume = None
            density_seen = False
            volume_order = density_order = None
            continue
        if not _checkpoint_matches(entry, checkpoint, portion_id, untagged_pre_boil):
            continue
        if (
            entry["type"] == "measurement"
            and volume is None
            and entry["metric"] == "volume"
        ):
            volume, volume_order = entry, (time, index)
            if volume_fact is None:
                volume_fact = TemperedVolume(entry["value"]), volume_order
        elif not density_seen:
            candidate = observed_density(
                entry,
                profiles,
                hydrometer_only=brew["recipe"]["beerjson"]["type"] == "mead",
            )
            if candidate is not None:
                density_seen = True
                density_order = (time, index)
                result = candidate if isinstance(candidate, NormalizedDensity) else None
                if density_fact is None:
                    density_fact = result, density_order
        if volume is not None and density_seen:
            if TYPE_CHECKING:
                assert volume_order is not None
                assert density_order is not None
            return BoilCheckpoint(
                TemperedVolume(volume["value"]),
                result,
                result is not None and not separated,
                max(volume_order, density_order)
                if result is not None
                else volume_order,
                volume_order,
                volume_fact,
                density_recorded=True,
            )
    return BoilCheckpoint(
        volume_fact[0] if volume_fact is not None else None,
        density_fact[0] if density_fact is not None else None,
        False,
        volume_fact[1]
        if volume_fact is not None
        else (density_fact[1] if density_fact is not None else None),
        volume_fact[1] if volume_fact is not None else None,
        volume_fact,
        density_recorded=density_fact is not None,
    )


def observed_density(
    entry: Transition
    | Measurement
    | GravityIngredientAdded
    | IngredientAdded
    | BoilConditions
    | WaterAddition
    | Transfer
    | FermenterPreparation
    | Note
    | OperationCompleted
    | Sample,
    profiles: Mapping[str, InstrumentProfile],
    *,
    hydrometer_only: bool = False,
) -> NormalizedDensity | DensityUnavailable | None:
    """Distinguish a density attempt with no usable result from an unrelated fact."""
    if entry["type"] == "sample":
        if not hydrometer_only:
            return reference_density(entry, profiles)
        reading = entry.get("hydrometer")
        if reading is not None:
            return normalize_density(
                reading["value"],
                reading["temperature"],
                profiles[reading["instrument"]],
            )
    if entry["type"] == "measurement" and entry["metric"] == "density":
        profile = profiles[entry["instrument"]]
        if not hydrometer_only or profile["principle"] == "hydrometer":
            return normalize_density(entry["value"], entry["temperature"], profile)
    return None


def transfer_gravity(brew: StartedBrew) -> NormalizedDensity | None:
    """Read the comparable final transfer gravity for the brew report."""
    selected = transfer_observation(brew)
    return selected[0] if selected else None


def transfer_observation(
    brew: StartedBrew,
) -> tuple[NormalizedDensity, Sample | None] | None:
    """Read the last transfer density attempt for a single or established homogeneous transfer."""
    profiles = density_profiles(brew["instruments"])
    ordered = [entry for _, _, entry in journal_order(brew)]
    target_ids = {entry["id"] for entry in transfers(brew)}
    transfer_indices = [
        index for index, entry in enumerate(ordered) if entry["id"] in target_ids
    ]
    for index in range(len(ordered) - 1, -1, -1):
        entry = ordered[index]
        if entry["stage"] != "transfer" or entry.get("checkpoint") != "end":
            continue
        result = observed_density(
            entry,
            profiles,
            hydrometer_only=brew["recipe"]["beerjson"]["type"] == "mead",
        )
        if result is None:
            continue
        if not isinstance(result, NormalizedDensity) or not transfer_indices:
            return None
        first = min(index, transfer_indices[0])
        last = max(index, transfer_indices[-1])
        if any(
            event["type"] == "gravity_ingredient_added"
            or (
                event["type"] == "ingredient_added"
                and event["ingredient_kind"] == "fermentable"
                and event["amount"]["value"] > 0
            )
            for event in ordered[first + 1 : last + 1]
        ):
            return None
        if len(transfer_indices) > 1:
            first = min(index, transfer_indices[0])
            last = max(index, transfer_indices[-1])
            transition_index = next(
                (
                    candidate
                    for candidate in range(first - 1, -1, -1)
                    if ordered[candidate]["type"] == "transition"
                ),
                None,
            )
            if (
                transition_index is None
                or ordered[transition_index].get("to") != "transfer"
            ):
                return None
            if any(
                event["type"]
                in {
                    "transition",
                    "ingredient_added",
                    "top_up_water_added",
                    "sparge_water_added",
                }
                or (event["type"] == "transfer" and event["id"] not in target_ids)
                for event in ordered[transition_index + 1 : last + 1]
            ):
                return None
        return result, entry if entry["type"] == "sample" else None
    return None
