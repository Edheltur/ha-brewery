"""Preserve the integer semantics of decimal JSON tokens during validation."""

import math


class FractionalToken(float):
    """A fractional literal whose binary64 value rounded to an integer."""

    def is_integer(self) -> bool:
        """Report integrality of the source literal to Draft 2020-12."""
        return False


def parse_finite_float(token: str) -> float:
    """Parse a JSON number that fits in a finite float."""
    value = float(token)
    if not math.isfinite(value):
        raise ValueError(f"non-finite number {token}")
    return value


def _integer_value(token: str) -> int | None:
    mantissa, _, exponent = token.lower().partition("e")
    whole, _, fraction = mantissa.removeprefix("-").partition(".")
    digits = (whole + fraction).lstrip("0")
    if not digits:
        return 0
    significant = digits.rstrip("0")
    exponent_digits = exponent.lstrip("+-").lstrip("0")
    if len(exponent_digits) > len(str(len(token) + 309)):
        # A nonzero value with an exponent this large already passed the
        # finite-float check, so its exponent must be negative.
        return None
    power = int(exponent_digits or "0")
    if exponent.startswith("-"):
        power = -power
    zeros = len(digits) - len(significant) + power - len(fraction)
    if zeros < 0:
        return None
    value = int(significant + "0" * zeros)
    return -value if mantissa.startswith("-") else value


def parse_number(token: str) -> int | float:
    """Parse a finite number while retaining its pre-rounding integrality."""
    rounded = parse_finite_float(token)
    integer = _integer_value(token)
    if integer is not None:
        return integer
    if rounded.is_integer():
        return FractionalToken(rounded)
    return rounded
