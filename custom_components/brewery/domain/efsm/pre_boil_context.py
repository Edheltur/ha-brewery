"""Resolve predictive kettle inputs from a pinned brew and its control facts."""

# ruff: noqa: TID252

from dataclasses import dataclass
from enum import StrEnum
from math import fsum, isfinite
from typing import TYPE_CHECKING, Literal

from ..density import (
    DensityUnavailable,
    NormalizedDensity,
    density_profiles,
    extract_from_sg,
)
from ..quantities import Mass, is_mass
from ..tempered_volumes import REFERENCE_TEMPERATURE_C, TemperedVolume
from .addition_timing import (
    boil_times,
    build_action_time_plan,
    duration_seconds,
    process_boil_time,
)
from .brew_report import extract_phase
from .extract_yield import (
    extract_after_changes,
    extract_potential_kg,
    wort_extract_kg,
    wort_sg,
)
from .report_measurements import (
    journal_order,
    observed_density,
    pre_boil_checkpoint_stage,
)
from .transfer import transfer_pair

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping, Sequence

    from ...models.generated.brew import (
        BoilConditions,
        GravityIngredientAdded,
        IngredientAdded,
        IngredientAdded4,
        Measurement,
        Measurement1,
        Note,
        OperationCompleted,
        Sample,
        StartedBrew,
        Transfer,
        Transition,
        WaterAddition,
    )
    from ...models.generated.tempered_volume import TemperedVolumeType

type Entry = (
    Transition
    | Measurement
    | GravityIngredientAdded
    | IngredientAdded
    | BoilConditions
    | WaterAddition
    | Transfer
    | Sample
    | Note
    | OperationCompleted
)


type Chiller = Literal["immersion", "counterflow", "plate", "none"]


@dataclass(frozen=True, slots=True, kw_only=True)
class KettlePlan:
    """Pinned kettle baselines. All volumes, including contributions, are at 20 °C.

    Evaporation is the total planned loss between the two checkpoints. When
    omitted, the difference of the baselines is usable only without planned
    additions in that interval. Keep the original planned-water flag set when
    the baselines include a water addition, even after its full confirmation.
    Remaining water excludes confirmed doses.
    Optional contribution maps describe independent volume inputs for extract.
    """

    pre_boil_l: float | None = None
    post_boil_l: float | None = None
    post_boil_sg: float | None = None
    evaporation_l: float | None = None
    boiling_c: float | None = None
    chiller: Chiller | None = None
    pre_boil_volume_comparable: bool = True
    has_planned_water_addition: bool = False
    remaining_water: tuple[TemperedVolumeType, ...] = ()
    actual_extract_volume_l: Mapping[str, float] | None = None
    planned_extract_volume_l: Mapping[int, float] | None = None
    withdrawals_l: Mapping[str, float | None] | None = None


class ContextIssue(StrEnum):
    """Reasons to qualify or withhold a prediction."""

    NO_CONTROL = "no_control"
    INVALID_VOLUME = "invalid_volume"
    INVALID_DENSITY = "invalid_density"
    INVALID_PH = "invalid_ph"
    DIFFERENT_COMPOSITION = "different_composition"
    PLAN_PRE_BOIL_VOLUME = "plan_pre_boil_volume"
    MISSING_PLAN = "missing_plan"
    UNKNOWN_VOLUME_CHANGE = "unknown_volume_change"
    UNKNOWN_EXTRACT_CHANGE = "unknown_extract_change"
    OUTSIDE_BALANCE = "outside_balance"


type Issue = ContextIssue | DensityUnavailable
type Source = Literal["plan", "balance", "sample", "default"]


@dataclass(frozen=True, slots=True)
class Estimate:
    """An input or prediction with its origin and any limitation."""

    value: float | None
    source: Source | None
    issue: Issue | None = None


@dataclass(frozen=True, slots=True)
class PreBoilContext:
    """Inputs for a subsequent prediction, including the selected fact identities."""

    volume_id: str | None
    density_id: str | None
    ph_id: str | None
    pre_boil_volume_l: float | None
    pre_boil_sg: float | None
    volume_issue: ContextIssue | None
    density_issue: Issue | None
    post_boil_volume: Estimate
    post_boil_density: Estimate
    post_boil_ph: Estimate
    boil_minutes: float | None
    evaporation_l: float | None
    boiling_c: float | None
    chiller: Chiller | None
    smph_malt_sg: float | None = None
    smph_boil_additions: tuple[tuple[float, float], ...] = ()
    smph_cooling_addition_l: float = 0.0
    smph_terminal_volumes: tuple[float, ...] = ()
    smph_extract_unavailable: bool = False


def _liters(value: TemperedVolumeType) -> float | None:
    try:
        return TemperedVolume(value).liters_at(REFERENCE_TEMPERATURE_C)
    except ValueError:
        return None


def _positive(value: float | None) -> float | None:
    return value if value is not None and value > 0 and isfinite(value) else None


def _nonnegative(value: float | None) -> float | None:
    return value if value is not None and value >= 0 and isfinite(value) else None


def _sum(values: Sequence[float | None]) -> float | None:
    if any(value is None for value in values):
        return None
    try:
        result = fsum(value for value in values if value is not None)
    except OverflowError:
        return None
    return result if isfinite(result) else None


@dataclass(frozen=True, slots=True)
class _Controls:
    volume: tuple[int, Measurement1] | None
    density: tuple[int, str, NormalizedDensity | DensityUnavailable] | None
    ph: tuple[int, str, float] | None


@dataclass(frozen=True, slots=True)
class _Change:
    position: int
    volume_l: float | None
    extract_kg: float | None
    # Sparging can deliver extract as well as water. Its water dose is not
    # the volume of wort collected from the grain bed.
    runoff: bool = False
    matches_mash_plan: bool = False
    withdrawal: bool = False

    @property
    def changes_wort(self) -> bool:
        return (self.volume_l, self.extract_kg) != (0, 0)


def _confirmed_extract(
    position: int,
    entry: IngredientAdded4,
    brew: StartedBrew,
    plan: KettlePlan,
) -> _Change | None:
    ingredients = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    index = entry["recipe_addition_index"]
    if not 0 <= index < len(ingredients) or ingredients[index]["type"] == "grain":
        return _Change(position, None, None)
    ingredient = ingredients[index]
    amount = entry["amount"]
    planned = ingredient["amount"]
    matches_mash_plan = (
        entry["stage"] == "mashing"
        and extract_phase(ingredient.get("timing", {})) == "mashing"
        and is_mass(planned)
        and is_mass(amount)
        and Mass(planned).magnitude_in("kg") == Mass(amount).magnitude_in("kg")
    )
    if amount["value"] == 0:
        return (
            _Change(position, 0.0, 0.0)
            if entry["stage"] == "mashing" and planned["value"] != 0
            else None
        )
    volume_l = _nonnegative((plan.actual_extract_volume_l or {}).get(entry["id"]))
    mass = extract_potential_kg({**ingredient, "amount": amount})
    change = _Change(position, volume_l, mass, matches_mash_plan=matches_mash_plan)
    return change if change.changes_wort else None


def _kettle_entries(brew: StartedBrew) -> Iterable[Entry]:
    for _, _, entry in journal_order(brew):
        if entry["stage"] == "boil" and entry["type"] == "transition":
            break
        if entry["type"] != "fermenter_preparation":
            yield entry


def _controls(brew: StartedBrew, ordered: Sequence[Entry]) -> _Controls:
    checkpoint_stage = pre_boil_checkpoint_stage(brew)
    pre_boil_stage = any(
        stage["name"] == "pre_boil" for stage in brew["process"]["stages"]
    )
    profiles = density_profiles(brew["instruments"])
    volume = density = ph = None
    for position, entry in enumerate(ordered):
        stage = entry["stage"]
        checkpoint = entry.get("checkpoint")
        control = stage == checkpoint_stage and checkpoint == "start"
        if control:
            if entry["type"] == "measurement" and entry["metric"] == "volume":
                volume = (position, entry)
            if (reading := observed_density(entry, profiles)) is not None:
                density = (position, entry["id"], reading)
        if control or (pre_boil_stage and stage == "pre_boil" and checkpoint != "end"):
            if entry["type"] == "sample" and "ph" in entry:
                ph = (position, entry["id"], entry["ph"]["value"]["value"])
            if entry["type"] == "measurement" and entry["metric"] == "ph":
                ph = (position, entry["id"], entry["value"]["value"])
    return _Controls(volume, density, ph)


def _actual_changes(
    brew: StartedBrew, plan: KettlePlan, entries: Sequence[Entry]
) -> tuple[list[_Change], set[int]]:
    actual: list[_Change] = []
    confirmed: set[int] = set()
    for position, entry in enumerate(entries):
        stage = entry["stage"]
        if (
            entry["type"] == "ingredient_added"
            and entry["ingredient_kind"] == "fermentable"
        ):
            confirmed.add(entry["recipe_addition_index"])
            if stage in {"mashing", "lautering", "pre_boil", "boil"}:
                change = _confirmed_extract(position, entry, brew, plan)
                if change is not None:
                    actual.append(change)
            elif stage not in {"cooling", "transfer"} and entry["amount"]["value"] != 0:
                actual.append(_Change(position, None, None))
        if entry["type"] == "gravity_ingredient_added" and stage == "boil":
            actual.append(_Change(position, None, None))
        if entry["type"] == "top_up_water_added" and stage in {
            "lautering",
            "pre_boil",
            "boil",
        }:
            water = _liters(entry["volume"])
            if water != 0:
                actual.append(_Change(position, water, 0.0))
        if entry["type"] == "sparge_water_added" and stage == "lautering":
            if _liters(entry["volume"]) != 0:
                actual.append(_Change(position, None, None, runoff=True))
        if entry["type"] == "transfer" and stage in {"lautering", "pre_boil", "boil"}:
            withdrawals = plan.withdrawals_l or {}
            if entry["id"] in withdrawals and stage == "pre_boil":
                loss = withdrawals[entry["id"]]
                if loss != 0:
                    actual.append(
                        _Change(
                            position,
                            -loss if loss is not None else None,
                            0.0,
                            withdrawal=True,
                        )
                    )
            else:
                pair = transfer_pair(entry)
                if pair is None or _liters(pair) != 0:
                    actual.append(_Change(position, None, None))
    return actual, confirmed


def _planned_changes(
    brew: StartedBrew, plan: KettlePlan, confirmed: set[int], position: int
) -> list[_Change]:
    ingredients = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    pending = [_Change(position, _liters(water), 0.0) for water in plan.remaining_water]
    boil_time = process_boil_time(brew["process"], brew["recipe"]["beerjson"])
    placed = {
        row.addition.index
        for row in build_action_time_plan(brew)
        if row.addition is not None
        and row.addition.kind == "fermentable"
        and row.stage == "boil"
        and None not in boil_times(row, boil_time)
    }
    for index, ingredient in enumerate(ingredients):
        if (
            index in confirmed
            or ingredient["type"] == "grain"
            or ingredient["amount"]["value"] == 0
        ):
            continue
        phase = extract_phase(ingredient.get("timing", {}))
        if phase in {"outside", "cooling"}:
            continue
        if phase != "boil" or index not in placed:
            pending.append(_Change(position, None, None))
            continue
        liters = _nonnegative((plan.planned_extract_volume_l or {}).get(index))
        pending.append(_Change(position, liters, extract_potential_kg(ingredient)))
    return pending


def _plan_value(value: float | None, issue: Issue) -> Estimate:
    return Estimate(value, "plan" if value is not None else None, issue)


def _evaporation(
    brew: StartedBrew, plan: KettlePlan, pending: Sequence[_Change]
) -> float | None:
    planned = _positive(plan.post_boil_l)
    if plan.evaporation_l is not None:
        return _nonnegative(plan.evaporation_l)
    if plan.has_planned_water_addition or any(
        change.volume_l != 0 for change in pending
    ):
        return None
    # The baseline describes the authored recipe, even after a dose is confirmed.
    ingredients = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    planned_volumes = plan.planned_extract_volume_l or {}
    if any(
        ingredient["type"] != "grain"
        and ingredient["amount"]["value"] != 0
        and extract_phase(ingredient.get("timing", {}))
        not in {"mashing", "cooling", "outside"}
        and planned_volumes.get(index) != 0
        for index, ingredient in enumerate(ingredients)
    ):
        return None
    pre = _positive(plan.pre_boil_l)
    return (
        _nonnegative(pre - planned) if pre is not None and planned is not None else None
    )


def _end_volume(
    plan: KettlePlan,
    base_l: float | None,
    actual: Sequence[_Change],
    pending: Sequence[_Change],
    issue: Issue,
    loss: float | None,
) -> Estimate:
    planned = _positive(plan.post_boil_l)
    if base_l is None:
        return _plan_value(planned, issue)
    changes = _sum([change.volume_l for change in (*actual, *pending)])
    if changes is None:
        return _plan_value(planned, ContextIssue.UNKNOWN_VOLUME_CHANGE)
    if loss is None:
        return _plan_value(planned, ContextIssue.MISSING_PLAN)
    result = _positive(base_l - loss + changes)
    if result is None:
        return Estimate(None, None, ContextIssue.OUTSIDE_BALANCE)
    return Estimate(
        result, "balance", issue if issue == ContextIssue.PLAN_PRE_BOIL_VOLUME else None
    )


def _plan_comparable(
    plan: KettlePlan, controls: _Controls, actual: Sequence[_Change]
) -> bool:
    if not plan.pre_boil_volume_comparable or controls.density is None:
        return False
    position = controls.density[0]
    first_control = min(position, controls.volume[0]) if controls.volume else position
    return not any(
        change.position <= position
        and (
            change.position > first_control
            or not (change.runoff or change.matches_mash_plan)
        )
        for change in actual
    )


def _end_density(
    plan: KettlePlan,
    controls: _Controls,
    volume_l: float | None,
    end_volume: Estimate,
    actual: Sequence[_Change],
    pending: Sequence[_Change],
) -> Estimate:
    sg_plan = plan.post_boil_sg
    if sg_plan is not None and not 1 <= sg_plan <= 1.5:
        sg_plan = None
    if controls.density is None:
        return _plan_value(sg_plan, ContextIssue.NO_CONTROL)
    position, _, density = controls.density
    if isinstance(density, DensityUnavailable):
        return _plan_value(sg_plan, density)
    if not 1 <= density.sg <= 1.5:
        return _plan_value(sg_plan, ContextIssue.INVALID_DENSITY)

    issue = None
    if volume_l is not None and controls.volume is not None:
        low, high = sorted((position, controls.volume[0]))
        if any(
            low < change.position <= high
            and change.changes_wort
            and not change.withdrawal
            for change in actual
        ):
            return Estimate(None, None, ContextIssue.DIFFERENT_COMPOSITION)
        position = controls.volume[0]
    else:
        if not _plan_comparable(plan, controls, actual):
            return Estimate(None, None, ContextIssue.DIFFERENT_COMPOSITION)
        volume_l = _positive(plan.pre_boil_l)
        issue = ContextIssue.PLAN_PRE_BOIL_VOLUME
    if volume_l is None:
        return Estimate(None, None, ContextIssue.MISSING_PLAN)
    if end_volume.value is None:
        return Estimate(None, None, end_volume.issue or ContextIssue.MISSING_PLAN)

    base: float | None = wort_extract_kg(
        volume_l, density.sg, extract_from_sg(density.sg) if density.sg != 1 else 0.0
    )
    after = [change for change in actual if change.position > position]
    if base is not None and any(change.withdrawal for change in after):
        # The control volume anchors the concentration before any later withdrawal.
        base = extract_after_changes(
            volume_l,
            base,
            [
                (change.volume_l, change.extract_kg, change.withdrawal)
                for change in after
            ],
        )
        after = []
    mass = _sum([base, *(change.extract_kg for change in (*after, *pending))])
    if mass is None:
        return Estimate(None, None, ContextIssue.UNKNOWN_EXTRACT_CHANGE)
    value = wort_sg(end_volume.value, mass)
    if value is None:
        return Estimate(None, None, ContextIssue.OUTSIDE_BALANCE)
    return Estimate(value, "balance", issue or end_volume.issue)


def _end_ph(
    ph: tuple[int, str, float] | None, minutes: float | None, actual: Sequence[_Change]
) -> Estimate:
    if ph is None:
        return Estimate(5.25, "default", ContextIssue.NO_CONTROL)
    position, _, value_at_sample = ph
    if any(change.runoff and change.position > position for change in actual):
        return Estimate(5.25, "default", ContextIssue.DIFFERENT_COMPOSITION)
    if not 0 <= value_at_sample <= 14:
        return Estimate(5.25, "default", ContextIssue.INVALID_PH)
    if minutes is None:
        return Estimate(None, None, ContextIssue.MISSING_PLAN)
    value = value_at_sample - 0.10 * minutes / 60
    if not 0 <= value <= 14:
        return Estimate(None, None, ContextIssue.OUTSIDE_BALANCE)
    return Estimate(value, "sample")


def build_pre_boil_context(brew: StartedBrew, plan: KettlePlan) -> PreBoilContext:
    """Predict end-of-boil inputs without changing facts or executing a hop search."""
    entries = tuple(_kettle_entries(brew))
    controls = _controls(brew, entries)
    actual, confirmed = _actual_changes(brew, plan, entries)
    pending = _planned_changes(brew, plan, confirmed, len(entries))
    volume_l = (
        _positive(_liters(controls.volume[1]["value"])) if controls.volume else None
    )
    density = controls.density[2] if controls.density else None
    sg = (
        density.sg
        if isinstance(density, NormalizedDensity) and 1 <= density.sg <= 1.5
        else None
    )
    density_issue = (
        density
        if isinstance(density, DensityUnavailable)
        else ContextIssue.NO_CONTROL
        if density is None
        else ContextIssue.INVALID_DENSITY
        if sg is None
        else None
    )
    after_volume = [
        change
        for change in actual
        if controls.volume is None or change.position > controls.volume[0]
    ]
    volume_issue = (
        ContextIssue.NO_CONTROL
        if controls.volume is None
        else ContextIssue.INVALID_VOLUME
    )
    volume_input_issue = volume_issue if volume_l is None else None
    base_l = volume_l
    if (
        base_l is None
        and sg is not None
        and controls.density is not None
        and _plan_comparable(plan, controls, actual)
    ):
        after_volume = [
            change for change in actual if change.position > controls.density[0]
        ]
        base_l = _positive(plan.pre_boil_l)
        volume_issue = ContextIssue.PLAN_PRE_BOIL_VOLUME
    evaporation = _evaporation(brew, plan, pending)
    end_volume = _end_volume(
        plan, base_l, after_volume, pending, volume_issue, evaporation
    )
    end_density = _end_density(plan, controls, volume_l, end_volume, actual, pending)
    boil = brew["recipe"]["beerjson"].get("boil")
    minutes = _nonnegative(duration_seconds(boil["boil_time"]) / 60) if boil else None
    return PreBoilContext(
        volume_id=controls.volume[1]["id"] if controls.volume else None,
        density_id=controls.density[1] if controls.density else None,
        ph_id=controls.ph[1] if controls.ph else None,
        pre_boil_volume_l=volume_l,
        pre_boil_sg=sg,
        volume_issue=volume_input_issue,
        density_issue=density_issue,
        post_boil_volume=end_volume,
        post_boil_density=end_density,
        post_boil_ph=_end_ph(controls.ph, minutes, actual),
        boil_minutes=minutes,
        evaporation_l=evaporation,
        boiling_c=plan.boiling_c
        if plan.boiling_c is not None and isfinite(plan.boiling_c)
        else None,
        chiller=plan.chiller,
    )
