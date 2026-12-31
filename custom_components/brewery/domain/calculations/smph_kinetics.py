"""Mass-independent coefficients for hot SMPH kinetics (04, 07 and 09)."""

from dataclasses import dataclass
from itertools import pairwise
from math import ceil, exp, expm1, fsum, log, log1p, ulp
from typing import TYPE_CHECKING

from ._smph_model import (
    AA_ARRHENIUS,
    CONTACT_ARRHENIUS,
    GRAVITY_MAX_SCALE,
    GRAVITY_SCALE_RATE,
    GRAVITY_START,
    IAA_ARRHENIUS,
    Coefficients,
    WorkBudget,
    compose,
)
from .hot_wort_profile import span_times

if TYPE_CHECKING:
    from .hot_wort_profile import HotProfile, HotSpan, TemperatureSpan

_WEIGHT_SCALE, _WEIGHT_ENERGY = CONTACT_ARRHENIUS
_WEIGHT_CAP_C = _WEIGHT_ENERGY / log(_WEIGHT_SCALE) - 273.15
_AA_SCALE, _AA_ENERGY = AA_ARRHENIUS
_IAA_SCALE, _IAA_ENERGY = IAA_ARRHENIUS
_STEP_MIN = 0.02


@dataclass(frozen=True)
class Transition:
    """Map initial AA and IAA masses to remaining masses and withdrawn IAA."""

    a: float = 1.0
    b: float = 0.0
    d: float = 1.0
    withdrawn_from_aa: float = 0.0
    withdrawn_from_iaa: float = 0.0

    def then(self, following: Transition) -> Transition:
        """Compose consecutive transitions, retaining previously withdrawn IAA."""
        return Transition(*compose(self._coefficients(), following._coefficients()))

    def _coefficients(self) -> Coefficients[float]:
        return self.a, self.b, self.d, self.withdrawn_from_aa, self.withdrawn_from_iaa


@dataclass(frozen=True)
class KineticInterval:
    """A reusable transition between two exact profile times."""

    start: float
    end: float
    transition: Transition
    effective_minutes: float
    time_indicator: float


@dataclass(frozen=True)
class KineticsAtBoundary:
    """Transition to the end and effective contact time from one profile boundary."""

    minute: float
    to_end: Transition
    effective_minutes: float
    time_indicator: float

    def gravity_factors(self, og: float) -> tuple[float, ...]:
        """Return nominal G first, then alternatives if the grid suggests ambiguity."""
        u = self.effective_minutes
        nominal = gravity_factor(u, og)
        if og <= 1 or not self.time_indicator:
            return (nominal,)
        low, high = u - self.time_indicator, u + self.time_indicator
        if not (low <= 30 < high or low < 40 < high):
            return (nominal,)
        return tuple(
            dict.fromkeys((nominal, gravity_factor(low, og), gravity_factor(high, og)))
        )


@dataclass(frozen=True)
class HotKinetics:
    """Chronological intervals and reusable suffixes at the original boundaries."""

    intervals: tuple[KineticInterval, ...]
    boundaries: tuple[KineticsAtBoundary, ...]


def isothermal_transition(k1: float, k2: float, minutes: float) -> Transition:
    """Exact chemical transition for nonnegative rates and duration."""
    return Transition(*_chemical_coefficients(k1, k2, minutes))


def _chemical_coefficients(
    k1: float, k2: float, minutes: float
) -> tuple[float, float, float]:
    x, y = k1 * minutes, k2 * minutes
    a, d = exp(-x), exp(-y)
    delta = abs(x - y)
    # Anchor at the slower exponential so expm1 cannot overflow.
    quotient = -expm1(-delta) / delta if delta else 1.0
    return a, x * max(a, d) * quotient, d


def gravity_factor(effective_minutes: float, og: float) -> float:
    """Evaluate G without rounding the effective time at either branch point."""
    if effective_minutes <= GRAVITY_START or og <= 1:
        return 1.0
    scale = min(
        float(GRAVITY_MAX_SCALE),
        1 + float(GRAVITY_SCALE_RATE) * (effective_minutes - GRAVITY_START),
    )
    return 1 - 2 * exp(-1 / (scale * (og - 1)))


def _rates(celsius: float) -> tuple[float, float]:
    kelvin = celsius + 273.15
    return _AA_SCALE * exp(-_AA_ENERGY / kelvin), _IAA_SCALE * exp(
        -_IAA_ENERGY / kelvin
    )


def _weight(celsius: float) -> float:
    if celsius >= _WEIGHT_CAP_C:
        return 1.0
    return min(1.0, _WEIGHT_SCALE * exp(-_WEIGHT_ENERGY / (celsius + 273.15)))


def _weight_crossing(curve: TemperatureSpan, start: float, end: float) -> float | None:
    # Each input span is monotone: a PCHIP segment, an exponential or a plateau.
    first, last = curve.celsius(start), curve.celsius(end)
    if not min(first, last) < _WEIGHT_CAP_C < max(first, last):
        return None
    rising = last > first
    left, right = start, end
    while left < (mid := left + (right - left) / 2) < right:
        if (curve.celsius(mid) < _WEIGHT_CAP_C) == rising:
            left = mid
        else:
            right = mid
    return right if right < end else None


def _withdrawal(flow: float, step: float, before: float, after: float) -> float:
    if after <= 0:
        return 1.0
    decline = before - after
    # Integrate Q/V through a cell with linearized volume. With no evaporation
    # this is exactly Q*step/before, including the last partial cell.
    if decline <= 0:
        return -expm1(-flow * step / before)
    log_ratio = (
        log1p(-decline / before) if decline < before / 2 else log(after / before)
    )
    return -expm1(flow * step / decline * log_ratio)


def _midpoint_grid(
    span: HotSpan, start: float, end: float, cells: int
) -> tuple[Transition, float]:
    curve = span.temperature
    step = (end - start) / cells
    flow = span.flow_l_min
    weights = []
    if not flow:
        a, b, d = 1.0, 0.0, 1.0
        for index in range(cells):
            celsius = curve.celsius(start + (index + 0.5) * step)
            weights.append(_weight(celsius))
            next_a, next_b, next_d = _chemical_coefficients(*_rates(celsius), step)
            a, b, d = next_a * a, next_b * a + next_d * b, next_d * d
        return Transition(a, b, d), step * fsum(weights)

    transition = Transition()
    volume = span.volume_l(start)
    for index in range(cells):
        celsius = curve.celsius(start + (index + 0.5) * step)
        k1, k2 = _rates(celsius)
        weights.append(_weight(celsius))
        boundary = end if index + 1 == cells else start + (index + 1) * step
        remaining = span.volume_l(boundary)
        withdrawn = _withdrawal(flow, step, volume, remaining)
        volume = remaining
        half = isothermal_transition(k1, k2, step / 2)
        cell = isothermal_transition(k1, k2, step)
        retained = 1 - withdrawn
        cell = Transition(
            retained * cell.a,
            retained * cell.b,
            retained * cell.d,
            withdrawn * half.b,
            withdrawn * half.d,
        )
        transition = transition.then(cell)
    return transition, step * fsum(weights)


def _richardson(coarse: float, fine: float) -> float:
    return fine + (fine - coarse) / 3


def _integrate(
    span: HotSpan, start: float, end: float, budget: WorkBudget | None
) -> KineticInterval:
    curve = span.temperature
    duration = end - start
    first, last = curve.celsius(start), curve.celsius(end)
    if first == last and not span.flow_l_min:
        if budget is not None:
            budget.spend()
        transition = isothermal_transition(*_rates(first), duration)
        time = duration * _weight(first)
        return KineticInterval(
            start,
            end,
            transition,
            time,
            8 * ulp(time) if first < _WEIGHT_CAP_C else 0.0,
        )
    cells = ceil(duration / _STEP_MIN)
    if budget is not None:
        budget.spend(3 * cells)
    coarse, time_coarse = _midpoint_grid(span, start, end, cells)
    fine, time_fine = _midpoint_grid(span, start, end, 2 * cells)
    transition = Transition(
        _richardson(coarse.a, fine.a),
        _richardson(coarse.b, fine.b),
        _richardson(coarse.d, fine.d),
        _richardson(coarse.withdrawn_from_aa, fine.withdrawn_from_aa),
        _richardson(coarse.withdrawn_from_iaa, fine.withdrawn_from_iaa),
    )
    if min(first, last) >= _WEIGHT_CAP_C:
        return KineticInterval(start, end, transition, duration, 0.0)
    time = _richardson(time_coarse, time_fine)
    # A branch diagnostic from grid disagreement, not an outward error bound.
    return KineticInterval(
        start, end, transition, time, abs(time - time_fine) + 8 * ulp(time)
    )


def prepare_hot_kinetics(
    profile: HotProfile, *, budget: WorkBudget | None = None
) -> HotKinetics:
    """Integrate once for all AA/IAA inputs at the supplied profile boundaries."""
    intervals = []
    for span in profile.spans:
        curve = span.temperature
        for start, end in pairwise(span_times(profile, span)):
            crossing = _weight_crossing(curve, start, end)
            if crossing is not None:
                intervals.append(_integrate(span, start, crossing, budget))
                start = crossing
            intervals.append(_integrate(span, start, end, budget))

    suffix = Transition()
    times_to_end: list[float] = []
    indicator = 0.0
    boundaries = [KineticsAtBoundary(profile.boundaries[-1], suffix, 0.0, 0.0)]
    original_times = set(profile.boundaries)
    for interval in reversed(intervals):
        suffix = interval.transition.then(suffix)
        times_to_end.append(interval.effective_minutes)
        indicator += interval.time_indicator
        if interval.start in original_times:
            time = fsum(times_to_end)
            boundaries.append(
                KineticsAtBoundary(
                    interval.start,
                    suffix,
                    time,
                    indicator + 8 * ulp(time) if indicator else 0.0,
                )
            )
    return HotKinetics(tuple(intervals), tuple(reversed(boundaries)))
