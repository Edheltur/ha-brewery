"""Discrete SMPH sensitivity at fixed hot-side hop masses."""

from dataclasses import dataclass, replace
from enum import StrEnum
from itertools import product
from math import fsum, inf, isfinite, nextafter, prod
from sys import float_info
from typing import TYPE_CHECKING

from .hop_aging import retention
from .smph_forecast import (
    BatchForecast,
    ForecastUnavailable,
    HopPortion,
    forecast_batch,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence

    from .hop_aging import AgingEstimate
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

    base: BatchForecast | ForecastUnavailable
    minimum: float | None
    maximum: float | None
    covered: int
    total: int | None
    incomplete: RangeIncomplete | ForecastUnavailable | None


@dataclass(frozen=True, slots=True)
class _Package:
    estimate: AgingEstimate
    beta: tuple[float, ...]
    aging: tuple[tuple[float, float], ...]

    @classmethod
    def from_estimate(cls, estimate: AgingEstimate, *, as_labeled: bool) -> _Package:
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


type _Forecast = Callable[[Sequence[HopPortion]], BatchForecast | ForecastUnavailable]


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


def _coupled_packages(
    profile: HotProfile,
    kinetics: HotKinetics,
    rows: Sequence[HopPortion],
    ids: Sequence[str],
) -> set[str]:
    """Bound the maximum-preservation trajectory above, using a saturation tangent.

    Work in nominal coefficient and volume arithmetic. Round intermediate
    upper bounds up to retain events close to the 200 mg/L threshold.
    """
    first = profile.spans[0]
    boil = first.temperature.end if first.boiling else 0.0
    events: dict[float, list[float]] = {}
    for row in rows:
        if (
            row.minute is None
            or row.grams is None
            or row.alpha is None
            or row.retention is None
        ):
            return set(ids)
        events.setdefault(row.minute, []).append(
            row.grams * 1000 * row.alpha * row.retention
        )
    intervals = iter(kinetics.intervals)
    interval = next(intervals, None)
    dissolved = 0.0
    cutoff = -inf
    for minute, event in sorted(events.items()):
        while interval is not None and interval.end <= minute:
            dissolved = nextafter(dissolved * interval.transition.a, inf)
            interval = next(intervals, None)
        volume = (
            profile.spans[1].start_volume_l
            if minute == boil and first.boiling and len(profile.spans) > 1
            else first.volume_l(minute)
        )
        load = nextafter(fsum(mass / volume for mass in event), inf)
        previous = nextafter(dissolved / volume, inf)
        incoming = nextafter(previous + load, inf)
        if incoming >= 200:
            cutoff = minute
            # The outgoing concentration is nondecreasing both in the
            # incoming dissolved concentration and in the new load.
            # Above 200 the slope is at most 380 * (-log(1 - 200/580))/200.
            # Using -log(1-x) <= x + x²/(2*(1-x)) bounds that slope by 0.83.
            # The 0.85 tangent leaves room for nominal floating-point evaluation.
            excess = min(load, nextafter(incoming - 200, inf))
            incoming = nextafter(
                max(previous, 200) + nextafter(0.85 * excess, inf), inf
            )
            dissolved = nextafter(incoming * volume, inf)
        else:
            dissolved = nextafter(dissolved + nextafter(load * volume, inf), inf)
        if not isfinite(dissolved):
            return set(ids)
    return {
        key
        for key, row in zip(ids, rows, strict=True)
        if row.minute is not None and row.minute <= cutoff
    }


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
    evaluate: Callable[
        [Sequence[HopPortion]], BatchForecast | ForecastUnavailable | None
    ],
) -> _Bounds:
    keys = tuple(dict.fromkeys(row.package_id for row in rows))
    choices = tuple(packages[key] for key in keys)
    beta_count = prod(len(package.beta) for package in choices)
    high = {key: max(packages[key].beta) for key in keys}
    low = {key: min(packages[key].beta) for key in keys}
    bounds = _Bounds()
    for index, scenario in enumerate(product(*(package.aging for package in choices))):
        aging = dict(zip(keys, scenario, strict=True))
        result = evaluate(
            tuple(
                _portion(
                    row,
                    packages[row.package_id],
                    aging[row.package_id],
                    high[row.package_id],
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
        # BA appears only in the nonnegative linear oBA term. Evaluate the
        # trajectory at upper BA, then replace that term by its lower endpoint.
        lower = fsum(
            _lower_contribution(part, low[row.package_id], high[row.package_id])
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
    maximum_rows = tuple(
        replace(row, retention=max(f for _, f in choices[key].aging))
        for row, key in zip(base_rows, ids, strict=True)
    )
    try:
        # The nominal forecast also sums total available AA in mg.
        # Total hop mass bounds that sum for any scenario.
        weights = (row.grams * 1000 for row in maximum_rows if row.grams is not None)
        if fsum(weights) < float_info.max:
            return _coupled_packages(profile, kinetics, maximum_rows, ids)
    except OverflowError:
        pass  # The upper trajectory did not certify an independent tail.
    return joint


def forecast_ibu_range(
    profile: HotProfile | None,
    kinetics: HotKinetics | None,
    portions: Sequence[FixedHopPortion],
    packages: Mapping[str, AgingEstimate],
    *,
    og: float | None,
    post_boil_ph: float | None = None,
    pre_boil_ph: float | None = None,
    flocculation: Flocculation | None = None,
    volume_changes_l: Sequence[float] = (),
    max_evaluations: int = 1024,
    as_labeled: bool = False,
) -> IbuRange:
    """Forecast the base plus a bounded number of alternative block forecasts.

    Package IDs refer to physical packages. The budget counts direct forecast
    calls after the base. Missing aging inputs leave the product size unknown.
    As-labeled comparison fixes F to one while still varying reference loss.
    """
    if max_evaluations < 0:
        raise ValueError("The alternative forecast budget cannot be negative")
    ids = tuple(dict.fromkeys(row.package_id for row in portions))
    if any(
        key not in packages or (not as_labeled and not packages[key].exposures)
        for key in ids
    ):
        reason = ForecastUnavailable.MISSING_INPUT
        return IbuRange(reason, None, None, 0, None, reason)
    choices = {
        key: _Package.from_estimate(packages[key], as_labeled=as_labeled) for key in ids
    }
    total = prod(len(package.aging) * len(package.beta) for package in choices.values())

    def direct(rows: Sequence[HopPortion]) -> BatchForecast | ForecastUnavailable:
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

    base_rows = tuple(
        _portion(
            row,
            choices[row.package_id],
            choices[row.package_id].aging[0],
            choices[row.package_id].beta[0],
        )
        for row in portions
    )
    base = direct(base_rows)
    if isinstance(base, ForecastUnavailable) and (
        base
        in (ForecastUnavailable.MISSING_INPUT, ForecastUnavailable.UNSUPPORTED_ADDITION)
        or total == 1
    ):
        return IbuRange(base, None, None, 0, total, base)
    if total == 1 and isinstance(base, BatchForecast):
        return IbuRange(base, base.ibu_42, base.ibu_42, 1, total, None)

    def evaluate(
        rows: Sequence[HopPortion],
    ) -> BatchForecast | ForecastUnavailable | None:
        nonlocal max_evaluations
        if tuple(rows) == base_rows:
            return base
        if max_evaluations == 0:
            return None
        max_evaluations -= 1
        return direct(rows)

    joint = set(ids)
    if (
        isinstance(base, BatchForecast)
        and profile is not None
        and kinetics is not None
        and og is not None
    ):
        joint = _find_joint(profile, kinetics, portions, base_rows, choices, og)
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
        bounds = [_evaluate_block(portions, choices, evaluate)]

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
