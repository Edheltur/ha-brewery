from decimal import Decimal, localcontext
from unittest import TestCase

from custom_components.brewery.domain.calculations._smph_cell_bounds import (
    cell_bounds,
    survival_bounds,
)
from custom_components.brewery.domain.calculations._smph_interval import Interval


class TestCellBounds(TestCase):
    def test_equal_rate_isothermal_composition_contains_analytic_solution(self) -> None:
        rate = Interval.point("0.12")
        cell = cell_bounds(Interval.point(1), rate, rate, Interval.point(1))
        result = cell.then(cell).then(cell)
        with localcontext() as context:
            context.prec = 70
            exposure = Decimal("0.36")
            retained = (-exposure).exp()
            converted = exposure * retained
        assert result.a.low <= retained <= result.a.high
        assert result.d.low <= retained <= result.d.high
        assert result.b.low <= converted <= result.b.high
        assert result.withdrawn_from_aa == Interval.point(0)
        assert result.withdrawn_from_iaa == Interval.point(0)

    def test_one_pass_withdrawal_contains_independent_linear_volume_solution(
        self,
    ) -> None:
        # V(t)=2−t, Q=1, initial IAA=1 and k2=ln(2). At t=1 the
        # surviving mass is 1/4 and the withdrawal integral is 1/(4 ln(2)).
        duration = Interval.point(1)
        flow = Interval.point(1)
        rates = Interval.point(2).ln()
        survival = survival_bounds(duration, flow, Interval.point(2), Interval.point(1))
        bounds = cell_bounds(duration, rates, rates, survival)
        with localcontext() as context:
            context.prec = 70
            withdrawn = Decimal(1) / (4 * Decimal(2).ln())
        assert bounds.d.low <= Decimal("0.25") <= bounds.d.high
        assert (
            bounds.withdrawn_from_iaa.low <= withdrawn <= bounds.withdrawn_from_iaa.high
        )

        terminal = survival_bounds(duration, flow, Interval.point(1), Interval.point(0))
        assert terminal == Interval.point(0)
