"""Mass-independent enclosing SMPH transitions and effective contact times."""

from dataclasses import dataclass
from decimal import DecimalException
from enum import StrEnum
from itertools import pairwise
from math import ceil

from ._smph_cell_bounds import (
    TransitionBounds,
    cell_bounds,
    contact_weight_bounds,
    rate_bounds,
    survival_bounds,
)
from ._smph_interval import Interval
from ._smph_profile_bounds import (
    FLOW,
    ONE,
    THETA,
    ZERO,
    ExactTemperature,
    P,
    crossing,
    exact_temperatures,
)
from .hot_wort_profile import HotProfile, HotProfileInputs, span_times


class BoundsFailure(StrEnum):
    """Why no usable enclosure was returned."""

    UNCONFIRMED = "unconfirmed"
    BUDGET = "budget"


@dataclass(frozen=True)
class KineticBounds:
    """An enclosure between profile boundaries, with unrounded effective time."""

    start: float
    end: float
    transition: TransitionBounds
    effective_minutes: Interval

    def then(self, following: KineticBounds) -> KineticBounds:
        """Compose two adjacent bounds, including effective contact time."""
        if self.end != following.start:
            raise ValueError("Kinetic bounds are not adjacent")
        return KineticBounds(
            self.start,
            following.end,
            self.transition.then(following.transition),
            self.effective_minutes + following.effective_minutes,
        )


@dataclass(frozen=True)
class HotKineticBounds:
    """Enclosures for adjacent intervals and suffixes at the given boundaries."""

    intervals: tuple[KineticBounds, ...]
    boundaries: tuple[KineticBounds, ...]
    terminal_minutes: Interval


@dataclass(frozen=True)
class _Piece:
    transition: TransitionBounds
    elapsed: Interval
    volume: Interval
    end: Interval


class _CannotEnclose(ValueError):
    def __init__(self, reason: BoundsFailure) -> None:
        super().__init__(reason)
        self.reason = reason


def _positive(value: Interval) -> Interval:
    return Interval(max(ZERO.low, value.low), max(ZERO.high, value.high))


def _minimum(left: Interval, right: Interval) -> Interval:
    return Interval(min(left.low, right.low), min(left.high, right.high))


def _evaporation_rate(temperature: Interval, maximum: Interval) -> Interval:
    factor = P("0.0243") * (P("0.0502") * temperature).exp() / P("3.679294682")
    return maximum * _minimum(ONE, factor)


def _terminal(
    law: ExactTemperature,
    start: Interval,
    volume: Interval,
    flow: Interval,
    evaporation: Interval,
) -> tuple[Interval, Interval]:
    # The loss rate is in [Q,Q+E]. Consequently the time from this
    # positive volume to depletion lies in [V/(Q+E),V/Q].
    earliest = (volume / (flow + evaporation)).low
    latest = (volume / flow).high
    cutoff = _positive(law.stop - start)
    duration = _minimum(Interval(earliest, latest), cutoff)
    # If the cutoff could precede depletion, account for both branches.
    survival = ZERO if latest <= cutoff.low else Interval(ZERO.low, ONE.high)
    return duration, survival


def _integration_times(
    law: ExactTemperature, start: Interval, stop: Interval
) -> tuple[Interval, ...]:
    left, right = law.at(start), law.at(stop)
    rising = left.high < THETA.low and right.low > THETA.high
    falling = right.high < THETA.low and left.low > THETA.high
    if rising or falling:
        bracket = crossing(ExactTemperature(start, stop, law.at), THETA, rising=rising)
        low, high = P(bracket.low), P(bracket.high)
        if start.high < low.low < high.high < stop.low:
            return start, low, high, stop
    return start, stop


def _integrate_piece(
    law: ExactTemperature,
    start: Interval,
    stop: Interval,
    *,
    flow: Interval,
    evaporation: Interval,
    volume: Interval,
    end_of_profile: bool,
    grid: int,
    budget: list[int],
) -> _Piece:
    transition = TransitionBounds()
    elapsed = ZERO
    for first, last in pairwise(_integration_times(law, start, stop)):
        duration = last - first
        if duration.low < 0:
            raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
        cells = max(1, ceil(duration.high * grid))
        if law.boiling and not flow.high:
            cells = min(cells, grid)
        if cells > budget[0]:
            raise _CannotEnclose(BoundsFailure.BUDGET)
        budget[0] -= cells
        step = duration / P(cells)
        left = first
        for index in range(cells):
            right = last if index + 1 == cells else first + step * P(index + 1)
            temperature = law.range(left, right)
            loss = flow
            if evaporation.high and not law.boiling:
                loss += _evaporation_rate(temperature, evaporation)
            remaining = volume - step * loss
            if flow.high and remaining.low <= 0:
                if not end_of_profile:
                    raise _CannotEnclose(BoundsFailure.BUDGET)
                tail, survival = _terminal(law, left, volume, flow, evaporation)
                temperature = law.range(left, left + tail)
                cell = cell_bounds(tail, *rate_bounds(temperature), survival)
                return _Piece(
                    transition.then(cell),
                    elapsed + tail * contact_weight_bounds(temperature),
                    ZERO,
                    left + tail,
                )
            if not law.boiling and remaining.low <= 0:
                raise _CannotEnclose(BoundsFailure.BUDGET)
            survival = survival_bounds(step, flow, volume, remaining)
            transition = transition.then(
                cell_bounds(step, *rate_bounds(temperature), survival)
            )
            elapsed += step * contact_weight_bounds(temperature)
            volume, left = remaining, right
    return _Piece(transition, elapsed, volume, stop)


def prepare_hot_kinetic_bounds(
    profile: HotProfile, *, cells_per_minute: int = 32, cell_budget: int = 100_000
) -> HotKineticBounds | BoundsFailure:
    """Prepare enclosures once for reusable arbitrary AA and IAA inputs."""
    if cells_per_minute <= 0 or cell_budget < 0:
        raise ValueError("Invalid kinetic enclosure budget")
    if profile.inputs is None:
        return BoundsFailure.UNCONFIRMED
    try:
        return _prepare(profile, profile.inputs, cells_per_minute, [cell_budget])
    except _CannotEnclose as error:
        return error.reason
    except DecimalException, ZeroDivisionError, OverflowError:
        return BoundsFailure.UNCONFIRMED


def _prepare(
    profile: HotProfile, inputs: HotProfileInputs, grid: int, budget: list[int]
) -> HotKineticBounds:
    laws = exact_temperatures(inputs)
    evaporation = P(inputs.evaporation_l_hour) / P(60)
    volume = P(inputs.post_boil_l)
    intervals = []
    actual_end = ZERO
    for span, law in zip(profile.spans, laws, strict=True):
        curve = span.temperature
        for first, last in pairwise(span_times(profile, span)):
            start = law.start if first == curve.start else P(first)
            stop = law.stop if last == curve.end else P(last)
            end_of_profile = last == profile.boundaries[-1]
            if first != curve.start and start.high >= law.stop.low:
                raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
            piece = _integrate_piece(
                law,
                start,
                stop,
                flow=FLOW if span.flow_l_min else ZERO,
                evaporation=evaporation,
                volume=volume,
                end_of_profile=end_of_profile,
                grid=grid,
                budget=budget,
            )
            intervals.append(
                KineticBounds(first, last, piece.transition, piece.elapsed)
            )
            volume, actual_end = piece.volume, piece.end
    end = profile.boundaries[-1]
    for event in inputs.event_minutes:
        if event == end and P(event) != actual_end:
            raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
        if event > end and P(event).low <= actual_end.high:
            raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
    suffixes = [KineticBounds(end, end, TransitionBounds(), ZERO)]
    for interval in reversed(intervals):
        suffixes.append(interval.then(suffixes[-1]))
    return HotKineticBounds(tuple(intervals), tuple(reversed(suffixes)), actual_end)
