"""Exact-law temperature enclosures from the normalized hot profile inputs."""

from collections.abc import Callable
from dataclasses import dataclass, replace
from fractions import Fraction
from itertools import pairwise

from ._smph_interval import Interval
from ._smph_model import CONTACT_ARRHENIUS
from .hot_wort_profile import (
    CoolingMethod,
    HotProfileInputs,
    _pchip_slopes,
    _usable_samples,
)

P = Interval.point
ZERO, ONE, CUTOFF = P(0), P(1), P(50)
FLOW = P("2.082")
# Machin's identity with 30 terms of each alternating arctan series
# gives these bounds (remainder <= 16 / (61 * 5**61) + 4 / (61 * 239**61)).
PI = Interval(
    P("3.14159265358979323846264338327950288").low,
    P("3.14159265358979323846264338327950289").high,
)
THETA = P(CONTACT_ARRHENIUS[1]) / P(CONTACT_ARRHENIUS[0]).ln() - P("273.15")


@dataclass(frozen=True)
class ExactTemperature:
    """One monotone law with enclosing start and stop times."""

    start: Interval
    stop: Interval
    at: Callable[[Interval], Interval]
    boiling: bool = False
    stop_exact: Fraction | None = None
    immersion_exponential: bool = False

    def range(self, first: Interval, last: Interval) -> Interval:
        """Bound a monotone segment by the temperatures at its ends."""
        a, b = self.at(first), self.at(last)
        return Interval(min(a.low, b.low), max(a.high, b.high))


def crossing(curve: ExactTemperature, target: Interval, *, rising: bool) -> Interval:
    """Enclose a bracketed crossing without trusting a rounded residual."""
    left, right = curve.start.low, curve.stop.high

    def side(at: Interval) -> int:
        value = curve.at(at)
        if value.high < target.low:
            return -1 if rising else 1
        if value.low > target.high:
            return 1 if rising else -1
        return 0

    for _ in range(90):
        mid = (P(left) + P(right)) / P(2)
        direction = side(mid)
        if direction < 0:
            left = mid.low
        elif direction > 0:
            right = mid.high
        else:
            # At exact equality (or rounding overlap), quarter points can
            # still certify progress without treating an overlap as a sign.
            lo = (P(left) + mid) / P(2)
            hi = (mid + P(right)) / P(2)
            new_left = lo.low if side(lo) < 0 else left
            new_right = hi.high if side(hi) > 0 else right
            if (new_left, new_right) == (left, right):
                break
            left, right = new_left, new_right
    return Interval(left, right)


def rational_bounds(value: Fraction) -> Interval:
    """Enclose a rational value with outward Decimal arithmetic."""
    return P(value.numerator) / P(value.denominator)


def _measured(
    first: tuple[Fraction, Fraction],
    last: tuple[Fraction, Fraction],
    da: Fraction,
    db: Fraction,
) -> ExactTemperature:
    start, end = P(float(first[0])), P(float(last[0]))
    width = rational_bounds(last[0] - first[0])
    base = rational_bounds(first[1])
    delta = last[1] - first[1]
    a = rational_bounds((last[0] - first[0]) * da / 3)
    b = rational_bounds(delta - (last[0] - first[0]) * db / 3)
    d = rational_bounds(delta)

    def at(minute: Interval) -> Interval:
        t = (minute - start) / width
        u = ONE - t
        return base + t * (P(3) * u * (u * a + t * b) + t * t * d)

    if last[1] < 50 and da == db == delta / (last[0] - first[0]):
        cutoff = first[0] + (last[0] - first[0]) * (50 - first[1]) / delta
        return ExactTemperature(start, rational_bounds(cutoff), at, stop_exact=cutoff)
    result = ExactTemperature(start, end, at, stop_exact=last[0])
    if last[1] < 50:
        result = ExactTemperature(start, crossing(result, CUTOFF, rising=False), at)
    return result


def _exponential(
    start: Interval, initial: Interval, ambient: Interval, rate: Interval
) -> ExactTemperature:
    delta = initial - ambient
    stop = start + (delta / (CUTOFF - ambient)).ln() / rate
    return ExactTemperature(
        start, stop, lambda t: ambient + delta * ((ZERO - rate) * (t - start)).exp()
    )


def exact_temperatures(inputs: HotProfileInputs) -> tuple[ExactTemperature, ...]:
    """Rebuild the specified laws, including unrounded PCHIP coefficients."""
    boil, initial, volume = (
        P(inputs.boil_minutes),
        P(inputs.boiling_c),
        P(inputs.post_boil_l) + P(inputs.cooling_start_addition_l),
    )
    laws = []
    if boil.high:
        laws.append(
            ExactTemperature(
                ZERO,
                boil,
                lambda _: initial,
                boiling=True,
                stop_exact=Fraction(inputs.boil_minutes),
            )
        )

    if inputs.method in (CoolingMethod.COUNTERFLOW, CoolingMethod.PLATE):
        area = PI * P("18.415") * P("18.415")
        rate = P("0.0002925") * area / volume + P("0.0053834")
        laws.append(_exponential(boil, initial, P("46.3"), rate))
        return tuple(laws)

    selected = _usable_samples(inputs.boil_minutes, inputs.boiling_c, inputs.samples)
    points = [(Fraction(t), Fraction(c)) for t, c in selected]
    derivatives = _pchip_slopes(points)
    laws.extend(
        _measured(a, b, da, db)
        for (a, b), (da, db) in zip(
            pairwise(points), pairwise(derivatives), strict=True
        )
    )
    last_time, last_c = selected[-1]
    if last_c > 50:
        rate = P("0.6075") * (P("-0.0704") * volume).exp()
        first = selected[0][1]
        if last_time > inputs.boil_minutes and first > last_c:
            ratio = (P(first) - P(20)) / (P(last_c) - P(20))
            rate = ratio.ln() / (P(last_time) - boil)
        law = _exponential(P(last_time), P(last_c), P(20), rate)
        laws.append(replace(law, immersion_exponential=rate.low > 0))
    return tuple(laws)
