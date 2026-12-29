"""Prepare the SMPH inputs documented by a single brew journal."""

# ruff: noqa: TID252

from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from enum import StrEnum
from math import fsum, isfinite
from typing import TYPE_CHECKING

from ..domain.calculations.hot_wort_profile import (
    CoolingMethod,
    TemperatureSample,
    apply_volume_changes,
    build_hot_profile,
)
from ..domain.calculations.smph_forecast import HopForm, HopPortion, HopUse
from ..domain.density import NormalizedDensity, density_profiles
from ..domain.efsm.addition_timing import (
    is_cooling_addition,
)
from ..domain.efsm.brew_report import extract_phase
from ..domain.efsm.pre_boil_context import (
    KettlePlan,
    _confirmed_extract,
    _controls,
    _end_ph,
    _liters,
    _nonnegative,
    _positive,
    _sum,
)
from ..domain.efsm.report_measurements import (
    journal_order,
    observed_density,
    transfer_observation,
)
from ..domain.efsm.smph_sugar import (
    SugarDose,
    dry_sugar,
    malt_gravity,
    retained_pre_boil_sugar,
)
from ..domain.efsm.transfer import transfer_pair
from ..domain.quantities import Mass, is_mass, temperature_c
from ..domain.tempered_volumes import MAX_TEMPERATURE_C

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from datetime import datetime

    from ..domain.calculations.hot_wort_profile import HotProfile
    from ..domain.efsm.pre_boil_context import Entry
    from ..models.generated.brew import IngredientAdded1, StartedBrew
    from ..models.generated.hop_plan import HopPlan, HopPlanPackage


class Source(StrEnum):
    """Origin of a calculation input."""

    KETTLE = "kettle"
    TRANSFERS_AND_RESIDUAL = "transfers_and_residual"
    TRANSFERS_ONLY = "transfers_only"
    TRANSFER_GRAVITY = "transfer_gravity"
    BALANCE = "balance"
    PLAN = "plan"
    PRE_BOIL_PH = "pre_boil_ph"
    DEFAULT_PH = "default_ph"


class Issue(StrEnum):
    """A missing or unsupported part of the factual basis."""

    BOIL_BOUNDARY = "boil_boundary"
    POST_BOIL_VOLUME = "post_boil_volume"
    MISSING_RESIDUAL = "missing_residual"
    INCOMPLETE_TRANSFER = "incomplete_transfer"
    CHANGED_WORT = "changed_wort"
    GRAVITY = "gravity"
    EVAPORATION = "evaporation"
    PLANNED_EVAPORATION = "planned_evaporation"
    PROFILE = "profile"
    UNSUPPORTED_VOLUME_HISTORY = "unsupported_volume_history"
    HOP_FACT = "hop_fact"
    HOP_USE = "hop_use"
    HOP_TIME = "hop_time"
    HOP_MASS = "hop_mass"
    HOP_PACKAGE = "hop_package"
    HOP_COMPOSITION = "hop_composition"


@dataclass(frozen=True, slots=True)
class ActualInput:
    """Value, origin, and the journal facts used to obtain it."""

    value: float | None = None
    source: Source | None = None
    fact_ids: tuple[str, ...] = ()
    issue: Issue | None = None


@dataclass(frozen=True, slots=True)
class ActualHop:
    """One position and its factual timing, with pinned aging provenance."""

    index: int
    portion: HopPortion | None
    fact_id: str | None
    evaluated_on: str | None = None
    grams: float | None = None
    minute: float | None = None
    assumed_form: bool = False
    issue: Issue | None = None


@dataclass(frozen=True, slots=True)
class ActualSmphContext:
    """Common inputs and optional portions for a subsequent SMPH calculation."""

    post_boil_volume: ActualInput
    gravity: ActualInput
    ph: ActualInput
    evaporation: ActualInput
    boil_start: datetime | None
    cooling_start: datetime | None
    cooling_samples: tuple[TemperatureSample, ...]
    profile: HotProfile | None
    profile_issue: Issue | None
    volume_changes_l: tuple[float, ...]
    hops: tuple[ActualHop, ...]
    malt_sg: float | None = None

    @property
    def modeled_portions(self) -> tuple[HopPortion, ...]:
        """Positive, supported contributions. Check complete before using all-batch IBU."""
        return tuple(hop.portion for hop in self.hops if hop.portion is not None)

    @property
    def complete(self) -> bool:
        """Whether every contribution may be included in the full model."""
        return (
            self.profile is not None
            and self.gravity.value is not None
            and all(hop.issue is None for hop in self.hops)
        )


@dataclass(frozen=True, slots=True)
class _WortChange:
    position: int
    volume_l: float | None
    changes_composition: bool
    terminal_supported: bool
    sugar: SugarDose | None = None
    unknown_extract: bool = False


def _changes(
    brew: StartedBrew,
    plan: KettlePlan,
    entries: Sequence[Entry],
    start: int,
    losses: Mapping[str, float | None],
) -> list[_WortChange]:
    changes = []
    for position in range(start, len(entries)):
        entry = entries[position]
        if entry["id"] in losses:
            loss = _nonnegative(losses[entry["id"]])
            if loss != 0:
                changes.append(
                    _WortChange(
                        position, -loss if loss is not None else None, False, True
                    )
                )
        if entry["type"] == "top_up_water_added":
            volume = _liters(entry["volume"])
            if volume != 0:
                changes.append(_WortChange(position, volume, True, True))
        elif entry["type"] == "sparge_water_added" or (
            entry["type"] == "transfer"
            and entry["stage"] != "transfer"
            and entry["id"] not in losses
        ):
            changes.append(_WortChange(position, None, True, False))
        elif entry["type"] == "gravity_ingredient_added":
            changes.append(
                _WortChange(position, None, True, False, unknown_extract=True)
            )
        elif (
            entry["type"] == "ingredient_added"
            and entry["ingredient_kind"] == "fermentable"
            and entry["amount"]["value"] != 0
        ):
            dose = _confirmed_extract(position, entry, brew, plan)
            ingredients = brew["recipe"]["beerjson"]["ingredients"][
                "fermentable_additions"
            ]
            index = entry["recipe_addition_index"]
            sugar = (
                dry_sugar({**ingredients[index], "amount": entry["amount"]})
                if 0 <= index < len(ingredients)
                else None
            )
            changes.append(
                _WortChange(
                    position,
                    sugar.liters if sugar else dose.volume_l if dose else None,
                    True,
                    sugar is not None,
                    sugar,
                    unknown_extract=sugar is None,
                )
            )
    return changes


def _post_volume(
    entries: Sequence[Entry],
    boil: int,
    cooling: int,
    changes: Sequence[_WortChange],
) -> ActualInput:
    for position in range(cooling - 1, boil, -1):
        entry = entries[position]
        if (
            entry["stage"] == "boil"
            and entry["type"] == "measurement"
            and entry["metric"] == "volume"
            and entry.get("checkpoint") == "end"
        ):
            if (volume := _positive(_liters(entry["value"]))) is not None and not any(
                position < change.position < cooling for change in changes
            ):
                return ActualInput(volume, Source.KETTLE, (entry["id"],))
            break
    if any(change.position > cooling for change in changes):
        return ActualInput(issue=Issue.CHANGED_WORT)

    volumes = []
    ids = []
    residual = None
    for entry in entries[cooling + 1 :]:
        if entry["stage"] != "transfer":
            continue
        if entry["type"] == "transfer":
            pair = transfer_pair(entry)
            volume = _nonnegative(_liters(pair)) if pair is not None else None
            if volume is None:
                return ActualInput(issue=Issue.INCOMPLETE_TRANSFER)
            volumes.append(volume)
            ids.append(entry["id"])
            residual = None
        elif (
            entry["type"] == "measurement"
            and entry["metric"] == "volume"
            and entry.get("checkpoint") == "end"
        ):
            value = _nonnegative(_liters(entry["value"]))
            residual = (value, entry["id"]) if value is not None else None
    if not volumes:
        return ActualInput(issue=Issue.POST_BOIL_VOLUME)
    volume = _sum([*volumes, residual[0]] if residual is not None else volumes)
    if _positive(volume) is None:
        return ActualInput(issue=Issue.POST_BOIL_VOLUME)
    if residual is None:
        return ActualInput(
            volume, Source.TRANSFERS_ONLY, tuple(ids), Issue.MISSING_RESIDUAL
        )
    return ActualInput(volume, Source.TRANSFERS_AND_RESIDUAL, (*ids, residual[1]))


def _ph(entry: Entry) -> float | None:
    if entry["type"] == "sample" and "ph" in entry:
        return entry["ph"]["value"]["value"]
    if entry["type"] == "measurement" and entry["metric"] == "ph":
        return entry["value"]["value"]
    return None


def _end_controls(
    brew: StartedBrew,
    entries: Sequence[Entry],
    boil: int,
    cooling: int,
    changes: Sequence[_WortChange],
) -> tuple[ActualInput, ActualInput]:
    gravity, ph = ActualInput(issue=Issue.GRAVITY), ActualInput()
    profiles = density_profiles(brew["instruments"])
    last_change = max(
        (
            change.position
            for change in changes
            if change.position < cooling and change.changes_composition
        ),
        default=boil,
    )
    last_ph_change = max(
        (
            change.position
            for change in changes
            if change.position < cooling
            and change.changes_composition
            and change.sugar is None
        ),
        default=boil,
    )
    for position in range(min(last_change, last_ph_change) + 1, cooling):
        entry = entries[position]
        if entry["stage"] != "boil" or entry.get("checkpoint") != "end":
            continue
        reading = observed_density(entry, profiles)
        if reading is not None and position > last_change:
            gravity = (
                ActualInput(reading.sg, Source.KETTLE, (entry["id"],))
                if isinstance(reading, NormalizedDensity) and 1 <= reading.sg <= 1.5
                else ActualInput(issue=Issue.GRAVITY)
            )
        value = _ph(entry)
        if value is not None and position > last_ph_change:
            ph = (
                ActualInput(value, Source.KETTLE, (entry["id"],))
                if 0 <= value <= 14
                else ActualInput()
            )
    if not any(
        change.position > cooling and change.changes_composition for change in changes
    ):
        observation = transfer_observation(brew)
        if observation is not None and 1 <= observation[0].sg <= 1.5:
            reading, sample = observation
            gravity = ActualInput(
                reading.sg, Source.TRANSFER_GRAVITY, (sample["id"],) if sample else ()
            )
    return gravity, ph


def unconfirmed_extract(brew: StartedBrew, phases: set[str | None]) -> bool:
    """Check whether the requested phases have unresolved fermentable doses."""
    confirmed = {
        entry["recipe_addition_index"]
        for entry in brew["journal"]
        if entry["type"] == "ingredient_added"
        and entry["ingredient_kind"] == "fermentable"
    }
    ingredients = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    return any(
        index not in confirmed
        and ingredient["type"] != "grain"
        and ingredient["amount"]["value"] != 0
        and extract_phase(ingredient.get("timing", {})) in phases
        for index, ingredient in enumerate(ingredients)
    )


def _evaporation(
    pre_volume: tuple[int, str, float] | None,
    post_volume: ActualInput,
    changes: Sequence[_WortChange],
    cooling: int,
    planned: float | None,
    *,
    unconfirmed_extract: bool,
) -> ActualInput:
    if (
        not unconfirmed_extract
        and pre_volume is not None
        and post_volume.value is not None
        and post_volume.source != Source.TRANSFERS_ONLY
    ):
        position, fact_id, volume = pre_volume
        before_end = [
            change.volume_l
            for change in changes
            if position < change.position < cooling
        ]
        balance = _sum([volume, *before_end, -post_volume.value])
        if _nonnegative(balance) is not None:
            return ActualInput(
                balance,
                Source.BALANCE,
                (fact_id, *post_volume.fact_ids),
                post_volume.issue,
            )
    if (planned := _nonnegative(planned)) is not None:
        return ActualInput(planned, Source.PLAN, issue=Issue.PLANNED_EVAPORATION)
    return ActualInput(issue=Issue.EVAPORATION)


def _hop_portion(
    index: int,
    entry: IngredientAdded1,
    minute: float | None,
    package: HopPlanPackage | None,
    *,
    boil_use: bool,
) -> ActualHop:
    amount = entry.get("amount")
    grams = (
        Mass(amount).magnitude_in("g")
        if amount is not None and is_mass(amount)
        else None
    )
    ident = entry["id"]
    evaluated = package["evaluated_on"] if package else None
    if _nonnegative(grams) is None or grams is None or not isfinite(grams * 1000):
        return ActualHop(
            index, None, ident, evaluated, minute=minute, issue=Issue.HOP_MASS
        )
    if not boil_use:
        return ActualHop(
            index, None, ident, evaluated, grams, minute, issue=Issue.HOP_USE
        )
    if minute is None:
        return ActualHop(index, None, ident, evaluated, grams, issue=Issue.HOP_TIME)
    if grams == 0:
        return ActualHop(index, None, ident, evaluated, grams, minute)
    if package is None or "aging" not in package:
        return ActualHop(
            index, None, ident, evaluated, grams, minute, issue=Issue.HOP_PACKAGE
        )
    facts, aging = package["passport"]["facts"], package["aging"]
    label = facts.get("declared_aa_pct")
    actual = entry.get("actual_hop")
    if actual is not None and (
        actual["variety"].strip().casefold() != facts["name"].strip().casefold()
        or ("declared_aa_pct" in actual and actual["declared_aa_pct"] != label)
    ):
        return ActualHop(
            index, None, ident, evaluated, grams, minute, issue=Issue.HOP_PACKAGE
        )
    form = facts.get("form")
    if (
        label is None
        or (form is not None and form["kind"] == "unsupported")
        or aging["loss"]["base"] >= 1
    ):
        return ActualHop(
            index, None, ident, evaluated, grams, minute, issue=Issue.HOP_COMPOSITION
        )
    portion = HopPortion(
        HopUse.BOIL,
        minute,
        grams,
        label / 100,
        aging["ba"]["base"],
        aging["factor"],
        aging["loss"]["base"],
        HopForm(form["kind"]) if form is not None else HopForm.PELLET,
    )
    return ActualHop(index, portion, ident, evaluated, grams, minute, form is None)


def _hops(
    brew: StartedBrew,
    plan: HopPlan | None,
    entries: Sequence[Entry],
    times: Sequence[datetime],
    boil: int,
    cooling: int,
) -> tuple[ActualHop, ...]:
    ingredients = brew["recipe"]["beerjson"]["ingredients"].get("hop_additions", [])
    assignments = (
        {row["recipe_addition_index"]: row for row in plan["additions"]} if plan else {}
    )
    records: dict[int, list[tuple[int, IngredientAdded1]]] = {}
    for position, entry in enumerate(entries):
        if entry["type"] == "ingredient_added" and entry["ingredient_kind"] == "hop":
            records.setdefault(entry["recipe_addition_index"], []).append(
                (position, entry)
            )
    cooling_end = next(
        (
            i
            for i in range(cooling + 1, len(entries))
            if entries[i]["stage"] == "cooling" and entries[i]["type"] == "transition"
        ),
        len(entries),
    )
    result = []
    for index in sorted(set(range(len(ingredients))) | records.keys()):
        facts = records.get(index, [])
        if len(facts) != 1 or index >= len(ingredients):
            result.append(ActualHop(index, None, None, issue=Issue.HOP_FACT))
            continue
        position, entry = facts[0]
        row = assignments.get(index)
        package = (
            plan["packages"].get(row["package_id"])
            if plan and row and "package_id" in row
            else None
        )
        in_boil = entry["stage"] == "boil" and 0 <= boil < position < cooling
        in_cooling = (
            entry["stage"] == "cooling" and 0 <= boil < cooling < position < cooling_end
        )
        minute = (
            _minutes(times[boil], times[position]) if in_boil or in_cooling else None
        )
        timing = ingredients[index].get("timing", {})
        result.append(
            _hop_portion(
                index,
                entry,
                minute,
                package,
                boil_use=(
                    entry["stage"] == "boil"
                    and timing.get("use") == "add_to_boil"
                    and not is_cooling_addition(timing)
                ),
            )
        )
    return tuple(result)


def _minutes(start: datetime, end: datetime) -> float:
    return (end - start).total_seconds() / 60


def _cooling_samples(
    entries: Sequence[Entry],
    times: Sequence[datetime],
    boil: int,
    cooling: int,
) -> tuple[TemperatureSample, ...]:
    samples = []
    boundary = times[cooling]
    for position in range(bisect_left(times, boundary, lo=boil), len(entries)):
        entry = entries[position]
        at_flameout = entry["stage"] == "boil" and times[position] == boundary
        in_cooling = entry["stage"] == "cooling" and position > cooling
        if entry["type"] != "measurement" or not (at_flameout or in_cooling):
            continue
        if entry["metric"] == "temperature":
            if entry.get("automatic"):
                continue
            temperature = temperature_c(entry["value"])
        elif entry["metric"] == "volume":
            temperature = temperature_c(entry["value"]["temperature"])
        else:
            continue
        samples.append(
            TemperatureSample(
                _minutes(times[boil], times[position]),
                temperature if 0 <= temperature <= MAX_TEMPERATURE_C else None,
            )
        )
    return tuple(samples)


def _profile(
    plan: KettlePlan,
    volume: ActualInput,
    evaporation: ActualInput,
    minutes: float,
    samples: tuple[TemperatureSample, ...],
    hops: tuple[ActualHop, ...],
    changes: Sequence[_WortChange],
    boil: int,
    cooling: int,
    entries: Sequence[Entry],
    times: Sequence[datetime],
    *,
    prepare_profile: bool,
) -> tuple[HotProfile | None, Issue | None, tuple[float, ...]]:
    if volume.value is None or evaporation.value is None or minutes <= 0:
        return None, Issue.PROFILE, ()
    method = CoolingMethod(plan.chiller) if plan.chiller else CoolingMethod.UNKNOWN
    first_transfer = next(
        (
            i
            for i, entry in enumerate(entries)
            if i > cooling and entry["type"] == "transfer"
        ),
        len(entries),
    )
    terminal = []
    boil_additions = []
    cooling_start_l = 0.0
    cooling_additions = []
    for change in changes:
        if change.position <= boil:
            continue
        minute = _minutes(times[boil], times[change.position])
        if change.sugar is not None and change.position < cooling:
            boil_additions.append((minute, change.sugar.liters))
            continue
        if change.sugar is not None and change.position < first_transfer:
            if minute == minutes:
                cooling_start_l += change.sugar.liters
            else:
                cooling_additions.append((minute, change.sugar.liters))
        if (
            change.position < cooling
            or change.position >= first_transfer
            or method
            in {
                CoolingMethod.COUNTERFLOW,
                CoolingMethod.PLATE,
            }
        ):
            return None, Issue.UNSUPPORTED_VOLUME_HISTORY, ()
        if not change.terminal_supported or change.volume_l is None:
            return None, Issue.UNSUPPORTED_VOLUME_HISTORY, ()
        terminal.append(change.volume_l)
    try:
        if terminal:
            apply_volume_changes(volume.value, terminal)
        if not prepare_profile:
            return None, None, tuple(terminal)
        profile = build_hot_profile(
            boil_minutes=minutes,
            post_boil_l=volume.value,
            evaporation_l_hour=evaporation.value * 60 / minutes,
            method=method,
            boiling_c=plan.boiling_c if plan.boiling_c is not None else 100,
            samples=samples,
            boil_additions=boil_additions,
            cooling_start_addition_l=cooling_start_l,
            cooling_additions=cooling_additions,
            dilute_malt=bool(terminal) and any(change.sugar for change in changes),
            event_minutes=tuple(
                hop.minute
                for hop in hops
                if hop.minute is not None and hop.minute <= minutes
            ),
        )
    except ValueError:
        return None, Issue.PROFILE, ()
    if any(
        _minutes(times[boil], times[change.position]) < profile.boundaries[-1]
        for change in changes
        if change.position > cooling and change.sugar is None
    ):
        return None, Issue.UNSUPPORTED_VOLUME_HISTORY, ()
    return profile, None, tuple(terminal)


def build_actual_smph_context(
    brew: StartedBrew,
    kettle: KettlePlan,
    *,
    pinned_plan: HopPlan | None = None,
    losses_l: Mapping[str, float | None] | None = None,
    prepare_profile: bool = True,
) -> ActualSmphContext:
    """Read facts without changing the brew, plan, or journal.

    Supply only the plan pinned to this brew. Known unreturned losses are
    keyed by the source journal entry and expressed at 20 °C. An explicit
    None flags a known loss of unknown size. Planned volumes are never used.
    With prepare_profile=False, check structural inputs without modeling cooling.
    """
    entries: list[Entry] = []
    times: list[datetime] = []
    for time, _, entry in journal_order(brew):
        if entry["type"] != "fermenter_preparation":
            entries.append(entry)
            times.append(time)
    boil = next(
        (
            i
            for i, entry in enumerate(entries)
            if entry["type"] == "transition" and entry["to"] == "boil"
        ),
        -1,
    )
    cooling = next(
        (
            i
            for i, entry in enumerate(entries)
            if i > boil
            and entry["stage"] == "boil"
            and entry["type"] == "transition"
            and entry["to"] == "cooling"
        ),
        -1,
    )
    hops = _hops(brew, pinned_plan, entries, times, boil, cooling)
    if boil < 0 or cooling < 0:
        missing = ActualInput(issue=Issue.BOIL_BOUNDARY)
        return ActualSmphContext(
            missing,
            missing,
            missing,
            missing,
            None,
            None,
            (),
            None,
            Issue.BOIL_BOUNDARY,
            (),
            hops,
        )

    # A legacy start checkpoint can follow the transition at the same timestamp.
    control_end = bisect_right(times, times[boil], hi=cooling)
    controls = _controls(brew, entries[:control_end])
    before = None
    if controls.volume:
        position, reading = controls.volume
        if (value := _positive(_liters(reading["value"]))) is not None:
            before = position, reading["id"], value
    changes = _changes(
        brew,
        kettle,
        entries,
        0,
        losses_l or {},
    )
    minutes = _minutes(times[boil], times[cooling])
    volume = _post_volume(entries, boil, cooling, changes)
    gravity, ph = _end_controls(brew, entries, boil, cooling, changes)
    retained = retained_pre_boil_sugar(
        brew,
        entries[:control_end],
        losses_l or {},
        before[1] if before else None,
        before[2] if before else None,
    )
    malt_sg = gravity.value
    if gravity.value is not None and volume.value is not None:
        malt_sg = (
            malt_gravity(
                volume.value,
                gravity.value,
                retained
                + fsum(
                    change.sugar.extract_kg
                    for change in changes
                    if change.sugar is not None and boil < change.position < cooling
                ),
            )
            if retained is not None
            else None
        )
        if malt_sg is None and retained is not None:
            gravity = ActualInput(
                gravity.value, gravity.source, gravity.fact_ids, Issue.GRAVITY
            )
    if ph.value is None:
        pre_ph = controls.ph
        if pre_ph and (
            pre_ph[0] >= cooling
            or any(
                pre_ph[0] < change.position <= boil
                and change.changes_composition
                and change.sugar is None
                for change in changes
            )
        ):
            pre_ph = None
        estimate = _end_ph(pre_ph, minutes, ())
        ph = (
            ActualInput(estimate.value, Source.PRE_BOIL_PH, (pre_ph[1],))
            if pre_ph and estimate.value is not None and estimate.source == "sample"
            else ActualInput(5.25, Source.DEFAULT_PH)
        )
    unconfirmed_boil = unconfirmed_extract(brew, {"boil", None})
    evaporation = _evaporation(
        before,
        volume,
        changes,
        cooling,
        kettle.evaporation_l,
        unconfirmed_extract=unconfirmed_boil,
    )
    samples = _cooling_samples(entries, times, boil, cooling)
    profile, profile_issue, terminal = _profile(
        kettle,
        volume,
        evaporation,
        minutes,
        samples,
        hops,
        changes,
        boil,
        cooling,
        entries,
        times,
        prepare_profile=prepare_profile,
    )
    if (
        unconfirmed_boil
        or unconfirmed_extract(brew, {"mashing", "cooling"})
        or any(change.unknown_extract for change in changes)
    ):
        profile = None
        profile_issue = Issue.UNSUPPORTED_VOLUME_HISTORY
    if retained is None:
        profile = None
        profile_issue = Issue.UNSUPPORTED_VOLUME_HISTORY
    elif malt_sg is None and gravity.value is not None:
        profile = None
        profile_issue = Issue.GRAVITY
    return ActualSmphContext(
        volume,
        gravity,
        ph,
        evaporation,
        times[boil],
        times[cooling],
        samples,
        profile,
        profile_issue,
        terminal,
        hops,
        malt_sg,
    )
