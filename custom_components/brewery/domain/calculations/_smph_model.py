"""Model constants and triangular composition shared by both SMPH solvers."""

from typing import TYPE_CHECKING

from ._smph_interval import Interval

if TYPE_CHECKING:
    from collections.abc import Callable

AA_ARRHENIUS = (790_000_000_000, 11858)
IAA_ARRHENIUS = (4_100_000_000_000, 12994)
CONTACT_ARRHENIUS = (239_000_000_000, 9773)
SATURATION_LINEAR = 200
SATURATION_LIMIT = 580
IBU_NORMALIZER = "69.68"
GRAVITY_START = 30
GRAVITY_MAX_SCALE = "4.91"
GRAVITY_SCALE_RATE = "0.391"


type Coefficients[T] = tuple[T, T, T, T, T]


def compose[T: (float, Interval)](
    first: Coefficients[T], second: Coefficients[T]
) -> Coefficients[T]:
    """Compose the two-state chemical map with its frozen withdrawn output."""
    a1, b1, d1, withdrawn_a1, withdrawn_i1 = first
    a2, b2, d2, withdrawn_a2, withdrawn_i2 = second
    return (
        a2 * a1,
        b2 * a1 + d2 * b1,
        d2 * d1,
        withdrawn_a1 + withdrawn_a2 * a1 + withdrawn_i2 * b1,
        withdrawn_i1 + withdrawn_i2 * d1,
    )


class BudgetExhausted(Exception):
    """The next operation would exceed the shared budget."""


class WorkBudget:
    """A remaining allowance shared by successive passes."""

    def __init__(
        self, remaining: int, *, checkpoint: Callable[[], None] | None = None
    ) -> None:
        if remaining < 0:
            raise ValueError("Negative SMPH budget")
        self.remaining = remaining
        self.checkpoint = checkpoint

    def spend(self, count: int = 1) -> None:
        """Reserve work before performing it."""
        if self.checkpoint is not None:
            self.checkpoint()
        if count > self.remaining:
            raise BudgetExhausted
        self.remaining -= count
