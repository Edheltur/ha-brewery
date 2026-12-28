"""Calculate the actual brew report from a pinned recipe and journal."""

# ruff: noqa: TID252

from dataclasses import dataclass, field
from datetime import datetime
from math import fsum, isfinite
from typing import TYPE_CHECKING, Literal

from ..density import NormalizedDensity, density_profiles, extract_from_sg, gravity_sg
from ..density_pairs import wort_correction_factors
from ..quantities import Mass, Volume, is_mass, temperature_c
from ..tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    WATER_DENSITY_AT_20_C,
    TemperedVolume,
)
from .addition_timing import (
    build_action_time_plan,
    duration_seconds,
    initial_charge,
    is_cooling_addition,
    recipe_action_time_plan,
    stage_duration,
    supports_fermentable_additions,
)
from .extract_yield import extract_potential_kg, wort_extract_kg
from .final_volume import final_volume
from .journal import current_end_volume
from .journal_corrections import stage_intervals
from .non_grain import is_non_grain
from .portions import portion_labels
from .report_availability import report_issues
from .report_measurements import (
    BoilCheckpoint,
    boil_checkpoint,
    journal_order,
    mash_water_balance,
    normalize_observation,
    observed_density,
    pre_boil_checkpoint_stage,
    transfer_gravity,
)
from .report_models import (
    BrewReport as BrewReport,
)
from .report_models import (
    ConclusionIssue,
    Density,
    DensityPoint,
    ExtractBalance,
    ExtractPoint,
    PhPoint,
    RecipeExtract,
    TemperaturePoint,
)
from .report_models import (
    StageDuration as StageDuration,
)
from .report_models import (
    VolumeBalance as VolumeBalance,
)
from .top_up import affects_pitch_composition, portion_readings
from .transfer import (
    current_residual_l,
    fermentation_anchors,
    pitch_index,
    transfer_pair,
    transferred_volume_l,
    transfers,
)

if TYPE_CHECKING:
    from ...models.generated.batch import Batch
    from ...models.generated.brew import BoilConditions, IngredientAdded, StartedBrew
    from ...models.generated.process import Process
    from ...models.generated.vendor.beerjson.measureable_units import VolumeType
    from ...models.generated.vendor.beerjson.recipe import RecipeType
    from ...models.generated.vendor.beerjson.timing import TimingType
    from .final_volume import FinalVolume
    from .report_measurements import JournalRow
    from .report_models import Cause, Point, Reason, Subject


def _difference(left: float | None, right: float | None) -> float | None:
    return left - right if left is not None and right is not None else None


def _ratio(
    amount: float | None, divisor: float | None, factor: float = 1
) -> float | None:
    if amount is None or divisor is None or divisor <= 0:
        return None
    result = amount / divisor * factor
    return result if isfinite(result) else None


def _density(sg: float | None) -> Density | None:
    if sg is None or not 1 <= sg <= 1.5:
        return None
    return Density(sg, 0.0 if sg == 1 else extract_from_sg(sg))


def target_density(recipe: RecipeType) -> Density | None:
    """Normalize the planned original gravity for comparison with observations."""
    target = recipe.get("original_gravity")
    if target is None:
        return None
    return _density(gravity_sg(target["value"], target["unit"]))


def _cooling_target(recipe: RecipeType) -> float | None:
    boil = recipe.get("boil")
    steps = boil.get("boil_steps", []) if boil is not None else []
    if not steps:
        return None
    final_step = steps[-1]
    if "chilling_type" not in final_step or "end_temperature" not in final_step:
        return None
    return temperature_c(final_step["end_temperature"])


def planned_efficiency(recipe: RecipeType) -> float | None:
    """Return the usable planned brewhouse efficiency."""
    value = recipe["efficiency"]["brewhouse"]["value"]
    return value if isfinite(value) and value >= 0 else None


def _measurement_mass(volume: float | None, density: Density | None) -> float | None:
    if volume == 0:
        return 0.0
    if volume is None or density is None:
        return None
    return wort_extract_kg(volume, density.sg, density.plato)


def _liters(volume: TemperedVolume | None) -> float | None:
    return None if volume is None else volume.liters_at(REFERENCE_TEMPERATURE_C)


def _water_sum(values: list[float]) -> float | None:
    return fsum(values) if values else None


def _stage_durations(
    brew: StartedBrew, observed_at: datetime
) -> tuple[str, float, list[StageDuration]]:
    intervals = stage_intervals(brew, list(brew["journal"]), observed_at=observed_at)
    current = next(reversed(intervals))
    recipe = brew["recipe"]["beerjson"]
    planned = {
        stage["name"]: duration_seconds(duration)
        for stage in brew["process"]["stages"]
        if (duration := stage_duration(stage, recipe)) is not None
        and duration["value"] >= 0
    }
    durations = []
    for name, (start, end) in intervals.items():
        if name in {"completed", "cancelled"}:
            continue
        elapsed = (end - start).total_seconds()
        finished = name != current
        target = planned.get(name)
        durations.append(
            StageDuration(
                name,
                start.isoformat(),
                elapsed,
                finished,
                target,
                _difference(elapsed, target) if finished else None,
            )
        )
    return current, fsum(stage.elapsed_seconds for stage in durations), durations


def _observations(
    brew: StartedBrew,
) -> tuple[
    list[PhPoint],
    list[DensityPoint],
    list[IngredientAdded],
    list[BoilConditions],
]:
    ph, densities, additions, boiling = [], [], [], []
    profiles = density_profiles(brew["instruments"])
    is_mead = brew["recipe"]["beerjson"]["type"] == "mead"
    for _, _, entry in journal_order(brew):
        time = entry["occurred_at"]
        if entry["type"] == "ingredient_added":
            additions.append(entry)
        elif entry["type"] == "boil_conditions":
            boiling.append(entry)
        elif entry["type"] == "sample":
            if "ph" in entry:
                ph.append(PhPoint(time, entry["stage"], entry["ph"]["value"]["value"]))
            density = observed_density(entry, profiles, hydrometer_only=is_mead)
            if density is not None:
                densities.append(
                    DensityPoint(
                        time,
                        entry["stage"],
                        _density(density.sg)
                        if isinstance(density, NormalizedDensity)
                        else None,
                    )
                )
        elif entry["type"] == "measurement":
            if entry["metric"] == "ph":
                ph.append(PhPoint(time, entry["stage"], entry["value"]["value"]))
            elif entry["metric"] == "density":
                normalized = (
                    None
                    if is_mead
                    and profiles[entry["instrument"]]["principle"] == "refractometer"
                    else normalize_observation(entry, profiles)
                )
                densities.append(
                    DensityPoint(
                        time,
                        entry["stage"],
                        _density(normalized.sg) if normalized is not None else None,
                    )
                )
    return ph, densities, additions, boiling


def cooling_history(
    brew: StartedBrew, *, observed_at: datetime
) -> list[TemperaturePoint]:
    """Project explicit cooling readings, including temperatures recorded with volumes."""
    points = []
    for time, _, entry in journal_order(brew):
        if time > observed_at:
            break
        if entry["stage"] != "cooling" or entry["type"] != "measurement":
            continue
        if entry["metric"] == "temperature":
            temperature = entry["value"]
        elif entry["metric"] == "volume":
            temperature = entry["value"]["temperature"]
        else:
            continue
        points.append(
            TemperaturePoint(entry["occurred_at"], temperature_c(temperature))
        )
    return points


def cooling_rate(points: list[TemperaturePoint]) -> float | None:
    """Calculate average cooling over the observed interval in degrees per minute."""
    if len(points) < 2:
        return None
    first, last = points[0], points[-1]
    elapsed = datetime.fromisoformat(last.occurred_at.upper()) - datetime.fromisoformat(
        first.occurred_at.upper()
    )
    return _ratio(first.temperature_c - last.temperature_c, elapsed.total_seconds(), 60)


def planned_liters(amount: VolumeType | None) -> float | None:
    """Return a planned volume suitable for comparison with observations."""
    if amount is None:
        return None
    liters = Volume(amount).magnitude_in("l")
    return liters if isfinite(liters) and liters >= 0 else None


def _extract_changes_volume(
    brew: StartedBrew,
    start: tuple[datetime, int] | None,
    end: tuple[datetime, int] | None,
) -> bool:
    if start is None or end is None:
        return False
    facts = {
        entry["recipe_addition_index"]: ((time, index), entry["amount"]["value"])
        for time, index, entry in journal_order(brew)
        if entry["type"] == "ingredient_added"
        and entry["ingredient_kind"] == "fermentable"
    }
    supports_extract = supports_fermentable_additions(brew["process"])
    for index, ingredient in enumerate(
        brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    ):
        if ingredient["type"] == "grain":
            continue
        if index in facts:
            order, amount = facts[index]
            if start < order < end and amount > 0:
                return True
        elif (supports_extract or ingredient["amount"]["value"] != 0) and extract_phase(
            ingredient.get("timing", {})
        ) in {"boil", None}:
            return True
    return False


def extract_phase(timing: TimingType) -> str | None:
    """Resolve the report phase of a non-grain fermentable addition."""
    match timing.get("use"):
        case "add_to_mash":
            return "mashing"
        case "add_to_boil":
            return "cooling" if is_cooling_addition(timing) else "boil"
        case "add_to_fermentation" | "add_to_package":
            return "outside"
        case _:
            return None


def _volumes(
    batch: Batch,
    brew: StartedBrew,
    start: BoilCheckpoint,
    grain_kg: float | None,
    *,
    no_sparge_planned: bool,
) -> tuple[VolumeBalance, float | None]:
    mash, mash_source, mash_unusable = mash_water_balance(batch, brew)
    end_reading = current_end_volume(brew, "boil", invalidated_by="top_up_water_added")
    end_l, end_order = end_reading if end_reading is not None else (None, None)
    start_volume, start_order = start.latest_volume or (None, None)
    sparge_values, top_up_values, top_up_before_start, interval_top_ups = [], [], [], []
    top_up_before_pair = []
    unaccounted_volume_change = _extract_changes_volume(brew, start_order, end_order)
    for time, index, entry in journal_order(brew):
        order = (time, index)
        in_interval = (
            start_order is not None
            and end_order is not None
            and start_order < order < end_order
        )
        # Recorded transfer volumes are positive when present. An unmeasured
        # transfer also prevents interpreting the balance as evaporation.
        unaccounted_volume_change |= in_interval and entry["type"] == "transfer"
        if entry["type"] not in {"sparge_water_added", "top_up_water_added"}:
            continue
        liters = TemperedVolume(entry["volume"]).liters_at(REFERENCE_TEMPERATURE_C)
        if entry["type"] == "sparge_water_added":
            sparge_values.append(liters)
        elif entry["stage"] == "boil":
            top_up_values.append(liters)
            if start.volume_order is not None and order < start.volume_order:
                top_up_before_pair.append(liters)
            if start_order is not None and order < start_order:
                top_up_before_start.append(liters)
            elif in_interval:
                interval_top_ups.append(liters)
    sparge = _water_sum(sparge_values)
    top_up = _water_sum(top_up_values)
    # A recorded total can use a zero sparge plan when no sparge was applicable.
    base_water = (
        mash + fsum(sparge_values)
        if mash is not None and (sparge is not None or no_sparge_planned)
        else None
    )
    pre_boil_water = (
        base_water + fsum(top_up_before_start) if base_water is not None else None
    )
    paired_water = (
        base_water + fsum(top_up_before_pair) if base_water is not None else None
    )
    water = base_water + fsum(top_up_values) if base_water is not None else None
    start_l = _liters(start_volume)
    transferred = transferred_volume_l(brew)
    residual = current_residual_l(brew)
    recipe = brew["recipe"]["beerjson"]
    planned_transfer = planned_liters(recipe["batch_size"])
    boil = recipe.get("boil")
    planned_boil_start = (
        planned_liters(boil.get("pre_boil_size")) if boil is not None else None
    )
    evaporation = (
        start_l + fsum(interval_top_ups) - end_l
        if start_l is not None and end_l is not None
        else None
    )
    interval_seconds = (
        (end_order[0] - start_order[0]).total_seconds()
        if start_order is not None and end_order is not None
        else None
    )
    evaporation_rate = (
        _ratio(evaporation, interval_seconds, 3600)
        if evaporation is not None
        and evaporation >= 0
        and not unaccounted_volume_change
        else None
    )
    return VolumeBalance(
        mash_water_l=mash,
        mash_water_source=mash_source,
        mash_water_unusable=mash_unusable,
        sparge_water_l=sparge,
        boil_top_up_l=top_up,
        total_water_l=water,
        boil_start_l=start_l,
        planned_boil_start_l=planned_boil_start,
        boil_start_delta_l=_difference(start_l, planned_boil_start),
        boil_end_l=end_l,
        transferred_l=transferred,
        residual_l=residual,
        planned_transfer_l=planned_transfer,
        transfer_delta_l=_difference(transferred, planned_transfer),
        water_yield_pct=_ratio(transferred, water, 100),
        mash_water_l_per_kg=_ratio(mash, grain_kg),
        water_l_per_transferred_l=_ratio(water, transferred),
        pre_boil_volume_difference_l=_difference(pre_boil_water, start_l),
        post_boil_volume_difference_l=_difference(end_l, transferred),
        transferred_wort_pct=_ratio(transferred, end_l, 100),
        evaporation_balance_l=evaporation,
        evaporation_l_per_hour=evaporation_rate,
        evaporation_pct_per_hour=_ratio(evaporation_rate, start_l, 100),
    ), paired_water


def _sum_known(values: list[float | None]) -> float | None:
    if None in values:
        return None
    return fsum(value for value in values if value is not None)


@dataclass(slots=True)
class _NonGrainExtract:
    mash: list[float | None] = field(default_factory=list)
    kettle: list[float | None] = field(default_factory=list)
    fermenters: list[float | None] = field(default_factory=list)
    boil: list[float | None] = field(default_factory=list)
    after_boil: list[float | None] = field(default_factory=list)
    pre_boil_material: bool = False
    final_scope_changed: bool = False
    unconfirmed_mash: bool = False
    unconfirmed_later: bool = False

    def unconfirmed(self, phase: str | None) -> None:
        if phase in {"mashing", None}:
            self.mash.append(None)
            self.pre_boil_material = self.unconfirmed_mash = True
        if phase != "cooling":
            self.kettle.append(None)
        if phase in {"boil", None}:
            self.boil.append(None)
        if phase != "mashing":
            self.after_boil.append(None)
            self.unconfirmed_later = True
        self.fermenters.append(None)


def _non_grain_extract(
    brew: StartedBrew, start: BoilCheckpoint, end: BoilCheckpoint
) -> _NonGrainExtract:
    result = _NonGrainExtract()
    ordered = journal_order(brew)
    confirmed = {
        entry["recipe_addition_index"]: ((time, index), entry)
        for time, index, entry in ordered
        if entry["type"] == "ingredient_added"
        and entry["ingredient_kind"] == "fermentable"
    }
    last_transfer = max(
        (
            (time, index)
            for time, index, entry in ordered
            if entry["type"] == "transfer" and entry["stage"] == "transfer"
        ),
        default=None,
    )
    supports_extract = supports_fermentable_additions(brew["process"])
    for index, ingredient in enumerate(
        brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    ):
        if ingredient["type"] == "grain":
            continue
        if index not in confirmed:
            phase = extract_phase(ingredient.get("timing", {}))
            if (
                supports_extract or ingredient["amount"]["value"] != 0
            ) and phase != "outside":
                result.unconfirmed(phase)
            continue
        order, fact = confirmed[index]
        amount = fact["amount"]
        if amount["value"] == 0:
            continue
        potential = extract_potential_kg({**ingredient, "amount": amount})
        early = fact["stage"] == "mashing"
        before_start = order <= start.order if start.order is not None else early
        before_end = order <= end.order if end.order is not None else early
        if before_start:
            result.mash.append(potential)
            result.pre_boil_material = True
        if before_end:
            result.kettle.append(potential)
            if start.order is not None and start.order < order:
                result.boil.append(potential)
        elif end.order is None and fact["stage"] == "boil":
            result.kettle.append(None)
        if last_transfer is not None and order < last_transfer:
            result.fermenters.append(potential)
            if end.order is None:
                result.after_boil.append(None)
            elif end.order < order:
                result.after_boil.append(potential)
        result.final_scope_changed |= not early
    _add_manual_extract(result, ordered, start, end, last_transfer)
    return result


def _add_manual_extract(
    result: _NonGrainExtract,
    ordered: list[JournalRow],
    start: BoilCheckpoint,
    end: BoilCheckpoint,
    last_transfer: tuple[datetime, int] | None,
) -> None:
    """A fact supplies a mass, but its contribution to extract is unknown."""
    for time, index, entry in ordered:
        if entry["type"] != "gravity_ingredient_added":
            continue
        order = (time, index)
        if start.order is not None and order <= start.order:
            result.mash.append(None)
            result.pre_boil_material = True
        if end.order is None or order <= end.order:
            result.kettle.append(None)
            if start.order is not None and start.order < order:
                result.boil.append(None)
        if last_transfer is None or order < last_transfer:
            result.fermenters.append(None)
            if end.order is None or end.order < order:
                result.after_boil.append(None)
        result.final_scope_changed = True


def _recipe_extract(
    brew: StartedBrew, start: BoilCheckpoint, end: BoilCheckpoint
) -> RecipeExtract:
    additions = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    ordered = journal_order(brew)
    confirmed = {
        entry["recipe_addition_index"]: (
            time,
            index,
            entry["stage"],
            entry.get("amount"),
        )
        for time, index, entry in ordered
        if entry["type"] == "ingredient_added" and entry["ingredient_kind"] == "malt"
    }
    for time, index, entry in ordered:
        if (
            entry["type"] == "transition"
            and entry["stage"] == "mash_water_heating"
            and entry["to"] == "mashing"
        ):
            confirmed.update(
                (addition.index, (time, index, entry["to"], None))
                for addition in initial_charge(build_action_time_plan(brew))
                if addition.kind == "malt"
            )
            break
    mash: list[float | None] = []
    kettle: list[float | None] = []
    fermenters: list[float | None] = []
    boil_added: list[float | None] = []
    grain: list[float | None] = []
    unconfirmed_mash = unconfirmed_later = False
    grain_applicable = False
    for index, addition in enumerate(additions):
        amount = addition["amount"]
        fact = confirmed.get(index)
        timing = addition.get("timing", {})
        use = timing.get("use")
        if addition["type"] != "grain":
            continue
        if fact is None:
            if amount["value"] == 0 or use in {"add_to_fermentation", "add_to_package"}:
                continue
            early = use in {"add_to_mash", None}
            if early:
                unconfirmed_mash = True
                mash.append(None)
                grain.append(None)
                grain_applicable = True
                kettle.append(None)
            else:
                unconfirmed_later = True
                planned_after_boil = (
                    use == "add_to_boil"
                    and timing.get("time", {}).get("value") == 0
                    and timing.get("duration", {}).get("value", 0) > 0
                )
                if not planned_after_boil:
                    boil_added.append(None)
                    kettle.append(None)
            fermenters.append(None)
            continue

        time, journal_index, stage, actual = fact
        order = (time, journal_index)
        amount = amount.copy()
        amount["value"] = (actual or amount)["value"]
        potential = extract_potential_kg({**addition, "amount": amount})
        fermenters.append(potential)
        if stage == "mashing":
            mash.append(potential)
            kettle.append(potential)
            grain_applicable |= amount["value"] > 0
            grain.append(Mass(amount).magnitude_in("kg") if is_mass(amount) else None)
        elif stage == "boil" and end.order is not None and order <= end.order:
            kettle.append(potential)
            if start.order is not None and start.order < order:
                boil_added.append(potential)
            elif potential != 0:
                mash.append(None)

    late = _non_grain_extract(brew, start, end)
    mash.extend(late.mash)
    kettle.extend(late.kettle)
    fermenters.extend(late.fermenters)
    boil_added.extend(late.boil)
    return RecipeExtract(
        _sum_known(grain) if grain else None,
        _sum_known(mash) if mash else None,
        _sum_known(kettle) if kettle else None,
        _sum_known(fermenters) if fermenters else None,
        _sum_known(boil_added)
        if start.order is not None and end.order is not None
        else None,
        unconfirmed_mash or late.unconfirmed_mash,
        unconfirmed_later or late.unconfirmed_later,
        grain_applicable,
        _sum_known(late.after_boil),
        late.pre_boil_material,
        late.final_scope_changed,
    )


def _point(
    density: Density | None,
    mass: float | None,
    potential: float | None,
    grain_kg: float | None,
) -> ExtractPoint:
    return ExtractPoint(
        density, mass, potential, _ratio(mass, potential, 100), _ratio(mass, grain_kg)
    )


def _extract_balance(
    brew: StartedBrew,
    start: BoilCheckpoint,
    end: BoilCheckpoint,
    volumes: VolumeBalance,
    pre_boil_water: float | None,
    recipe_extract: RecipeExtract,
) -> ExtractBalance:
    early_density = _density(start.density.sg) if start.density is not None else None
    kettle_density = _density(end.density.sg) if end.density is not None else None
    og = transfer_gravity(brew)
    final_density = _density(og.sg) if og is not None else None

    early_volume = _liters(start.volume)
    early_mass = _measurement_mass(
        early_volume, early_density if start.paired else None
    )
    kettle_mass = _measurement_mass(
        _liters(end.volume), kettle_density if end.paired else None
    )
    transfer_mass = _measurement_mass(volumes.transferred_l, final_density)
    wort_water_kg = None
    if early_volume == 0:
        wort_water_kg = 0.0
    elif (
        early_mass is not None
        and early_density is not None
        and early_volume is not None
    ):
        wort_water_kg = (
            early_volume * early_density.sg * WATER_DENSITY_AT_20_C - early_mass
        )
    water_loss_kg = (
        _difference(
            pre_boil_water * WATER_DENSITY_AT_20_C
            if pre_boil_water is not None
            else None,
            wort_water_kg,
        )
        if not recipe_extract.pre_boil_added_material
        else None
    )
    boil_change = _difference(kettle_mass, early_mass)
    recipe = brew["recipe"]["beerjson"]
    target = target_density(recipe)
    efficiency_target = planned_efficiency(recipe)
    grain_kg = recipe_extract.grain_kg
    fermenters = _point(
        final_density, transfer_mass, recipe_extract.transferred_potential_kg, grain_kg
    )
    return ExtractBalance(
        boil_start=_point(
            early_density, early_mass, recipe_extract.mash_potential_kg, grain_kg
        ),
        boil_end=_point(
            kettle_density, kettle_mass, recipe_extract.kettle_potential_kg, grain_kg
        ),
        fermenters_estimate=fermenters,
        grain_kg=recipe_extract.grain_kg,
        estimated_pre_boil_water_loss_kg=water_loss_kg,
        estimated_pre_boil_water_loss_kg_per_kg=_ratio(
            water_loss_kg, recipe_extract.grain_kg
        ),
        unrecovered_mash_extract_kg=_difference(
            recipe_extract.mash_potential_kg, early_mass
        ),
        pre_boil_extract_kg_per_kg=_ratio(early_mass, recipe_extract.grain_kg),
        boil_added_extract_kg=recipe_extract.boil_added_kg,
        boil_extract_balance_kg=_difference(boil_change, recipe_extract.boil_added_kg),
        extract_left_out_of_fermenters_kg=_difference(
            kettle_mass + recipe_extract.post_boil_added_kg
            if kettle_mass is not None and recipe_extract.post_boil_added_kg is not None
            else None,
            transfer_mass,
        ),
        target_density=target,
        final_density_delta=Density(
            final_density.sg - target.sg, final_density.plato - target.plato
        )
        if final_density is not None and target is not None
        else None,
        planned_brewhouse_efficiency_pct=efficiency_target,
        brewhouse_efficiency_delta_pp=_difference(
            fermenters.efficiency_pct
            if not recipe_extract.final_scope_changed
            else None,
            efficiency_target,
        ),
    )


def _report_liters(volume: TemperedVolume | None) -> float | None:
    try:
        return _liters(volume)
    except ValueError, OverflowError:
        return None


def _heat_volume_bounds(
    ordered: list[JournalRow],
) -> tuple[JournalRow | None, JournalRow | None]:
    start = next(
        (
            (moment, index)
            for moment, index, entry in ordered
            if entry["type"] == "transition" and entry["to"] == "heating"
        ),
        None,
    )
    end = next(
        (
            (moment, index)
            for moment, index, entry in ordered
            if entry["type"] == "transition" and entry["stage"] == "heating"
        ),
        None,
    )
    observations = [
        (moment, index, entry)
        for moment, index, entry in ordered
        if entry["type"] == "measurement" and entry["metric"] == "volume"
    ]
    before = next(
        (
            row
            for row in reversed(observations)
            if start is not None and row[:2] < start and row[2]["stage"] == "mixing"
        ),
        None,
    )
    after = [
        row
        for row in observations
        if end is not None and row[:2] > end and row[2]["stage"] == "cooling"
    ]
    if not after:
        return before, None
    # A later unsuitable reading invalidates the historical boundary rather than
    # silently reusing the earlier usable reading.
    latest = after[-1]
    return before, latest if _heat_reading_l(latest) is None else after[0]


def _non_grain_evaporation(
    brew: StartedBrew,
    stage: Literal["boil", "heating"] | None,
    start: BoilCheckpoint,
    end: BoilCheckpoint,
    observed_at: datetime,
) -> tuple[float | None, float | None, float | None, Cause | None]:
    if stage is None:
        return None, None, None, None
    ordered = [row for row in journal_order(brew) if row[0] <= observed_at]
    first, first_l = start.volume_order, _report_liters(start.volume)
    last, last_l = end.volume_order, _report_liters(end.volume)
    before_subject: Subject = "boil_start_volume"
    after_subject: Subject = "boil_end_volume"
    if stage == "heating":
        before_subject, after_subject = "heat_start_volume", "heat_end_volume"
        before, after = _heat_volume_bounds(ordered)
        if before is None:
            return None, None, None, ("missing_fact", before_subject)
        if after is None:
            return None, None, None, ("missing_fact", after_subject)
        if (
            before[2].get("portion_id") != after[2].get("portion_id")
            or len(portion_labels(brew)) > 1
        ):
            return None, None, None, ("unusable_pair", "thermal_volume_pair")
        first, last = (before[0], before[1]), (after[0], after[1])
        first_l = _heat_reading_l(before)
        last_l = _heat_reading_l(after)
    if first is None or first_l is None:
        return (
            None,
            None,
            None,
            ("missing_fact" if first is None else "unusable_pair", before_subject),
        )
    if last is None or last_l is None:
        return (
            None,
            None,
            None,
            ("missing_fact" if last is None else "unusable_pair", after_subject),
        )
    if first >= last:
        return None, None, None, ("unusable_pair", "thermal_volume_pair")
    top_ups = _thermal_interval_top_ups(ordered, first, last)
    if top_ups is None:
        return None, None, None, ("unusable_pair", "thermal_volume_pair")
    try:
        evaporation = fsum((first_l, *top_ups, -last_l))
    except OverflowError:
        return None, None, None, ("unusable_pair", "thermal_volume_pair")
    hours = (last[0] - first[0]).total_seconds() / 3600
    rate = _ratio(evaporation, hours) if evaporation >= 0 else None
    cause: Cause | None = None
    if rate is None:
        cause = (
            ("unusable_pair", "thermal_volume_pair")
            if hours > 0
            else ("zero_denominator", "thermal_duration")
        )
    elif first_l == 0:
        cause = "zero_denominator", before_subject
    return evaporation, rate, _ratio(rate, first_l, 100), cause


def _thermal_interval_top_ups(
    ordered: list[JournalRow], first: tuple[datetime, int], last: tuple[datetime, int]
) -> list[float] | None:
    top_ups = []
    for moment, index, entry in ordered:
        if not first < (moment, index) < last:
            continue
        if entry["type"] == "top_up_water_added" and entry.get("portion_id") is None:
            amount = _report_liters(TemperedVolume(entry["volume"]))
            if amount is None:
                return None
            top_ups.append(amount)
        elif affects_pitch_composition(entry) or entry["type"] in {
            "transfer",
            "fermenter_preparation",
        }:
            return None
    return top_ups


def _heat_reading_l(row: JournalRow) -> float | None:
    entry = row[2]
    if entry["type"] == "measurement" and entry["metric"] == "volume":
        return _report_liters(TemperedVolume(entry["value"]))
    return None


def _mixing_positions(recipe: RecipeType, process: Process) -> set[int]:
    return {
        row.addition.index
        for row in recipe_action_time_plan(recipe, process)
        if row.stage == "mixing"
        and row.addition is not None
        and row.addition.kind == "fermentable"
    }


def _hydromodule_types(recipe: RecipeType) -> set[str]:
    return {"honey"} if recipe["type"] == "mead" else {"extract", "dry extract"}


def non_grain_planned_ratios(
    recipe: RecipeType, process: Process, main_l: float | None, dilution_l: float | None
) -> tuple[float | None, float | None]:
    """Use only the relevant ingredient masses and planned process-water charges."""
    initial_positions = _mixing_positions(recipe, process)
    kinds = _hydromodule_types(recipe)
    masses = {
        index: Mass(amount).magnitude_in("kg") if is_mass(amount) else None
        for index, ingredient in enumerate(
            recipe["ingredients"]["fermentable_additions"]
        )
        if ingredient["type"] in kinds
        and extract_phase(ingredient.get("timing", {})) != "outside"
        for amount in [ingredient["amount"]]
    }
    return (
        _ratio(
            main_l,
            _sum_known(
                [mass for index, mass in masses.items() if index in initial_positions]
            ),
        ),
        _ratio(_sum_known([main_l, dilution_l]), _sum_known(list(masses.values()))),
    )


def _non_grain_final_extract(
    brew: StartedBrew,
    final: FinalVolume,
    observed_at: datetime,
    potential: float | None,
) -> tuple[ExtractPoint, Cause | None, Cause | None]:
    anchors = fermentation_anchors(brew)
    output = final.liters
    individual_density_cause: Cause | None = None
    final_densities: list[Density | None] = []
    final_masses_measured: list[float | None] = []
    for anchor, portion in zip(
        (
            anchor
            for anchor in anchors
            if datetime.fromisoformat(anchor["occurred_at"]) <= observed_at
        ),
        final.portions,
        strict=True,
    ):
        if portion.portion_id is None:
            individual_density_cause = ("missing_fact", "confirmed_og_basis")
            final_densities.append(None)
            final_masses_measured.append(None)
            continue
        pitch = anchor.get("yeast_occurred_at")
        time = datetime.fromisoformat(pitch) if pitch is not None else observed_at
        _, readings = portion_readings(
            brew,
            portion.portion_id,
            observed_at=time,
            before_pitch_index=pitch_index(brew, anchor, time)
            if pitch is not None
            else None,
        )
        density = (
            _density(readings.density.sg)
            if readings is not None and isinstance(readings.density, NormalizedDensity)
            else None
        )
        if density is None and individual_density_cause is None:
            if readings is None:
                individual_density_cause = ("missing_fact", "confirmed_og_basis")
            elif readings.density is None:
                individual_density_cause = ("missing_fact", "fermenter_density")
            else:
                individual_density_cause = ("unusable_pair", "fermenter_density")
        final_densities.append(density)
        final_masses_measured.append(_measurement_mass(portion.liters, density))
    final_density = final_densities[0] if len(final_densities) == 1 else None
    gravity_cause: Cause | None = (
        ("unusable_pair", "separate_portion_gravities")
        if len(final.portions) > 1
        else individual_density_cause
    )
    return (
        _point(
            final_density,
            _sum_known(final_masses_measured) if output is not None else None,
            potential,
            None,
        ),
        gravity_cause,
        individual_density_cause,
    )


type PitchBoundaries = dict[str | None, tuple[datetime, int]]


def _pre_pitch_material(
    brew: StartedBrew, ordered: list[JournalRow]
) -> tuple[list[JournalRow], PitchBoundaries, bool]:
    """Collect observable inputs without assigning unscoped facts across pitches."""
    pitches = [
        (datetime.fromisoformat(pitch_text), anchor)
        for anchor in fermentation_anchors(brew)
        if (pitch_text := anchor.get("yeast_occurred_at")) is not None
    ]
    # Unscoped additions between distinct pitches cannot be attributed safely.
    shared = [
        (moment, index, entry)
        for moment, index, entry in ordered
        if entry["type"]
        in {
            "ingredient_added",
            "gravity_ingredient_added",
            "mash_water_added",
            "sparge_water_added",
            "top_up_water_added",
        }
        or (
            entry["type"] == "operation_completed"
            and entry["action"] == "record_steeping"
        )
    ]
    material: list[JournalRow] = []
    uncertain = False
    boundaries = {
        anchor.get("portion_id"): (moment, pitch_index(brew, anchor, moment))
        for moment, anchor in pitches
    }
    first = min(boundaries.values(), default=None)
    last = max(boundaries.values(), default=None)
    for moment, index, entry in shared:
        portion_id = entry.get("portion_id")
        if portion_id is not None:
            boundary = boundaries.get(portion_id)
            if boundary is not None:
                uncertain |= moment == boundary[0] and (
                    boundary[1] == 0 or bool(entry.get("pitch_order_uncertain"))
                )
                if (moment, index) >= boundary:
                    continue
        elif first is not None and last is not None:
            uncertain |= any(
                moment == boundary[0]
                and (boundary[1] == 0 or bool(entry.get("pitch_order_uncertain")))
                for boundary in boundaries.values()
            )
            if (moment, index) >= first:
                uncertain |= (moment, index) < last
                continue
        material.append((moment, index, entry))

    return material, boundaries, uncertain


def _water_account_confirmed(
    brew: StartedBrew,
    ordered: list[JournalRow],
    material: list[JournalRow],
    boundaries: PitchBoundaries,
) -> bool:
    """Require a current declaration for each registered portion before its pitch."""
    registered = set(portion_labels(brew))
    confirmed = set()
    for moment, index, entry in ordered:
        if (
            entry["type"] != "operation_completed"
            or entry["action"] != "confirm_og_basis"
        ):
            continue
        portion = entry.get("portion_id")
        if portion not in registered:
            continue
        order = (moment, index)
        boundary = boundaries.get(portion)
        if boundary is not None and order >= boundary:
            continue
        if not any(
            (time, position) > order
            and fact.get("portion_id") in {None, portion}
            and fact["type"] != "gravity_ingredient_added"
            and affects_pitch_composition(fact)
            for time, position, fact in material
        ):
            confirmed.add(portion)
    return bool(registered) and registered == confirmed


def _add_manual_material(
    material: list[JournalRow],
    mix_end: tuple[datetime, int] | None,
    initial_masses: list[float | None],
    final_masses: list[float | None],
    extract_facts: list[tuple[tuple[datetime, int], float | None]],
) -> None:
    """Add recorded masses without assuming that any given fraction is extract."""
    for moment, index, entry in material:
        if entry["type"] != "gravity_ingredient_added":
            continue
        mass_kg = entry["amount"]["value"] / 1000
        final_masses.append(mass_kg)
        if mix_end is not None and (moment, index) < mix_end:
            initial_masses.append(mass_kg)
        extract_facts.append(((moment, index), None))


def _non_grain_balances(
    batch: Batch,
    brew: StartedBrew,
    observed_at: datetime,
    *,
    finished: set[str],
) -> tuple[VolumeBalance, ExtractBalance, list[ConclusionIssue]]:
    """Project preparation facts and compare them with the effective recipe."""
    final = final_volume(brew, observed_at)
    output = final.liters
    recipe = brew["recipe"]["beerjson"]
    plan = planned_liters(recipe.get("batch_size"))
    ordered = [row for row in journal_order(brew) if row[0] <= observed_at]
    mix_end = next(
        (
            (moment, index)
            for moment, index, entry in ordered
            if entry["type"] == "transition" and entry["stage"] == "mixing"
        ),
        None,
    )
    material, boundaries, uncertain = _pre_pitch_material(brew, ordered)

    water_plan = batch.get("water_plan", {})
    main_plan = _liters(
        TemperedVolume(value)
        if (value := water_plan.get("mash_water_volume"))
        else None
    )
    dilution_plan = _liters(
        TemperedVolume(value)
        if (value := water_plan.get("sparge_water_volume"))
        else None
    )
    initial_water = _sum_known(
        [
            _liters(TemperedVolume(entry["volume"]))
            for moment, index, entry in material
            if mix_end is not None
            and (moment, index) < mix_end
            and entry["type"]
            in {"mash_water_added", "sparge_water_added", "top_up_water_added"}
        ]
    )
    water = _sum_known(
        [
            _liters(TemperedVolume(entry["volume"]))
            for _, _, entry in material
            if entry["type"]
            in {"mash_water_added", "sparge_water_added", "top_up_water_added"}
        ]
    )
    main_used = fsum(
        TemperedVolume(entry["volume"]).liters_at(REFERENCE_TEMPERATURE_C)
        for _, _, entry in material
        if entry["type"] == "mash_water_added"
    )
    dilution_used = fsum(
        TemperedVolume(entry["volume"]).liters_at(REFERENCE_TEMPERATURE_C)
        for _, _, entry in material
        if entry["type"] == "sparge_water_added"
        or (entry["type"] == "top_up_water_added" and not entry.get("from_reserve"))
    )
    prepared_secondary = _sum_known(
        [
            _liters(TemperedVolume(entry["volume"]))
            for _, _, entry in material
            if entry["type"] == "sparge_water_added"
            or (entry["type"] == "top_up_water_added" and entry.get("from_reserve"))
        ]
    )
    planned_charges_accounted = (
        main_plan is not None
        and dilution_plan is not None
        and main_used + 1e-9 >= main_plan
        and dilution_used + 1e-9 >= dilution_plan
    )
    declared_complete = _water_account_confirmed(brew, ordered, material, boundaries)
    if mix_end is None or (
        not initial_water and main_plan != 0 and not declared_complete
    ):
        initial_water = None
    if (
        uncertain
        or mix_end is None
        or not (planned_charges_accounted or declared_complete)
    ):
        water = None

    recipe_additions = recipe["ingredients"]["fermentable_additions"]
    kinds = _hydromodule_types(recipe)
    initial_positions = _mixing_positions(recipe, brew["process"])
    planned_initial, planned_final = non_grain_planned_ratios(
        recipe, brew["process"], main_plan, dilution_plan
    )
    facts = {
        entry["recipe_addition_index"]: ((moment, index), entry)
        for moment, index, entry in material
        if entry["type"] == "ingredient_added"
        and entry["ingredient_kind"] == "fermentable"
    }
    initial_masses: list[float | None] = []
    final_masses: list[float | None] = []
    potentials: list[float | None] = []
    extract_facts: list[tuple[tuple[datetime, int], float | None]] = [
        ((moment, index), None)
        for moment, index, entry in material
        if entry["type"] == "operation_completed"
        and entry["action"] == "record_steeping"
    ]
    _add_manual_material(material, mix_end, initial_masses, final_masses, extract_facts)
    if extract_facts:
        potentials.append(None)
    intended = {
        row.addition.index: row.stage
        for row in build_action_time_plan(brew)
        if row.addition is not None and row.addition.kind == "fermentable"
    }
    missing_stages: set[str | None] = set()
    for index, ingredient in enumerate(recipe_additions):
        fact = facts.get(index)
        if ingredient["type"] == "grain" or (
            fact is None and extract_phase(ingredient.get("timing", {})) == "outside"
        ):
            continue
        amount = ingredient["amount"]
        actual = fact[1]["amount"] if fact is not None else None
        potentials.append(
            extract_potential_kg({**ingredient, "amount": actual})
            if actual is not None
            else (0.0 if amount["value"] == 0 else None)
        )
        if fact is not None:
            extract_facts.append((fact[0], potentials[-1]))
        elif amount["value"] > 0:
            missing_stages.add(intended.get(index))
        if ingredient["type"] not in kinds:
            continue
        actual_mass = (
            Mass(actual).magnitude_in("kg")
            if actual is not None and is_mass(actual)
            else None
        )
        final_masses.append(actual_mass)
        if index in initial_positions or (
            fact is not None and mix_end is not None and fact[0] < mix_end
        ):
            initial_masses.append(
                actual_mass
                if mix_end is not None and fact is not None and fact[0] < mix_end
                else None
            )

    final_point, gravity_cause, individual_density_cause = _non_grain_final_extract(
        brew, final, observed_at, _sum_known(potentials) if not uncertain else None
    )
    has_boil = any(stage["name"] == "boil" for stage in brew["process"]["stages"])
    portions = portion_labels(brew)
    if has_boil and len(portions) == 1:
        portion_id = next(iter(portions))
        start = boil_checkpoint(
            brew, "start", portion_id=portion_id, untagged_pre_boil=True
        )
        end = boil_checkpoint(brew, "end", portion_id=portion_id)
    else:
        start = end = BoilCheckpoint(None, None, False, None, None, None)
    start_l, end_l = _report_liters(start.volume), _report_liters(end.volume)
    start_density = (
        _density(start.density.sg) if has_boil and start.density is not None else None
    )
    end_density = (
        _density(end.density.sg) if has_boil and end.density is not None else None
    )
    start_potential = (
        _sum_known(
            [
                value
                for order, value in extract_facts
                if start.order is not None and order <= start.order
            ]
        )
        if start.order is not None
        and not uncertain
        and not missing_stages.intersection({None, "mixing", "pre_boil"})
        else None
    )
    end_potential = (
        _sum_known(
            [
                value
                for order, value in extract_facts
                if end.order is not None and order <= end.order
            ]
        )
        if end.order is not None
        and not uncertain
        and not missing_stages.intersection({None, "mixing", "pre_boil", "boil"})
        else None
    )
    start_point = _point(
        start_density,
        _measurement_mass(start_l, start_density) if start.paired else None,
        start_potential,
        None,
    )
    end_point = _point(
        end_density,
        _measurement_mass(end_l, end_density) if end.paired else None,
        end_potential,
        None,
    )
    boil_added = (
        _sum_known(
            [
                value
                for order, value in extract_facts
                if start.order is not None
                and end.order is not None
                and start.order < order <= end.order
            ]
        )
        if start.order is not None
        and end.order is not None
        and not uncertain
        and not missing_stages.intersection({None, "boil"})
        else None
    )
    boil_balance = _difference(
        end_point.mass_kg,
        start_point.mass_kg + boil_added
        if start_point.mass_kg is not None and boil_added is not None
        else None,
    )
    thermal_stage: Literal["boil", "heating"] | None = (
        "boil"
        if has_boil
        else (
            "heating"
            if any(stage["name"] == "heating" for stage in brew["process"]["stages"])
            else None
        )
    )
    evaporation, evaporation_rate, evaporation_pct, thermal_cause = (
        _non_grain_evaporation(brew, thermal_stage, start, end, observed_at)
    )
    transfer_facts = transfers(brew)
    transfer_l = transferred_volume_l(brew)
    initial_mass = _sum_known(initial_masses)
    volumes = VolumeBalance(
        final_output_l=output,
        final_output_issue=final.issue,
        planned_output_l=plan,
        output_delta_l=_difference(output, plan),
        mash_water_l=None,
        sparge_water_l=None,
        boil_top_up_l=None,
        initial_ratio_l_per_kg=_ratio(initial_water, initial_mass)
        if not uncertain
        else None,
        planned_initial_ratio_l_per_kg=planned_initial,
        final_ratio_l_per_kg=_ratio(water, _sum_known(final_masses)),
        planned_final_ratio_l_per_kg=planned_final,
        prepared_main_used_l=main_used,
        prepared_secondary_used_l=prepared_secondary or 0,
        has_unattributed_added_water=any(
            entry["type"] == "top_up_water_added"
            and not entry.get("from_reserve")
            and entry["volume"]["volume"]["value"] > 0
            for _, _, entry in material
        ),
        total_water_l=water,
        boil_start_l=start_l,
        planned_boil_start_l=None,
        boil_start_delta_l=None,
        boil_end_l=end_l,
        transferred_l=transfer_l,
        residual_l=current_residual_l(brew),
        planned_transfer_l=None,
        transfer_delta_l=None,
        water_yield_pct=_ratio(output, water, 100),
        mash_water_l_per_kg=None,
        water_l_per_transferred_l=None,
        pre_boil_volume_difference_l=None,
        post_boil_volume_difference_l=None,
        transferred_wort_pct=None,
        thermal_stage=thermal_stage,
        has_transfer=bool(transfer_facts),
        evaporation_balance_l=evaporation,
        evaporation_l_per_hour=evaporation_rate,
        evaporation_pct_per_hour=evaporation_pct,
    )
    extract = ExtractBalance(
        boil_start=start_point,
        boil_end=end_point,
        fermenters_estimate=final_point,
        grain_kg=None,
        estimated_pre_boil_water_loss_kg=None,
        estimated_pre_boil_water_loss_kg_per_kg=None,
        unrecovered_mash_extract_kg=None,
        pre_boil_extract_kg_per_kg=None,
        boil_added_extract_kg=boil_added,
        boil_extract_balance_kg=boil_balance,
        extract_left_out_of_fermenters_kg=None,
        target_density=target_density(recipe),
        final_density_delta=None,
        planned_brewhouse_efficiency_pct=None,
        brewhouse_efficiency_delta_pp=None,
    )
    issues = (
        _non_grain_issues(
            volumes,
            extract,
            gravity_cause,
            individual_density_cause,
            _potential_cause(missing_stages, uncertain),
        )
        if final.portions
        else []
    )
    if transfer_facts and transfer_l is None:
        reason: Reason = (
            "missing_fact"
            if any(transfer_pair(entry) is None for entry in transfer_facts)
            else "unusable_pair"
        )
        issues.append(
            ConclusionIssue(
                "physical_transfer", "fermenters", reason, "transfer_volume"
            )
        )
    if "mixing" in finished and volumes.initial_ratio_l_per_kg is None:
        cause: Cause = (
            ("unusable_pair", "added_water")
            if uncertain
            else ("missing_fact", "added_water")
            if initial_water is None
            else ("zero_denominator", "initial_ingredient_mass")
            if initial_mass == 0
            else ("missing_fact", "fermentable_additions")
            if missing_stages.intersection({None, "mixing"})
            else ("missing_characteristics", "initial_ingredient_mass")
        )
        issues.append(ConclusionIssue("initial_hydromodule", "mashing", *cause))
    thermal_finished = (
        "cooling" if thermal_stage == "heating" else thermal_stage
    ) in finished
    if thermal_finished and thermal_cause is not None:
        _evaporation_issues(issues, volumes, thermal_cause)
    if "boil" in finished:
        _boil_issues(
            issues,
            extract,
            start,
            end,
            _potential_cause(
                missing_stages.intersection({None, "mixing", "pre_boil"}), uncertain
            ),
            _potential_cause(
                missing_stages.intersection({None, "mixing", "pre_boil", "boil"}),
                uncertain,
            ),
            _potential_cause(missing_stages.intersection({None, "boil"}), uncertain),
            ambiguous=len(portions) > 1,
        )
    return volumes, extract, issues


def _potential_cause(missing: set[str | None], uncertain: bool) -> Cause:
    if uncertain:
        return "unusable_pair", "fermentable_additions"
    if missing:
        return "missing_fact", "fermentable_additions"
    return "missing_characteristics", "extract_potential"


def _evaporation_issues(
    issues: list[ConclusionIssue], volumes: VolumeBalance, cause: Cause
) -> None:
    if volumes.evaporation_balance_l is None:
        issues.append(ConclusionIssue("evaporation_balance", "wort", *cause))
    if (
        volumes.evaporation_l_per_hour is None
        or volumes.evaporation_pct_per_hour is None
    ):
        issues.append(ConclusionIssue("evaporation_rate", "wort", *cause))


def _boil_issues(
    issues: list[ConclusionIssue],
    extract: ExtractBalance,
    start: BoilCheckpoint,
    end: BoilCheckpoint,
    start_potential: Cause,
    end_potential: Cause,
    added_potential: Cause,
    *,
    ambiguous: bool,
) -> None:
    causes: list[Cause] = []
    checkpoints: tuple[
        tuple[Point, BoilCheckpoint, ExtractPoint, Cause, Subject], ...
    ] = (
        (
            "boil_start",
            start,
            extract.boil_start,
            start_potential,
            "boil_start_readings",
        ),
        ("boil_end", end, extract.boil_end, end_potential, "boil_end_readings"),
    )
    for point, checkpoint, result, potential, subject in checkpoints:
        measurement: Cause = (
            "unusable_pair"
            if ambiguous
            or (checkpoint.volume is not None and checkpoint.density_recorded)
            else "missing_fact",
            subject,
        )
        if result.mass_kg is None:
            issues.append(ConclusionIssue("extract_mass", point, *measurement))
            causes.append(measurement)
        if result.potential_kg is None:
            issues.append(
                ConclusionIssue(
                    "extract_potential",
                    point,
                    *(measurement if checkpoint.order is None else potential),
                )
            )
        if result.efficiency_pct is None:
            cause: Cause = (
                ("zero_denominator", "extract_potential")
                if result.potential_kg == 0
                else measurement
                if checkpoint.order is None or result.potential_kg is not None
                else potential
            )
            issues.append(ConclusionIssue("efficiency", point, *cause))
    if extract.boil_added_extract_kg is None:
        cause = (
            causes[0]
            if causes and (start.order is None or end.order is None)
            else added_potential
        )
        issues.append(ConclusionIssue("boil_added_extract", "boil_end", *cause))
        causes.append(cause)
    if extract.boil_extract_balance_kg is None and causes:
        issues.append(ConclusionIssue("boil_extract_balance", "boil_end", *causes[0]))


def _non_grain_issues(
    volumes: VolumeBalance,
    extract: ExtractBalance,
    gravity_cause: Cause | None,
    individual_density_cause: Cause | None,
    potential_cause: Cause,
) -> list[ConclusionIssue]:
    final = extract.fermenters_estimate
    issues = []
    if gravity_cause is not None:
        issues.append(ConclusionIssue("final_density", "fermenters", *gravity_cause))
    mass_cause: Cause | None = None
    if final.mass_kg is None:
        missing_mass_cause: Cause = (
            (
                "missing_fact"
                if volumes.final_output_issue == "missing"
                else "unusable_pair",
                "final_wort_volume",
            )
            if volumes.final_output_l is None
            else individual_density_cause or ("unusable_pair", "fermenter_density")
        )
        issues.append(
            ConclusionIssue("extract_mass", "fermenters", *missing_mass_cause)
        )
        mass_cause = missing_mass_cause
    if final.potential_kg is None:
        issues.append(
            ConclusionIssue("extract_potential", "fermenters", *potential_cause)
        )
    if final.efficiency_pct is None:
        efficiency_cause: Cause = (
            ("zero_denominator", "extract_potential")
            if final.potential_kg == 0
            else potential_cause
            if final.potential_kg is None
            else mass_cause or ("unusable_pair", "fermenter_density")
        )
        issues.append(ConclusionIssue("efficiency", "fermenters", *efficiency_cause))
    if volumes.water_yield_pct is None:
        if volumes.total_water_l == 0:
            issues.append(
                ConclusionIssue(
                    "water_yield", "fermenters", "zero_denominator", "added_water"
                )
            )
        elif volumes.total_water_l is None:
            issues.append(
                ConclusionIssue(
                    "water_yield", "fermenters", "missing_fact", "added_water"
                )
            )
        else:
            issues.append(
                ConclusionIssue(
                    "water_yield", "fermenters", "missing_fact", "final_wort_volume"
                )
            )
    return issues


def _mixed_series(brew: StartedBrew, observed_at: datetime) -> list[str]:
    scopes: dict[str, set[str | None]] = {
        "ph": set(),
        "density": set(),
        "cooling": set(),
    }
    for moment, _, entry in journal_order(brew):
        if moment > observed_at:
            break
        scope = entry.get("portion_id")
        if entry["type"] == "sample":
            if "ph" in entry:
                scopes["ph"].add(scope)
            if "hydrometer" in entry or "refractometer" in entry:
                scopes["density"].add(scope)
        elif entry["type"] == "measurement":
            metric = entry["metric"]
            if metric in {"ph", "density"}:
                scopes[metric].add(scope)
            if entry["stage"] == "cooling" and metric in {"volume", "temperature"}:
                scopes["cooling"].add(scope)
    return [series for series, ids in scopes.items() if len(ids) > 1]


def calculate_brew_report(
    batch: Batch,
    brew: StartedBrew,
    observed_at: datetime,
) -> BrewReport:
    """Derive the report independently of storage and integrations."""
    current, elapsed, stages = _stage_durations(brew, observed_at)
    ph, densities, additions, boiling = _observations(brew)
    cooling = cooling_history(brew, observed_at=observed_at)
    non_grain = is_non_grain(brew)
    wcf = (
        ()
        if non_grain or brew["recipe"]["beerjson"]["type"] == "mead"
        else wort_correction_factors(brew)
    )
    if non_grain:
        volumes, extract, issues = _non_grain_balances(
            batch,
            brew,
            observed_at,
            finished={stage.stage for stage in stages if stage.finished},
        )
    else:
        start, end = boil_checkpoint(brew, "start"), boil_checkpoint(brew, "end")
        potential = _recipe_extract(brew, start, end)
        sparge = batch.get("water_plan", {}).get("sparge_water_volume")
        volumes, paired_water = _volumes(
            batch,
            brew,
            start,
            potential.grain_kg,
            no_sparge_planned=sparge is not None and sparge["volume"]["value"] == 0,
        )
        extract = _extract_balance(brew, start, end, volumes, paired_water, potential)
        issues = report_issues(
            brew,
            current,
            (start, end),
            stages,
            volumes,
            extract,
            potential,
            cooling,
            cooling_rate(cooling),
            wcf,
        )
    mixed = _mixed_series(brew, observed_at) if non_grain else None
    average_cooling_rate = (
        None if mixed and "cooling" in mixed else cooling_rate(cooling)
    )
    has_cooling = any(stage["name"] == "cooling" for stage in brew["process"]["stages"])
    clarifications = batch.get("clarifications", {})
    return BrewReport(
        current,
        elapsed,
        stages,
        volumes,
        extract,
        clarifications.get("use_prechiller"),
        clarifications.get("chiller_type"),
        _cooling_target(brew["recipe"]["beerjson"])
        if has_cooling or not non_grain
        else None,
        average_cooling_rate,
        cooling,
        ph,
        densities,
        additions,
        boiling,
        wcf,
        issues,
        start_before_heating=not non_grain
        and pre_boil_checkpoint_stage(brew) != "boil",
        mixed_series=mixed,
    )
