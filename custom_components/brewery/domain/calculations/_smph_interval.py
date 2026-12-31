"""Outward Decimal arithmetic for the SMPH kinetic bounds."""

from dataclasses import dataclass
from decimal import ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_EVEN, Context, Decimal

_DOWN = Context(prec=34, rounding=ROUND_FLOOR)
_UP = Context(prec=34, rounding=ROUND_CEILING)
_NEAREST = Context(prec=34, rounding=ROUND_HALF_EVEN)


@dataclass(frozen=True, slots=True)
class Interval:
    """Closed interval with Decimal endpoints."""

    low: Decimal
    high: Decimal

    @classmethod
    def point(cls, value: str | float | int | Decimal) -> Interval:
        """Represent a decimal constant or the exact real value of a float."""
        endpoint = Decimal(value)
        return cls(endpoint, endpoint)

    def __add__(self, other: Interval) -> Interval:
        return Interval(_DOWN.add(self.low, other.low), _UP.add(self.high, other.high))

    def __sub__(self, other: Interval) -> Interval:
        return Interval(
            _DOWN.subtract(self.low, other.high), _UP.subtract(self.high, other.low)
        )

    def __mul__(self, other: Interval) -> Interval:
        if self.low >= 0:
            if other.low >= 0:
                return Interval(
                    _DOWN.multiply(self.low, other.low),
                    _UP.multiply(self.high, other.high),
                )
            if other.high <= 0:
                return Interval(
                    _DOWN.multiply(self.high, other.low),
                    _UP.multiply(self.low, other.high),
                )
        elif self.high <= 0:
            if other.low >= 0:
                return Interval(
                    _DOWN.multiply(self.low, other.high),
                    _UP.multiply(self.high, other.low),
                )
            if other.high <= 0:
                return Interval(
                    _DOWN.multiply(self.high, other.high),
                    _UP.multiply(self.low, other.low),
                )
        corners = (
            (self.low, other.low),
            (self.low, other.high),
            (self.high, other.low),
            (self.high, other.high),
        )
        return Interval(
            min(_DOWN.multiply(a, b) for a, b in corners),
            max(_UP.multiply(a, b) for a, b in corners),
        )

    def __truediv__(self, other: Interval) -> Interval:
        if other.low <= 0 <= other.high:
            raise ZeroDivisionError("Interval denominator contains zero")
        return self * Interval(
            _DOWN.divide(Decimal(1), other.high),
            _UP.divide(Decimal(1), other.low),
        )

    def exp(self) -> Interval:
        """Enclose the monotone exponential with correctly rounded Decimal exp."""
        # Decimal exp is correctly rounded to nearest, including subnormal
        # results. Its adjacent context values enclose the exact result.
        lower = _NEAREST.exp(self.low)
        upper = lower if self.low == self.high else _NEAREST.exp(self.high)
        return Interval(max(Decimal(0), _DOWN.next_minus(lower)), _UP.next_plus(upper))

    def ln(self) -> Interval:
        """Enclose the monotone logarithm with correctly rounded Decimal ln."""
        if self.low <= 0:
            raise ValueError("Logarithm interval must be strictly positive")
        lower = _NEAREST.ln(self.low)
        upper = _NEAREST.ln(self.high)
        return Interval(_DOWN.next_minus(lower), _UP.next_plus(upper))
