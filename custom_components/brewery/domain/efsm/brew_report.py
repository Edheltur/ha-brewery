"""Calculate the actual brew report from a pinned recipe and journal."""

# ruff: noqa: TID252

from dataclasses import dataclass
from datetime import datetime
from math import fsum, isfinite
from typing import TYPE_CHECKING

from ..density import extract_from_sg, gravity_sg, index_profiles
from ..density_pairs import ProfileWcf, wort_correction_factors
from ..quantities import Mass, Volume, is_mass, temperature_c
from ..tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    WATER_DENSITY_AT_20_C,
    TemperedVolume,
)
from .addition_timing import duration_seconds
from .extract_yield import extract_potential_kg
from .journal import current_end_volume_l
from .journal_corrections import stage_intervals
from .report_measurements import (
    actual_mash_water,
    boil_checkpoint,
    journal_order,
    normalize_observation,
)
from .transfer import current_residual_l, transferred_volume_l

if TYPE_CHECKING:
    from ...models.generated.batch import Batch
    from ...models.generated.brew import BoilConditions, IngredientAdded, StartedBrew
    from ...models.generated.vendor.beerjson.recipe import RecipeType
    from .report_measurements import BoilCheckpoint


@dataclass(frozen=True, slots=True)
class VolumeBalance:
    """Measured volumes in liters at 20 °C and their derived ratios."""

    mash_water_l: float | None
    sparge_water_l: float | None
    boil_top_up_l: float | None
    total_water_l: float | None
    boil_start_l: float | None
    boil_end_l: float | None
    transferred_l: float | None
    residual_l: float | None
    planned_transfer_l: float | None
    transfer_delta_l: float | None
    water_yield_pct: float | None
    mash_water_l_per_kg: float | None
    water_l_per_transferred_l: float | None
    pre_boil_volume_difference_l: float | None
    post_boil_volume_difference_l: float | None
    transferred_wort_pct: float | None
    evaporation_balance_l: float | None
    evaporation_l_per_hour: float | None
    evaporation_pct_per_hour: float | None


@dataclass(frozen=True, slots=True)
class Density:
    """Comparable SG 20/20 and degrees Plato."""

    sg: float
    plato: float


@dataclass(frozen=True, slots=True)
class ExtractPoint:
    """Extract derived from a compatible pair or homogeneous-wort estimate."""

    density: Density | None
    mass_kg: float | None
    potential_kg: float | None
    efficiency_pct: float | None


@dataclass(frozen=True, slots=True)
class ExtractBalance:
    """Water losses and extract quantities derived from measured wort."""

    boil_start: ExtractPoint
    boil_end: ExtractPoint
    fermenters_estimate: ExtractPoint
    grain_kg: float | None
    estimated_pre_boil_water_loss_kg: float | None
    estimated_pre_boil_water_loss_kg_per_kg: float | None
    unrecovered_mash_extract_kg: float | None
    pre_boil_extract_kg_per_kg: float | None
    boil_added_extract_kg: float | None
    boil_extract_balance_kg: float | None
    extract_left_out_of_fermenters_kg: float | None
    target_density: Density | None
    final_density_delta: Density | None


@dataclass(frozen=True, slots=True)
class StageDuration:
    """Actual elapsed time and the pinned plan, when available."""

    stage: str
    entered_at: str
    elapsed_seconds: float
    finished: bool
    planned_seconds: int | None
    delta_seconds: float | None


@dataclass(frozen=True, slots=True)
class TemperaturePoint:
    """A cooling temperature at the recorded observation time."""

    occurred_at: str
    temperature_c: float


@dataclass(frozen=True, slots=True)
class PhPoint:
    """An actual pH observation."""

    occurred_at: str
    stage: str
    ph: float


@dataclass(frozen=True, slots=True)
class DensityPoint:
    """An observation with an independently normalized result."""

    occurred_at: str
    stage: str
    density: Density | None


@dataclass(frozen=True, slots=True)
class BrewReport:
    """Actual balances, observations and time series for one brew revision."""

    stage: str
    elapsed_seconds: float
    stages: list[StageDuration]
    volumes: VolumeBalance
    extract: ExtractBalance
    use_prechiller: bool | None
    cooling_c_per_minute: float | None
    cooling: list[TemperaturePoint]
    ph: list[PhPoint]
    density: list[DensityPoint]
    additions: list[IngredientAdded]
    boil_conditions: list[BoilConditions]
    wcf: tuple[ProfileWcf, ...]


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


def _target_density(recipe: RecipeType) -> Density | None:
    target = recipe.get("original_gravity")
    if target is None:
        return None
    return _density(gravity_sg(target["value"], target["unit"]))


def _measurement_mass(volume: float | None, density: Density | None) -> float | None:
    if volume == 0:
        return 0.0
    if volume is None or density is None:
        return None
    return volume * density.sg * WATER_DENSITY_AT_20_C * density.plato / 100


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
        stage["name"]: duration_seconds(recipe["boil"]["boil_time"])
        for stage in brew["process"]["stages"]
        if stage.get("planned_duration") == "recipe_boil_time"
        and "boil" in recipe
        and recipe["boil"]["boil_time"]["value"] >= 0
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
    list[TemperaturePoint],
    list[PhPoint],
    list[DensityPoint],
    list[IngredientAdded],
    list[BoilConditions],
]:
    cooling, ph, densities, additions, boiling = [], [], [], [], []
    profiles = index_profiles(brew["instruments"])
    for _, _, entry in journal_order(brew):
        time = entry["occurred_at"]
        if entry["type"] == "ingredient_added":
            additions.append(entry)
        elif entry["type"] == "boil_conditions":
            boiling.append(entry)
        elif entry["type"] == "measurement":
            if entry["metric"] == "ph":
                ph.append(PhPoint(time, entry["stage"], entry["value"]["value"]))
            elif entry["metric"] == "temperature" and entry["stage"] == "cooling":
                cooling.append(TemperaturePoint(time, temperature_c(entry["value"])))
            elif entry["metric"] == "density":
                normalized = normalize_observation(entry, profiles)
                densities.append(
                    DensityPoint(
                        time,
                        entry["stage"],
                        _density(normalized.sg) if normalized is not None else None,
                    )
                )
    return cooling, ph, densities, additions, boiling


def _cooling_rate(points: list[TemperaturePoint]) -> float | None:
    if len(points) < 2:
        return None
    first, last = points[0], points[-1]
    elapsed = datetime.fromisoformat(last.occurred_at.upper()) - datetime.fromisoformat(
        first.occurred_at.upper()
    )
    return _ratio(first.temperature_c - last.temperature_c, elapsed.total_seconds(), 60)


def _volumes(
    brew: StartedBrew,
    start: BoilCheckpoint,
    grain_kg: float | None,
    boil_seconds: float | None,
    *,
    no_sparge_planned: bool,
) -> tuple[VolumeBalance, float | None]:
    mash = _liters(actual_mash_water(brew))
    sparge_values, top_up_values, top_up_before_start = [], [], []
    for time, index, entry in journal_order(brew):
        if entry["type"] not in {"sparge_water_added", "top_up_water_added"}:
            continue
        liters = TemperedVolume(entry["volume"]).liters_at(REFERENCE_TEMPERATURE_C)
        if entry["type"] == "sparge_water_added":
            sparge_values.append(liters)
        elif entry["stage"] == "boil":
            top_up_values.append(liters)
            if start.order is not None and (time, index) < start.order:
                top_up_before_start.append(liters)
    sparge = _water_sum(sparge_values)
    top_up = _water_sum(top_up_values)
    # A recorded total can use a zero sparge plan when no sparge was applicable.
    pre_boil_water = (
        mash + fsum(sparge_values) + fsum(top_up_before_start)
        if mash is not None and (sparge is not None or no_sparge_planned)
        else None
    )
    water = (
        mash + fsum(sparge_values) + fsum(top_up_values)
        if pre_boil_water is not None and mash is not None
        else None
    )
    start_l = _liters(start.volume)
    end_l = current_end_volume_l(brew, "boil", invalidated_by="top_up_water_added")
    transferred = (
        transferred_volume_l(brew)
        if any(entry["type"] == "transfer" for entry in brew["journal"])
        else None
    )
    residual = current_residual_l(brew)
    planned = Volume(brew["recipe"]["beerjson"]["batch_size"]).magnitude_in("l")
    planned_transfer = planned if planned >= 0 else None
    evaporation = (
        start_l + fsum(top_up_values[len(top_up_before_start) :]) - end_l
        if start_l is not None and end_l is not None
        else None
    )
    evaporation_rate = _ratio(evaporation, boil_seconds, 3600)
    return VolumeBalance(
        mash_water_l=mash,
        sparge_water_l=sparge,
        boil_top_up_l=top_up,
        total_water_l=water,
        boil_start_l=start_l,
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
    ), pre_boil_water


@dataclass(frozen=True, slots=True)
class _RecipeExtract:
    grain_kg: float | None
    mash_potential_kg: float | None
    kettle_potential_kg: float | None
    transferred_potential_kg: float | None
    boil_added_kg: float | None
    changed_after_boil: bool


def _sum_known(values: list[float | None]) -> float | None:
    if None in values:
        return None
    return fsum(value for value in values if value is not None)


def _recipe_extract(
    brew: StartedBrew, start: BoilCheckpoint, end: BoilCheckpoint
) -> _RecipeExtract:
    additions = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    confirmed = {
        entry["recipe_addition_index"]: (time, index, entry["stage"])
        for time, index, entry in journal_order(brew)
        if entry["type"] == "ingredient_added" and entry["ingredient_kind"] == "malt"
    }
    mash: list[float | None] = []
    kettle: list[float | None] = []
    fermenters: list[float | None] = []
    boil_added: list[float | None] = []
    grain: list[float | None] = []
    changed_after_boil = False
    for index, addition in enumerate(additions):
        amount = addition["amount"]
        fact = confirmed.get(index)
        timing = addition.get("timing", {})
        use = timing.get("use")
        if fact is None:
            if amount["value"] == 0 or use in {"add_to_fermentation", "add_to_package"}:
                continue
            early = use == "add_to_mash" or (
                use is None and addition["type"] == "grain"
            )
            if early:
                mash.append(None)
                if addition["type"] == "grain":
                    grain.append(None)
            else:
                boil_added.append(None)
                if use is None or (
                    timing.get("time", {}).get("value") == 0
                    and timing.get("duration", {}).get("value", 0) > 0
                ):
                    changed_after_boil = True
            kettle.append(None)
            fermenters.append(None)
            continue

        time, journal_index, stage = fact
        order = (time, journal_index)
        potential = extract_potential_kg(addition)
        fermenters.append(potential)
        if stage == "mashing":
            mash.append(potential)
            kettle.append(potential)
            if addition["type"] == "grain":
                grain.append(
                    Mass(amount).magnitude_in("kg") if is_mass(amount) else None
                )
        elif stage == "boil" and end.order is not None and order <= end.order:
            kettle.append(potential)
            if start.order is not None and start.order < order:
                boil_added.append(potential)
            elif potential != 0:
                mash.append(None)
        elif stage in {"cooling", "transfer"} and potential != 0:
            changed_after_boil = True

    return _RecipeExtract(
        _sum_known(grain) if grain else None,
        _sum_known(mash) if mash else None,
        _sum_known(kettle) if kettle else None,
        _sum_known(fermenters) if fermenters else None,
        _sum_known(boil_added)
        if start.order is not None and end.order is not None
        else None,
        changed_after_boil,
    )


def _point(
    density: Density | None, mass: float | None, potential: float | None
) -> ExtractPoint:
    return ExtractPoint(density, mass, potential, _ratio(mass, potential, 100))


def _extract_balance(
    brew: StartedBrew,
    start: BoilCheckpoint,
    end: BoilCheckpoint,
    volumes: VolumeBalance,
    pre_boil_water: float | None,
    recipe_extract: _RecipeExtract,
) -> ExtractBalance:
    early_density = _density(start.density.sg) if start.density is not None else None
    kettle_density = _density(end.density.sg) if end.density is not None else None
    final_density = None if recipe_extract.changed_after_boil else kettle_density

    early_mass = _measurement_mass(
        volumes.boil_start_l, early_density if start.paired else None
    )
    kettle_mass = _measurement_mass(
        _liters(end.volume), kettle_density if end.paired else None
    )
    transfer_mass = _measurement_mass(volumes.transferred_l, final_density)
    wort_water_kg = None
    if volumes.boil_start_l == 0:
        wort_water_kg = 0.0
    elif (
        early_mass is not None
        and early_density is not None
        and volumes.boil_start_l is not None
    ):
        wort_water_kg = (
            volumes.boil_start_l * early_density.sg * WATER_DENSITY_AT_20_C - early_mass
        )
    water_loss_kg = _difference(
        pre_boil_water * WATER_DENSITY_AT_20_C if pre_boil_water is not None else None,
        wort_water_kg,
    )
    boil_change = _difference(kettle_mass, early_mass)
    target = _target_density(brew["recipe"]["beerjson"])
    return ExtractBalance(
        boil_start=_point(early_density, early_mass, recipe_extract.mash_potential_kg),
        boil_end=_point(
            kettle_density, kettle_mass, recipe_extract.kettle_potential_kg
        ),
        fermenters_estimate=_point(
            final_density, transfer_mass, recipe_extract.transferred_potential_kg
        ),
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
        extract_left_out_of_fermenters_kg=_difference(kettle_mass, transfer_mass),
        target_density=target,
        final_density_delta=Density(
            final_density.sg - target.sg, final_density.plato - target.plato
        )
        if final_density is not None and target is not None
        else None,
    )


def calculate_brew_report(
    batch: Batch, brew: StartedBrew, observed_at: datetime
) -> BrewReport:
    """Derive the report independently of storage and integrations."""
    current, elapsed, stages = _stage_durations(brew, observed_at)
    start, end = boil_checkpoint(brew, "start"), boil_checkpoint(brew, "end")
    potential = _recipe_extract(brew, start, end)
    sparge = batch.get("water_plan", {}).get("sparge_water_volume")
    volumes, pre_boil_water = _volumes(
        brew,
        start,
        potential.grain_kg,
        next(
            (
                stage.elapsed_seconds
                for stage in stages
                if stage.stage == "boil" and stage.finished
            ),
            None,
        ),
        no_sparge_planned=sparge is not None and sparge["volume"]["value"] == 0,
    )
    cooling, ph, densities, additions, boiling = _observations(brew)
    return BrewReport(
        current,
        elapsed,
        stages,
        volumes,
        _extract_balance(brew, start, end, volumes, pre_boil_water, potential),
        batch.get("clarifications", {}).get("use_prechiller"),
        _cooling_rate(cooling),
        cooling,
        ph,
        densities,
        additions,
        boiling,
        wort_correction_factors(brew),
    )
