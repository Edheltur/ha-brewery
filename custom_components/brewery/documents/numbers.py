"""Preserve the integer semantics of decimal JSON tokens during validation."""

from ..serialization.strict_json import parse_finite_float  # noqa: TID252


class IntegralToken(int):
    """An exact integer whose source used decimal or exponent notation."""

    rounded: float


class _FractionalToken(float):
    def is_integer(self) -> bool:
        # Draft 2020-12 calls this even when the float rounded to an integer.
        return False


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
    if integer is None:
        return _FractionalToken(rounded)
    result = IntegralToken(integer)
    result.rounded = rounded
    return result
