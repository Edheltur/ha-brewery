"""Bounds for one kinetic cell with a monotone volume and bounded rates."""

import logging
from dataclasses import dataclass

from ._smph_interval import Interval
from ._smph_model import (
    AA_ARRHENIUS,
    CONTACT_ARRHENIUS,
    IAA_ARRHENIUS,
    Coefficients,
    WorkBudget,
    compose,
)

_LOGGER = logging.getLogger(__name__)
_ZERO = Interval.point(0)
_ONE = Interval.point(1)
_KELVIN_OFFSET = Interval.point("273.15")


def _arrhenius(kelvin: Interval, constants: tuple[int, int]) -> Interval:
    scale, energy = constants
    return Interval.point(scale) * (Interval.point(-energy) / kelvin).exp()


def rate_bounds(celsius: Interval) -> tuple[Interval, Interval]:
    """Enclose both monotone reaction rates on a temperature interval."""
    kelvin = celsius + _KELVIN_OFFSET
    return _arrhenius(kelvin, AA_ARRHENIUS), _arrhenius(kelvin, IAA_ARRHENIUS)


def contact_weight_bounds(celsius: Interval) -> Interval:
    """Apply the exact cap on both sides, including a cell crossing its kink."""
    weight = _arrhenius(celsius + _KELVIN_OFFSET, CONTACT_ARRHENIUS)
    return Interval(min(_ONE.low, weight.low), min(_ONE.high, weight.high))


@dataclass(frozen=True, slots=True)
class TransitionBounds:
    """Mass-independent enclosure of retained AA, IAA and withdrawn IAA."""

    a: Interval = _ONE
    b: Interval = _ZERO
    d: Interval = _ONE
    withdrawn_from_aa: Interval = _ZERO
    withdrawn_from_iaa: Interval = _ZERO

    def then(self, following: TransitionBounds) -> TransitionBounds:
        """Compose in chronological order, without reacting withdrawn IAA."""
        return TransitionBounds(
            *map(_fraction, compose(self._coefficients(), following._coefficients()))
        )

    def _coefficients(self) -> Coefficients[Interval]:
        return self.a, self.b, self.d, self.withdrawn_from_aa, self.withdrawn_from_iaa


def _fraction(value: Interval) -> Interval:
    return Interval(max(_ZERO.low, value.low), min(_ONE.high, value.high))


def survival_bounds(
    duration: Interval,
    flow: Interval,
    before: Interval,
    after: Interval,
) -> Interval:
    """Enclose retained solute from the integral of the common withdrawal hazard."""
    if flow.high == 0:
        return _ONE
    if after.high <= 0:
        # At confirmed depletion V(t) <= (Q + E) * (t_empty - t),
        # so the common hazard has divergent integral for positive Q.
        return _ZERO
    # V is nonincreasing, so Q/V(before) and Q/V(after) bound the
    # continuous hazard. If the end may be empty, there is no finite
    # uniform upper bound on the integral.
    exposure = flow * duration
    upper = (_ZERO - exposure / Interval.point(before.high)).exp().high
    if after.low <= 0:
        return Interval(_ZERO.low, upper)
    lower = (_ZERO - exposure / Interval.point(after.low)).exp().low
    return Interval(lower, upper)


def isothermal_bounds(
    duration: Interval, k1: Interval, k2: Interval, budget: WorkBudget
) -> TransitionBounds | None:
    """Enclose the analytic transition at constant temperature without withdrawal."""
    difference = k1 - k2
    if difference.low <= 0 <= difference.high:
        return None
    budget.spend()
    a = (_ZERO - k1 * duration).exp()
    d = (_ZERO - k2 * duration).exp()
    return TransitionBounds(a, _fraction(k1 * (d - a) / difference), d)


def cell_bounds(
    duration: Interval,
    k1: Interval,
    k2: Interval,
    survival: Interval,
) -> TransitionBounds:
    """Enclose the cell by factoring the common removal out of the chemistry."""
    a = (_ZERO - k1 * duration).exp()
    d = (_ZERO - k2 * duration).exp()

    # Bound the chemical integral by constant extremal rates. For either
    # pair of extremal rates the integrand is an exponential of an affine
    # function. Convexity bounds its average by midpoint and trapezoid.
    two = Interval.point(2)
    midpoint = (_ZERO - (k1 + k2) * duration / two).exp()
    trapezoid = (a + d) / two
    b = k1 * duration * Interval(midpoint.low, trapezoid.high)

    # Withdrawal measure is nonnegative with mass 1−survival. A portion
    # leaving inside the cell has reacted for some prefix of that cell.
    removed = _fraction(_ONE - survival)
    prefix_b = _fraction(Interval(_ZERO.low, (k1 * duration).high))
    prefix_d = Interval(d.low, _ONE.high)
    return TransitionBounds(
        _fraction(survival * a),
        _fraction(survival * b),
        _fraction(survival * d),
        _fraction(removed * prefix_b),
        _fraction(removed * prefix_d),
    )


@dataclass(frozen=True, slots=True)
class ImmersionNode:
    """Enclosed temperature, rates, and contact weight at one grid node."""

    temperature: Interval
    k1: Interval
    k2: Interval
    weight: Interval

    @classmethod
    def at(cls, temperature: Interval) -> ImmersionNode:
        return cls(
            temperature, *rate_bounds(temperature), contact_weight_bounds(temperature)
        )


def immersion_cell_bounds(
    duration: Interval,
    left: ImmersionNode,
    middle: ImmersionNode,
    right: ImmersionNode,
    *,
    weight_convex: bool,
    tight: bool = False,
) -> tuple[TransitionBounds, Interval]:
    """Integrate convex Arrhenius rates on a no-withdrawal immersion cell."""
    two = Interval.point(2)

    left_kelvin = left.temperature + _KELVIN_OFFSET
    right_kelvin = right.temperature + _KELVIN_OFFSET
    left_delta = left.temperature - Interval.point(20)
    right_delta = right.temperature - Interval.point(20)

    def integral(
        first: Interval, mid: Interval, last: Interval, energy: int
    ) -> Interval:
        trapezoid = (first + last) / two
        ordinary = duration * Interval(mid.low, trapezoid.high)
        if not tight or right_delta.low <= 0:
            return ordinary
        # The trapezoid for 1/x bounds log(delta_left / delta_right).
        rate_step = (
            (left_delta - right_delta) * (_ONE / left_delta + _ONE / right_delta) / two
        )
        derivative_change = first * left_delta / (
            left_kelvin * left_kelvin
        ) - last * right_delta / (right_kelvin * right_kelvin)
        correction = rate_step * Interval.point(energy) * derivative_change
        hermite = duration * (
            trapezoid
            - Interval(_ZERO.low, max(_ZERO.high, correction.high)) / Interval.point(12)
        )
        simpson = (
            duration * (first + Interval.point(4) * mid + last) / Interval.point(6)
        )
        low, high = max(ordinary.low, hermite.low), min(ordinary.high, simpson.high)
        if low <= high:
            return Interval(low, high)
        _LOGGER.warning("Disjoint SMPH immersion integral bounds for energy %d", energy)
        return ordinary

    aa = integral(left.k1, middle.k1, right.k1, AA_ARRHENIUS[1])
    iaa = integral(left.k2, middle.k2, right.k2, IAA_ARRHENIUS[1])
    a, d = (_ZERO - aa).exp(), (_ZERO - iaa).exp()
    if tight:
        # J is the ordered cross integral of k1(s) and k2(t).
        # With q the endpoint ratio of k2/k1, q*J' <= J <= J'.
        q = right.k2 * left.k1 / (right.k1 * left.k2)
        ordered = aa * iaa * Interval((q / (_ONE + q)).low, (_ONE / two).high)
        decay = ordered * Interval((a * d).low, _ONE.high)
    else:
        k1 = Interval(right.k1.low, left.k1.high)
        k2 = Interval(right.k2.low, left.k2.high)
        decay = duration * duration / two * k1 * k2 * Interval((a * d).low, _ONE.high)
    b = _fraction(_ONE - a - decay)
    elapsed = (
        integral(left.weight, middle.weight, right.weight, CONTACT_ARRHENIUS[1])
        if weight_convex
        else duration * Interval(right.weight.low, left.weight.high)
    )
    return TransitionBounds(a, b, d), elapsed
