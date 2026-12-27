"""Discrete SMPH sensitivity at fixed hot-side hop masses."""

from dataclasses import dataclass, replace
from enum import StrEnum
from itertools import product
from math import fsum, inf, nextafter, prod
from typing import TYPE_CHECKING, Protocol

from ._smph_model import BudgetExhausted, WorkBudget
from .hop_aging import retention
from .hot_wort_profile import apply_volume_changes
from .smph_forecast import (
    BatchForecast,
    ForecastUnavailable,
    HopPortion,
    _dissolved_growth,
    forecast_batch,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Mapping, Sequence

    from .hop_aging import AcidChoices, Exposure
    from .hot_wort_profile import HotProfile
    from .smph_forecast import Flocculation, HopForm, HopUse, PortionContribution
    from .smph_kinetics import HotKinetics


class RangeIncomplete(StrEnum):
    """Reason the returned bounds cover only a subset."""

    BUDGET = "budget"


@dataclass(frozen=True, slots=True)
class FixedHopPortion:
    """One fixed mass, referring to the shared aging estimate of its package."""

    package_id: str
    use: HopUse
    minute: float | None
    grams: float | None
    form: HopForm | None


@dataclass(frozen=True, slots=True)
class IbuRange:
    """Bounds at 42 days over the covered discrete scenarios and the separate base."""

    base: BatchForecast | ForecastUnavailable | RangeIncomplete
    minimum: float | None
    maximum: float | None
    covered: int
    total: int | None
    incomplete: RangeIncomplete | ForecastUnavailable | None


class ScenarioPackage(Protocol):
    """The chemistry and exposure axes required by the range forecast."""

    @property
    def aa0(self) -> float | None:
        """Declared alpha-acid fraction."""

    @property
    def ba(self) -> AcidChoices:
        """Beta-acid scenario axis."""

    @property
    def loss(self) -> AcidChoices:
        """Reference-loss scenario axis."""

    @property
    def exposures(self) -> tuple[Exposure, ...]:
        """Applicable storage exposure scenarios."""


@dataclass(frozen=True, slots=True)
class _Package:
    estimate: ScenarioPackage
    beta: tuple[float, ...]
    aging: tuple[tuple[float, float], ...]

    @classmethod
    def from_estimate(cls, estimate: ScenarioPackage, *, as_labeled: bool) -> _Package:
        beta = tuple(dict.fromkeys((estimate.ba.base, *estimate.ba.alternatives)))
        losses = tuple(dict.fromkeys((estimate.loss.base, *estimate.loss.alternatives)))
        exposures: dict[int | None, float] = {}
        for exposure in estimate.exposures:
            exposures.setdefault(exposure.retail_c, exposure.days)
        # Keep applicable temperatures distinct even when their preservation ties.
        aging = (
            tuple((loss, 1.0) for loss in losses)
            if as_labeled
            else tuple(
                (loss, retention(days, loss))
                for loss, days in product(losses, exposures.values())
            )
        )
        return cls(estimate, beta, aging)


type _Evaluation = Callable[
    [Sequence[HopPortion]], BatchForecast | ForecastUnavailable | None
]


def _portion(
    row: FixedHopPortion, package: _Package, aging: tuple[float, float], beta: float
) -> HopPortion:
    loss, factor = aging
    return HopPortion(
        row.use,
        row.minute,
        row.grams,
        package.estimate.aa0,
        beta,
        factor,
        loss,
        row.form,
    )


def _event_volumes(profile: HotProfile) -> tuple[float, Callable[[float], float]]:
    first = profile.spans[0]
    boil = first.temperature.end if first.boiling else 0.0
    post_boil = (
        profile.spans[1].start_volume_l
        if first.boiling and len(profile.spans) > 1
        else first.volume_l(boil)
    )

    def at_event(minute: float) -> float:
        return post_boil if minute == boil else first.volume_l(minute)

    return post_boil, at_event


def _coupled_packages(
    kinetics: HotKinetics,
    rows: Sequence[HopPortion],
    ids: Sequence[str],
    choices: Mapping[str, _Package],
    volume_at: Callable[[float], float],
) -> set[str]:
    """Keep events joint unless the nominal operands prove linear dissolution."""
    events: dict[float, list[tuple[str, float]]] = {}
    for key, row in zip(ids, rows, strict=True):
        if row.minute is None or row.grams is None or row.alpha is None:
            return set(ids)
        events.setdefault(row.minute, []).append((key, row.grams * 1000 * row.alpha))
    intervals = iter(kinetics.intervals)
    interval = next(intervals, None)
    dissolved = 0.0
    cutoff = -inf
    for index, (minute, event) in enumerate(sorted(events.items())):
        while interval is not None and interval.end <= minute:
            dissolved *= interval.transition.a
            interval = next(intervals, None)
        volume = volume_at(minute)
        loads = (
            aa * max(f for _, f in choices[key].aging) / volume for key, aa in event
        )
        load = nextafter(nextafter(fsum(loads), inf), inf)
        # Each rounded division is monotone. Pad the sum on both sides
        # of the comparison for fsum's possible last-bit double rounding.
        # Multiplication and addition then bound the nominal mass update
        # in the same order, including a change of volume at the next event.
        previous = dissolved / volume
        if load < nextafter(200 - previous, -inf):
            dissolved += load * volume
            continue
        cutoff = minute
        key = event[0][0]
        if index or any(package != key for package, _ in event):
            # A nonlinear step with an unknown incoming mass or interacting
            # packages has no certified upper bound here. Keep the entire tail.
            return set(ids)
        # At the first event the incoming mass is exactly zero. For one
        # package, replay every possible nominal rounded step and bound their
        # mass by the maximum. No monotonicity of the nonlinear kernel is needed.
        dissolved = max(
            _dissolved_growth(0.0, fsum(aa * factor / volume for _, aa in event))
            * volume
            for _, factor in choices[key].aging
        )
    return {
        key
        for key, row in zip(ids, rows, strict=True)
        if row.minute is not None and row.minute <= cutoff
    }


def _can_reduce(
    profile: HotProfile,
    kinetics: HotKinetics,
    rows: Sequence[HopPortion],
    ids: Sequence[str],
    choices: Mapping[str, _Package],
    og: float,
    volume_changes_l: Sequence[float],
) -> bool:
    """Certify headroom for finite arithmetic across all BA and aging choices."""
    # These are sufficient bounds for optimization only. Total mg, wort
    # volumes, OG, and suffix yields have magnitude <= 10**30. Positive
    # loads are >= 10**-30, so q <= 580 * 10**30 even above saturation.
    # Including pH, gravity, and volume factors, sums of all acid terms
    # then stay below 10**130, regardless of BA choice or grouping.
    scale = 1e30
    post_boil, volume_at = _event_volumes(profile)
    final_volume = apply_volume_changes(post_boil, volume_changes_l).volume_l
    if not (0 < og <= scale and 1 / scale <= final_volume <= scale):
        return False
    for key, row in zip(ids, rows, strict=True):
        if (
            row.minute is None
            or row.grams is None
            or not 0 <= row.grams * 1000 <= scale
            or row.alpha is None
            or not 0 <= row.alpha <= 1
        ):
            return False
        try:
            volume = volume_at(row.minute)
        except ValueError:
            return False
        if not 1 / scale <= volume <= scale:
            return False
        package = choices[key]
        if not all(0 <= beta <= 1 for beta in package.beta):
            return False
        aa = row.grams * 1000 * row.alpha
        for loss, factor in package.aging:
            load = aa * factor / volume
            if not (
                0 <= loss < 1 and 0 <= factor <= 1 and (load == 0 or load >= 1 / scale)
            ):
                return False
    return (
        fsum(row.grams * 1000 for row in rows if row.grams is not None) <= scale
        and all(0 <= cell.transition.a <= 1 for cell in kinetics.intervals)
        and all(
            0 <= boundary.to_end.b + boundary.to_end.withdrawn_from_aa <= scale
            for boundary in kinetics.boundaries
        )
    )


@dataclass(slots=True)
class _Bounds:
    lower: float = inf
    upper: float = -inf
    covered: int = 0
    malt: float = 0.0
    base_covered: bool = False
    reason: RangeIncomplete | ForecastUnavailable | None = None

    def add(self, lower: float, upper: float, count: int, *, base: bool) -> None:
        self.lower = min(self.lower, lower)
        self.upper = max(self.upper, upper)
        self.covered += count
        self.base_covered |= base


def _evaluate_block(
    rows: Sequence[FixedHopPortion],
    packages: Mapping[str, _Package],
    evaluate: _Evaluation,
    *,
    reduce_beta: bool = True,
) -> _Bounds:
    keys = tuple(dict.fromkeys(row.package_id for row in rows))
    choices = tuple(packages[key] for key in keys)
    beta_count = prod(len(package.beta) for package in choices) if reduce_beta else 1
    lower_beta = {key: min(packages[key].beta) for key in keys}
    axes = tuple(
        tuple(
            product(
                package.aging, (max(package.beta),) if reduce_beta else package.beta
            )
        )
        for package in choices
    )
    bounds = _Bounds()
    for index, scenario in enumerate(product(*axes)):
        selected = dict(zip(keys, scenario, strict=True))
        result = evaluate(
            tuple(
                _portion(
                    row,
                    packages[row.package_id],
                    *selected[row.package_id],
                )
                for row in rows
            )
        )
        if result is None:
            bounds.reason = RangeIncomplete.BUDGET
            break
        if isinstance(result, ForecastUnavailable):
            bounds.reason = result
            continue
        if not reduce_beta:
            bounds.add(result.ibu_42, result.ibu_42, 1, base=index == 0)
            continue
        # BA appears only in the nonnegative linear oBA term. Evaluate the
        # trajectory at upper BA, then replace that term by its lower endpoint.
        lower = fsum(
            _lower_contribution(
                part, lower_beta[row.package_id], selected[row.package_id][1]
            )
            for row, part in zip(rows, result.portions, strict=True)
        )
        upper = fsum(part.ibu_42 for part in result.portions)
        bounds.malt = result.malt_ibu
        bounds.add(min(lower, upper), upper, beta_count, base=index == 0)
    return bounds


def _lower_contribution(part: PortionContribution, low: float, high: float) -> float:
    return (
        replace(part, oba_mg_l=part.oba_mg_l * (low / high)).ibu_42
        if high != low
        else part.ibu_42
    )


def _find_joint(
    profile: HotProfile,
    kinetics: HotKinetics,
    portions: Sequence[FixedHopPortion],
    base_rows: Sequence[HopPortion],
    choices: Mapping[str, _Package],
    og: float,
) -> set[str]:
    ids = tuple(row.package_id for row in portions)
    joint = set(ids)
    minutes = {row.minute for row in portions}
    # The nominal gravity rejection is a whole-batch test. Leave a
    # branch-sensitive batch joined so small spreads cannot add unnoticed.
    if len(joint) <= 1 or any(
        len(boundary.gravity_factors(og)) > 1
        for boundary in kinetics.boundaries
        if boundary.minute in minutes
    ):
        return joint
    _, volume_at = _event_volumes(profile)
    return _coupled_packages(kinetics, base_rows, ids, choices, volume_at)


def _evaluate_base(
    direct: Callable[[Sequence[HopPortion]], BatchForecast | ForecastUnavailable],
    base_rows: Sequence[HopPortion],
    total: int,
    prepaid_base: BatchForecast | ForecastUnavailable | None,
) -> BatchForecast | ForecastUnavailable | IbuRange:
    try:
        base = direct(base_rows) if prepaid_base is None else prepaid_base
    except BudgetExhausted:
        reason = RangeIncomplete.BUDGET
        return IbuRange(reason, None, None, 0, total, reason)
    if isinstance(base, ForecastUnavailable) and (
        base
        in (ForecastUnavailable.MISSING_INPUT, ForecastUnavailable.UNSUPPORTED_ADDITION)
        or total == 1
    ):
        return IbuRange(base, None, None, 0, total, base)
    if base == ForecastUnavailable.OUTSIDE_MODEL:
        try:
            diagnostic = direct(())
        except BudgetExhausted:
            return IbuRange(base, None, None, 0, total, RangeIncomplete.BUDGET)
        if diagnostic == base:
            # The same failure with no hop inputs applies to the whole product.
            return IbuRange(base, None, None, 0, total, base)
    if total == 1 and isinstance(base, BatchForecast):
        return IbuRange(base, base.ibu_42, base.ibu_42, 1, total, None)

    return base


def _scenario_choices(
    ids: Iterable[str], packages: Mapping[str, ScenarioPackage], as_labeled: bool
) -> dict[str, _Package] | None:
    choices = {}
    for key in dict.fromkeys(ids):
        package = packages.get(key)
        if package is None or (not as_labeled and not package.exposures):
            return None
        choices[key] = _Package.from_estimate(package, as_labeled=as_labeled)
    return choices


def _scenario_total(choices: Mapping[str, _Package]) -> int:
    return prod(len(package.aging) * len(package.beta) for package in choices.values())


def count_ibu_scenarios(
    ids: Iterable[str],
    packages: Mapping[str, ScenarioPackage],
    *,
    as_labeled: bool = False,
) -> int | None:
    """Count combinations without a hot profile or any direct evaluations."""
    choices = _scenario_choices(ids, packages, as_labeled)
    return None if choices is None else _scenario_total(choices)


def _nominal_rows(
    portions: Sequence[FixedHopPortion], choices: Mapping[str, _Package]
) -> tuple[HopPortion, ...]:
    return tuple(
        _portion(
            row,
            choices[row.package_id],
            choices[row.package_id].aging[0],
            choices[row.package_id].beta[0],
        )
        for row in portions
    )


def nominal_range_rows(
    portions: Sequence[FixedHopPortion],
    packages: Mapping[str, ScenarioPackage],
    *,
    as_labeled: bool = False,
) -> tuple[HopPortion, ...] | None:
    """Return the exact base inputs used by the discrete forecast."""
    choices = _scenario_choices(
        (row.package_id for row in portions), packages, as_labeled
    )
    return None if choices is None else _nominal_rows(portions, choices)


def forecast_ibu_range(
    profile: HotProfile | None,
    kinetics: HotKinetics | None,
    portions: Sequence[FixedHopPortion],
    packages: Mapping[str, ScenarioPackage],
    *,
    og: float | None,
    post_boil_ph: float | None = None,
    pre_boil_ph: float | None = None,
    flocculation: Flocculation | None = None,
    volume_changes_l: Sequence[float] = (),
    max_evaluations: int = 1024,
    as_labeled: bool = False,
    budget: WorkBudget | None = None,
    prepaid_base: BatchForecast | ForecastUnavailable | None = None,
) -> IbuRange:
    """Forecast the base plus a bounded number of alternative block forecasts.

    Package IDs refer to physical packages. The budget counts direct forecasts
    of alternatives. A shared budget additionally counts every direct forecast,
    including the base and diagnostic calls. Missing aging inputs leave the
    product size unknown.
    A prepaid base must use the identical nominal inputs and shared budget.
    As-labeled comparison fixes F to one while still varying reference loss.
    """
    if max_evaluations < 0:
        raise ValueError("The alternative forecast budget cannot be negative")
    choices = _scenario_choices(
        (row.package_id for row in portions), packages, as_labeled
    )
    if choices is None:
        reason = ForecastUnavailable.MISSING_INPUT
        return IbuRange(reason, None, None, 0, None, reason)
    ids = tuple(choices)
    total = _scenario_total(choices)

    def direct(rows: Sequence[HopPortion]) -> BatchForecast | ForecastUnavailable:
        if budget is not None:
            budget.spend()
        try:
            return forecast_batch(
                profile,
                kinetics,
                rows,
                og=og,
                post_boil_ph=post_boil_ph,
                pre_boil_ph=pre_boil_ph,
                flocculation=flocculation,
                volume_changes_l=volume_changes_l,
            )
        except OverflowError:
            return ForecastUnavailable.OUTSIDE_MODEL
        except ValueError as error:
            # fsum raises ValueError when opposite infinities meet. Keep
            # unrelated ValueErrors visible to callers.
            if error.args != ("-inf + inf in fsum",):
                raise
            return ForecastUnavailable.OUTSIDE_MODEL

    base_rows = _nominal_rows(portions, choices)
    base = _evaluate_base(direct, base_rows, total, prepaid_base)
    if isinstance(base, IbuRange):
        return base

    def evaluate(
        rows: Sequence[HopPortion],
    ) -> BatchForecast | ForecastUnavailable | None:
        nonlocal max_evaluations
        if tuple(rows) == base_rows:
            return base
        if max_evaluations == 0:
            return None
        max_evaluations -= 1
        try:
            return direct(rows)
        except BudgetExhausted:
            return None

    if (
        profile is None
        or kinetics is None
        or og is None
        or not _can_reduce(
            profile,
            kinetics,
            base_rows,
            tuple(row.package_id for row in portions),
            choices,
            og,
            volume_changes_l,
        )
    ):
        return _combine(
            base,
            [_evaluate_block(portions, choices, evaluate, reduce_beta=False)],
            total,
        )
    # A rejected base says nothing about alternative aging trajectories.
    # Preserve the whole-batch checks while still eliminating BA duplicates.
    joint = (
        _find_joint(profile, kinetics, portions, base_rows, choices, og)
        if isinstance(base, BatchForecast)
        else set(ids)
    )
    blocks = ([joint] if joint else []) + [{key} for key in ids if key not in joint]
    bounds = [
        _evaluate_block(
            tuple(row for row in portions if row.package_id in block), choices, evaluate
        )
        for block in (blocks or [set()])
    ]
    if len(bounds) > 1 and any(
        isinstance(item.reason, ForecastUnavailable) for item in bounds
    ):
        bounds = [_evaluate_block(portions, choices, evaluate, reduce_beta=False)]

    return _combine(base, bounds, total)


def _combine(
    base: BatchForecast | ForecastUnavailable, bounds: Sequence[_Bounds], total: int
) -> IbuRange:
    covered = prod(item.covered for item in bounds)
    reason = next((item.reason for item in bounds if item.reason is not None), None)
    if covered:
        lower = fsum((bounds[0].malt, *(item.lower for item in bounds)))
        upper = fsum((bounds[0].malt, *(item.upper for item in bounds)))
    else:
        lower, upper = inf, -inf

    if isinstance(base, BatchForecast):
        if not covered or not all(item.base_covered for item in bounds):
            covered += 1
        lower = min(lower, base.ibu_42)
        upper = max(upper, base.ibu_42)
    return IbuRange(
        base,
        lower if covered else None,
        upper if covered else None,
        covered,
        total,
        reason if covered < total else None,
    )
