"""Bounds on the rounded operations of the nominal SMPH forecast."""

from dataclasses import dataclass
from decimal import ROUND_CEILING, ROUND_FLOOR, Context, Decimal
from math import fsum, isfinite
from typing import Self


def saturation_fraction(exposure: float) -> float:
    """Round 1 − exp(−exposure) to nearest binary64, including cancellation."""
    if exposure == 0:
        return 0.0
    if exposure >= 54:
        # e > 2, so exp(-54) < 2**-54, the half-ulp below one.
        return 1.0
    argument = Decimal.from_float(-exposure)
    precision = 34 + max(0, -argument.adjusted())
    while True:
        down = Context(prec=precision, rounding=ROUND_FLOOR)
        up = Context(prec=precision, rounding=ROUND_CEILING)
        # Decimal.exp rounds to nearest. Neighbors enclose the exact value.
        exp_value = down.exp(argument)
        low = float(down.subtract(Decimal(1), up.next_plus(exp_value)))
        high = float(up.subtract(Decimal(1), down.next_minus(exp_value)))
        if low == high:
            return low
        # For a nonzero binary64 argument the real result is transcendental,
        # so it cannot coincide with a binary64 rounding midpoint.
        precision *= 2


@dataclass(frozen=True, slots=True)
class Binary64:
    """A closed range of finite binary64 values."""

    low: float
    high: float

    def __post_init__(self) -> None:
        if not (isfinite(self.low) and isfinite(self.high)):
            raise OverflowError("SMPH binary64 operation may overflow")

    @classmethod
    def point(cls, value: float) -> Self:
        """Represent one machine value exactly."""
        return cls(value, value)

    def __add__(self, value: float | Binary64) -> Binary64:
        other = value if isinstance(value, Binary64) else Binary64.point(value)
        return Binary64(self.low + other.low, self.high + other.high)

    __radd__ = __add__

    def __sub__(self, other: Binary64) -> Binary64:
        return Binary64(self.low - other.high, self.high - other.low)

    def __mul__(self, value: float | Binary64) -> Binary64:
        other = value if isinstance(value, Binary64) else Binary64.point(value)
        ends = tuple(
            a * b for a in (self.low, self.high) for b in (other.low, other.high)
        )
        return Binary64(min(ends), max(ends))

    __rmul__ = __mul__

    def __truediv__(self, value: float | Binary64) -> Binary64:
        other = value if isinstance(value, Binary64) else Binary64.point(value)
        if other.low <= 0 <= other.high:
            raise ZeroDivisionError("SMPH binary64 denominator may be zero")
        ends = tuple(
            a / b for a in (self.low, self.high) for b in (other.low, other.high)
        )
        return Binary64(min(ends), max(ends))

    def maximum(self, other: Binary64) -> Binary64:
        """Enclose the machine maximum."""
        return Binary64(max(self.low, other.low), max(self.high, other.high))

    @classmethod
    def sum(cls, values: list[Binary64]) -> Self:
        """Use the same rounded, accurate sum as the nominal forecast."""
        if any(x.low < 0 for x in values) and any(x.high > 0 for x in values):
            # fsum can overflow a partial even if later terms cancel.
            fsum(max(0.0, x.high) for x in values)
            fsum(min(0.0, x.low) for x in values)
        return cls(fsum(x.low for x in values), fsum(x.high for x in values))
