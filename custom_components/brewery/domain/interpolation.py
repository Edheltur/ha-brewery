"""Linear and bilinear interpolation on finite, strictly increasing axes."""

import itertools
from bisect import bisect_left
from math import isfinite
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Sequence


def _bracket(axis: Sequence[float], point: float) -> tuple[int, int]:
    if not axis or not all(map(isfinite, axis)):
        raise ValueError("Expected a nonempty finite axis")
    if any(left >= right for left, right in itertools.pairwise(axis)):
        raise ValueError("Expected a strictly increasing axis")
    if not isfinite(point) or not axis[0] <= point <= axis[-1]:
        raise ValueError("Expected a finite point within the axis")
    upper = bisect_left(axis, point)
    if point == axis[upper]:
        return upper, upper
    return upper - 1, upper


def _interpolate(
    axis: Sequence[float],
    values: Sequence[float],
    point: float,
    bracket: tuple[int, int],
) -> float:
    lower, upper = bracket
    if lower == upper:
        return values[lower]
    weight = (point - axis[lower]) / (axis[upper] - axis[lower])
    return values[lower] + weight * (values[upper] - values[lower])


def linear(axis: Sequence[float], values: Sequence[float], point: float) -> float:
    """Interpolate values at a point within the axis, including its endpoints."""
    bracket = _bracket(axis, point)
    if len(values) != len(axis) or not all(map(isfinite, values)):
        raise ValueError("Expected a finite value at each axis node")
    return _interpolate(axis, values, point, bracket)


def bilinear(
    x_axis: Sequence[float],
    y_axis: Sequence[float],
    rows: Sequence[Sequence[float]],
    x: float,
    y: float,
) -> float:
    """Interpolate a grid with one row per x and one column per y."""
    x_bracket = _bracket(x_axis, x)
    y_bracket = _bracket(y_axis, y)
    if len(rows) != len(x_axis) or any(
        len(row) != len(y_axis) or not all(map(isfinite, row)) for row in rows
    ):
        raise ValueError("Expected a finite value at each grid node")
    lower, upper = x_bracket
    first = _interpolate(y_axis, rows[lower], y, y_bracket)
    if lower == upper:
        return first
    second = _interpolate(y_axis, rows[upper], y, y_bracket)
    return _interpolate((x_axis[lower], x_axis[upper]), (first, second), x, (0, 1))
