from decimal import Decimal, localcontext
from unittest import TestCase

from custom_components.brewery.domain.calculations._smph_cell_bounds import (
    cell_bounds,
    survival_bounds,
)
from custom_components.brewery.domain.calculations._smph_interval import Interval


class TestCellBounds(TestCase):
    def test_outward_products_include_all_corners_for_each_sign(self) -> None:
        intervals = (
            Interval(Decimal("-3.481196261242542117233321932513912"), Decimal("-1")),
            Interval(Decimal("-2"), Decimal("0")),
            Interval.point(0),
            Interval(Decimal("0"), Decimal("2")),
            Interval(Decimal("1"), Decimal("2.17974413521451062192105131644256")),
            Interval(Decimal("-2"), Decimal("3")),
        )
        with localcontext() as context:
            context.prec = 80
            for first in intervals:
                for second in intervals:
                    output = first * second
                    for a in (first.low, first.high):
                        for b in (second.low, second.high):
                            self.assertLessEqual(output.low, a * b)
                            self.assertGreaterEqual(output.high, a * b)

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
