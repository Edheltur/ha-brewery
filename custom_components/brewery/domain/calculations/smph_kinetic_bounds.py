"""Mass-independent enclosing SMPH transitions and effective contact times."""

from dataclasses import dataclass, replace
from decimal import DecimalException
from enum import StrEnum
from fractions import Fraction
from itertools import pairwise
from math import ceil

from ._smph_cell_bounds import (
    ImmersionNode,
    TransitionBounds,
    cell_bounds,
    contact_weight_bounds,
    immersion_cell_bounds,
    isothermal_bounds,
    rate_bounds,
    survival_bounds,
)
from ._smph_interval import Interval
from ._smph_model import (
    AA_ARRHENIUS,
    CONTACT_ARRHENIUS,
    IAA_ARRHENIUS,
    BudgetExhausted,
    WorkBudget,
)
from ._smph_profile_bounds import (
    FLOW,
    ONE,
    THETA,
    ZERO,
    ExactTemperature,
    P,
    crossing,
    exact_temperatures,
    rational_bounds,
)
from .hot_wort_profile import CoolingMethod, HotProfile, HotProfileInputs, span_times


class BoundsFailure(StrEnum):
    """Why no usable enclosure was returned."""

    UNCONFIRMED = "unconfirmed"
    BUDGET = "budget"


@dataclass(frozen=True)
class KineticBounds:
    """An enclosure between boundaries, with unrounded effective time.

    An end of None identifies a physical terminal without a unique float key.
    """

    start: float
    end: float | None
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


def supports_tight_immersion(profile: HotProfile) -> bool:
    """Check the Arrhenius derivative assumptions over the whole modeled span."""
    inputs = profile.inputs
    if (
        inputs is None
        or inputs.method != CoolingMethod.IMMERSION
        or inputs.samples
        or any(span.flow_l_min for span in profile.spans)
        or inputs.boiling_c <= 50
    ):
        return False
    # The model cools monotonically from boiling_c to 50 C in a 20 C bath.
    hottest = P(inputs.boiling_c) + P("273.15")
    return (P(CONTACT_ARRHENIUS[1]) / hottest).low >= 12


def _integrate_piece(
    law: ExactTemperature,
    start: Interval,
    stop: Interval,
    *,
    flow: Interval,
    evaporation: Interval,
    volume: Interval,
    end_of_profile: bool,
    depletion: Interval | None,
    grid: int,
    budget: WorkBudget,
    tight: bool = False,
) -> _Piece:
    if law.boiling and not flow.high:
        temperature = law.at(start)
        duration = stop - start
        if duration.low < 0:
            raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
        exact = isothermal_bounds(duration, *rate_bounds(temperature), budget)
        if exact is not None:
            return _Piece(
                exact, duration * contact_weight_bounds(temperature), volume, stop
            )
    transition = TransitionBounds()
    elapsed = ZERO
    for first, last in pairwise(_integration_times(law, start, stop)):
        duration = last - first
        if duration.low < 0:
            raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
        cells = max(1, ceil(duration.high * grid))
        if law.boiling and not flow.high:
            cells = min(cells, grid)
        step = duration / P(cells)
        left = first
        node = (
            ImmersionNode.at(law.at(first))
            if law.immersion_exponential and not flow.high
            else None
        )
        for index in range(cells):
            budget.spend()
            right = last if index + 1 == cells else first + step * P(index + 1)
            next_node = ImmersionNode.at(law.at(right)) if node is not None else None
            temperature = (
                Interval(next_node.temperature.low, node.temperature.high)
                if node is not None and next_node is not None
                else law.range(left, right)
            )
            loss = flow
            if evaporation.high and not law.boiling:
                loss += _evaporation_rate(temperature, evaporation)
            remaining = (
                flow * (depletion - right)
                if depletion is not None
                else volume - step * loss
            )
            at_depletion = (
                depletion is not None
                and end_of_profile
                and last is stop
                and index + 1 == cells
            )
            if at_depletion:
                remaining = ZERO
            if flow.high and remaining.low <= 0 and not at_depletion:
                if not end_of_profile:
                    raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
                tail, survival = _terminal(law, left, volume, flow, evaporation)
                temperature = law.range(left, left + tail)
                cell = cell_bounds(tail, *rate_bounds(temperature), survival)
                return _Piece(
                    transition.then(cell),
                    elapsed + tail * contact_weight_bounds(temperature),
                    ZERO,
                    left + tail,
                )
            if not law.boiling and remaining.low <= 0 and not at_depletion:
                raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
            kelvin = temperature + P("273.15")
            if (
                node is not None
                and next_node is not None
                and 0
                < kelvin.low
                <= kelvin.high
                < min(AA_ARRHENIUS[1], IAA_ARRHENIUS[1]) / 2
            ):
                midpoint = ImmersionNode.at(law.at(left + step / P(2)))
                cell, contact = immersion_cell_bounds(
                    step,
                    node,
                    midpoint,
                    next_node,
                    tight=tight,
                    weight_convex=temperature.high <= THETA.low
                    and kelvin.high < CONTACT_ARRHENIUS[1] / 2,
                )
            else:
                survival = survival_bounds(step, flow, volume, remaining)
                cell = cell_bounds(step, *rate_bounds(temperature), survival)
                contact = step * contact_weight_bounds(temperature)
            transition = transition.then(cell)
            elapsed += contact
            node = next_node
            volume, left = remaining, right
    return _Piece(transition, elapsed, volume, stop)


def prepare_hot_kinetic_bounds(
    profile: HotProfile,
    *,
    cells_per_minute: int = 32,
    cell_budget: int | WorkBudget = 100_000,
) -> HotKineticBounds | BoundsFailure:
    """Prepare enclosures once for reusable arbitrary AA and IAA inputs."""
    budget = WorkBudget(cell_budget) if isinstance(cell_budget, int) else cell_budget
    if cells_per_minute <= 0:
        raise ValueError("Invalid kinetic enclosure budget")
    if profile.inputs is None:
        return BoundsFailure.UNCONFIRMED
    try:
        return _prepare(profile, profile.inputs, cells_per_minute, budget)
    except BudgetExhausted:
        return BoundsFailure.BUDGET
    except _CannotEnclose as error:
        return error.reason
    except DecimalException, ZeroDivisionError, OverflowError:
        return BoundsFailure.UNCONFIRMED


def _prepare(
    profile: HotProfile, inputs: HotProfileInputs, grid: int, budget: WorkBudget
) -> HotKineticBounds:
    laws = exact_temperatures(inputs)
    tight = supports_tight_immersion(profile)
    evaporation = P(inputs.evaporation_l_hour) / P(60)
    volume = P(inputs.post_boil_l)
    intervals = []
    actual_end = ZERO
    nominal_end = profile.boundaries[-1]
    terminal_key: float | None = nominal_end
    depletion: Interval | None = None
    unknown_depletion = False
    for span, law in zip(profile.spans, laws, strict=True):
        curve = span.temperature
        times = span_times(profile, span)
        final_span = curve.end == nominal_end
        if final_span:
            unknown_depletion = bool(span.flow_l_min)
            if span.flow_l_min and inputs.evaporation_l_hour == 0:
                empty = Fraction(curve.start) + Fraction(inputs.post_boil_l) / Fraction(
                    FLOW.low
                )
                if empty <= Fraction(law.stop.low):
                    depletion = rational_bounds(empty)
                    law = replace(law, stop=depletion, stop_exact=empty)
                    unknown_depletion = False
                elif empty > Fraction(law.stop.high):
                    unknown_depletion = False
            times, terminal_key = _terminal_keys(
                times,
                inputs.event_minutes,
                law,
                unknown_depletion=unknown_depletion,
            )
        stops = (*times[1:], terminal_key) if final_span else times[1:]
        starts = times if final_span else times[:-1]
        for index, (first, last) in enumerate(zip(starts, stops, strict=True)):
            terminal = final_span and index == len(starts) - 1
            start = law.start if first == curve.start else P(first)
            stop = (
                law.stop
                if last is None or terminal or (not final_span and last == curve.end)
                else P(last)
            )
            piece = _integrate_piece(
                law,
                start,
                stop,
                flow=FLOW if span.flow_l_min else ZERO,
                evaporation=evaporation,
                volume=volume,
                end_of_profile=terminal,
                depletion=depletion,
                grid=grid,
                budget=budget,
                tight=tight,
            )
            intervals.append(
                KineticBounds(first, last, piece.transition, piece.elapsed)
            )
            volume, actual_end = piece.volume, piece.end
    if unknown_depletion:
        if terminal_key is not None and terminal_key in inputs.event_minutes:
            if P(terminal_key) != actual_end:
                raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
        for event in inputs.event_minutes:
            if event > nominal_end and P(event).low <= actual_end.high:
                raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
    suffixes = (
        []
        if terminal_key is None
        else [KineticBounds(terminal_key, terminal_key, TransitionBounds(), ZERO)]
    )
    for interval in reversed(intervals):
        suffixes.append(interval.then(suffixes[-1]) if suffixes else interval)
    return HotKineticBounds(tuple(intervals), tuple(reversed(suffixes)), actual_end)


def _terminal_keys(
    times: tuple[float, ...],
    events: tuple[float, ...],
    law: ExactTemperature,
    *,
    unknown_depletion: bool,
) -> tuple[tuple[float, ...], float | None]:
    start, nominal_end = times[0], times[-1]
    keys = [start]
    terminal_key = nominal_end
    for event in sorted(set(events)):
        if event <= start or (unknown_depletion and event > nominal_end):
            continue
        relation = _compare_event(event, law)
        if relation == 0:
            terminal_key = event
        elif relation < 0:
            keys.append(event)
    if keys[-1] >= terminal_key or (
        terminal_key in events and _compare_event(terminal_key, law) != 0
    ):
        return tuple(keys), None
    return tuple(keys), terminal_key


def _compare_event(event: float, law: ExactTemperature) -> int:
    if law.stop_exact is not None:
        exact = Fraction(event)
        return (exact > law.stop_exact) - (exact < law.stop_exact)
    minute = P(event)
    if minute == law.stop:
        return 0
    if minute.low > law.stop.high:
        return 1
    if minute.high < law.stop.low:
        return -1
    raise _CannotEnclose(BoundsFailure.UNCONFIRMED)
