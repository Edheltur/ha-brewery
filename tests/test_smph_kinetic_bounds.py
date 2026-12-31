"""Independent controls for the outward SMPH kinetic enclosures."""

import unittest
from dataclasses import replace
from decimal import Decimal, localcontext
from math import exp, log, nextafter, pi
from unittest.mock import patch

from custom_components.brewery.domain.calculations._smph_interval import Interval
from custom_components.brewery.domain.calculations._smph_model import WorkBudget
from custom_components.brewery.domain.calculations._smph_profile_bounds import (
    _exponential,
    exact_temperatures,
)
from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    TemperatureSample,
    build_hot_profile,
)
from custom_components.brewery.domain.calculations.smph_kinetic_bounds import (
    BoundsFailure,
    HotKineticBounds,
    prepare_hot_kinetic_bounds,
)
from tests.test_smph_kinetics import _reference


def _decimal_gauss_legendre(order):
    # Refine independent Gauss–Legendre nodes in Decimal.
    from numpy.polynomial.legendre import leggauss

    def legendre(x):
        before, value = Decimal(1), x
        for n in range(2, order + 1):
            before, value = (
                value,
                ((2 * n - 1) * x * value - (n - 1) * before) / n,
            )
        derivative = order * (before - x * value) / (1 - x * x)
        return value, derivative

    samples = []
    for seed in leggauss(order)[0]:
        x = Decimal(float(seed))
        for _ in range(8):
            value, derivative = legendre(x)
            x -= value / derivative
        _, derivative = legendre(x)
        samples.append((x, 2 / ((1 - x * x) * derivative**2)))

    def integrate(function, start, end):
        midpoint, radius = (start + end) / 2, (end - start) / 2
        return radius * sum(
            weight * function(midpoint + radius * node) for node, weight in samples
        )

    return integrate


class TestHotKineticBounds(unittest.TestCase):
    def contains(self, bounds: Interval, value: str | float) -> None:
        exact = Decimal(value)
        self.assertLessEqual(bounds.low, exact)
        self.assertGreaterEqual(bounds.high, exact)

    def test_isothermal_boil_uses_one_cell_per_event_interval(self) -> None:
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=25,
            evaporation_l_hour=4,
            method=CoolingMethod.NONE,
            event_minutes=(12.5, 40),
            samples=(TemperatureSample(60, 50),),
        )
        budget = WorkBudget(3)
        result = prepare_hot_kinetic_bounds(profile, cell_budget=budget)
        assert isinstance(result, HotKineticBounds)
        self.assertEqual(budget.remaining, 0)
        self.assertEqual(
            prepare_hot_kinetic_bounds(profile, cell_budget=2), BoundsFailure.BUDGET
        )
        with localcontext() as context:
            context.prec = 85
            kelvin = Decimal("373.15")
            k1 = Decimal("7.9e11") * (-Decimal(11858) / kelvin).exp()
            k2 = Decimal("4.1e12") * (-Decimal(12994) / kelvin).exp()
            contact = min(
                Decimal(1), Decimal("2.39e11") * (-Decimal(9773) / kelvin).exp()
            )
            for segment in (*result.intervals, *result.boundaries[:-1]):
                with self.subTest(start=segment.start, end=segment.end):
                    assert segment.end is not None
                    duration = Decimal(segment.end) - Decimal(segment.start)
                    a, d = (-duration * k1).exp(), (-duration * k2).exp()
                    b = k1 * (d - a) / (k1 - k2)
                    self.contains(segment.transition.a, a)
                    self.contains(segment.transition.b, b)
                    self.contains(segment.transition.d, d)
                    self.contains(segment.effective_minutes, duration * contact)
                    self.assertEqual(
                        segment.transition.withdrawn_from_aa, Interval.point(0)
                    )
                    self.assertEqual(
                        segment.transition.withdrawn_from_iaa, Interval.point(0)
                    )
                    self.assertLess(
                        segment.transition.b.high - segment.transition.b.low,
                        Decimal("1e-29"),
                    )

    def test_archive_u_30_and_40_and_refinement(self) -> None:
        # Archive 54877f2, independently bounded after changing variables to r*t.
        cases = (
            (25, 0.039964463242111004, -1),
            (25, 0.03996446316218206, 1),
            (35, 0.03996446316218206, 1),
        )
        for boil, rate, side in cases:
            with self.subTest(boil=boil, rate=rate):
                with localcontext() as context:
                    context.prec = 70
                    reference = tuple(
                        Decimal(boil) + Decimal(j) / Decimal(rate)
                        for j in (
                            "0.19982231581091110636401491875",
                            "0.19982231581091110636401491876",
                        )
                    )
                threshold = boil + 5
                self.assertTrue(all((u - threshold) * side > 0 for u in reference))
                profile = build_hot_profile(
                    boil_minutes=boil,
                    post_boil_l=25,
                    evaporation_l_hour=0,
                    method=CoolingMethod.IMMERSION,
                    event_minutes=(2.125,),
                )
                assert profile.inputs is not None
                original = exact_temperatures(profile.inputs)
                point = Interval.point
                curve = replace(
                    _exponential(point(boil), point(100), point(20), point(rate)),
                    immersion_exponential=True,
                )
                with patch(
                    "custom_components.brewery.domain.calculations.smph_kinetic_bounds.exact_temperatures",
                    return_value=(original[0], curve),
                ):
                    coarse = prepare_hot_kinetic_bounds(profile, cells_per_minute=8)
                    fine = prepare_hot_kinetic_bounds(profile, cells_per_minute=32)
                assert isinstance(coarse, HotKineticBounds)
                assert isinstance(fine, HotKineticBounds)
                before = coarse.boundaries[0].effective_minutes
                after = fine.boundaries[0].effective_minutes
                for u in reference:
                    self.assertLessEqual(before.low, u)
                    self.assertGreaterEqual(before.high, u)
                    self.assertLessEqual(after.low, u)
                    self.assertGreaterEqual(after.high, u)
                self.assertLess(after.high - after.low, before.high - before.low)
                self.assertEqual(
                    tuple(x.start for x in fine.boundaries), profile.boundaries
                )

    def test_tight_immersion_requires_no_samples_or_withdrawal(self):
        from custom_components.brewery.domain.calculations.smph_search import (
            _support_densities,
        )

        inputs = {
            "boil_minutes": 30,
            "post_boil_l": 25,
            "evaporation_l_hour": 0,
        }
        for method, samples, first in (
            (CoolingMethod.IMMERSION, (), 4),
            (CoolingMethod.IMMERSION, (TemperatureSample(31, 90),), 32),
            (CoolingMethod.PLATE, (), 32),
            (CoolingMethod.COUNTERFLOW, (), 32),
        ):
            with self.subTest(method=method, samples=samples):
                profile = build_hot_profile(**inputs, method=method, samples=samples)
                densities = _support_densities(profile, 32, (128, 512))
                self.assertEqual(
                    densities, (4, 32, 128, 512) if first == 4 else (32, 128, 512)
                )

    def test_immersion_cell_and_fractional_suffix_enclose_direct_decimal_integrals(
        self,
    ):
        from custom_components.brewery.domain.calculations._smph_cell_bounds import (
            ImmersionNode,
            immersion_cell_bounds,
        )

        profile = build_hot_profile(
            boil_minutes=30,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.IMMERSION,
            event_minutes=(30.125,),
        )
        with localcontext() as context:
            context.prec = 65
            rate = Decimal("0.6075") * (-Decimal("0.0704") * 25).exp()
            stop = (Decimal(80) / 30).ln() / rate

            def temperature(t):
                return 20 + 80 * (-rate * t).exp()

            def k1(t):
                return (
                    Decimal("7.9e11")
                    * (-11858 / (temperature(t) + Decimal("273.15"))).exp()
                )

            def k2(t):
                return (
                    Decimal("4.1e12")
                    * (-12994 / (temperature(t) + Decimal("273.15"))).exp()
                )

            def weight(t):
                return (
                    Decimal("2.39e11")
                    * (-9773 / (temperature(t) + Decimal("273.15"))).exp()
                )

            start, end = Decimal("0.125"), Decimal("0.15625")
            point = Interval.point

            def node(time):
                t = temperature(time)
                error = Decimal("1e-58")
                return ImmersionNode.at(Interval(t - error, t + error))

            cell, effective = immersion_cell_bounds(
                point(end - start),
                node(start),
                node((start + end) / 2),
                node(end),
                weight_convex=True,
                tight=True,
            )

            def reference(lo, hi, order):
                integrate = _decimal_gauss_legendre(order)
                return (
                    (-integrate(k1, lo, hi)).exp(),
                    integrate(
                        lambda t: (
                            k1(t) * (-integrate(k1, lo, t) - integrate(k2, t, hi)).exp()
                        ),
                        lo,
                        hi,
                    ),
                    (-integrate(k2, lo, hi)).exp(),
                    integrate(weight, lo, hi),
                )

            enclosures = [(start, end, cell, effective)]
            for density in (4, 32, 128, 512):
                result = prepare_hot_kinetic_bounds(profile, cells_per_minute=density)
                assert isinstance(result, HotKineticBounds)
                suffix = next(
                    bound for bound in result.boundaries if bound.start == 30.125
                )
                enclosures.append(
                    (start, stop, suffix.transition, suffix.effective_minutes)
                )
            for lo, hi in {(start, end), (start, stop)}:
                coarse, fine = reference(lo, hi, 36), reference(lo, hi, 56)
                error = Decimal("1e-40")
                for first, last in zip(coarse, fine, strict=True):
                    self.assertLess(abs(first - last), error)
                for x, y, bounds, minutes in enclosures:
                    if (x, y) != (lo, hi):
                        continue
                    for bound, exact in zip(
                        (bounds.a, bounds.b, bounds.d, minutes), fine, strict=True
                    ):
                        self.contains(bound, exact - error)
                        self.contains(bound, exact + error)

    def test_shared_immersion_nodes_match_independent_recalculation_across_weight_cap(
        self,
    ):
        from custom_components.brewery.domain.calculations import (
            smph_kinetic_bounds as bounds,
        )

        point = Interval.point
        law = replace(
            _exponential(point(0), point(101), point(20), point("0.08")),
            immersion_exponential=True,
        )
        times = {}

        def temperature(time):
            result = law.at(time)
            times[result] = time
            return result

        phases = []
        previous = None
        repeated = 0

        def integrate(recalculate):
            nonlocal previous, repeated
            previous = None
            repeated = 0
            phases.clear()
            cells = WorkBudget(1000)
            original = bounds.immersion_cell_bounds

            def check(duration, left, middle, right, *, weight_convex, tight):
                nonlocal previous, repeated
                phases.append((left.weight, right.weight, weight_convex))
                if previous is left:
                    repeated += 1
                    if recalculate:
                        left = bounds.ImmersionNode.at(
                            temperature(times[left.temperature])
                        )
                previous = right
                return original(
                    duration,
                    left,
                    middle,
                    right,
                    weight_convex=weight_convex,
                    tight=tight,
                )

            with (
                patch.object(bounds, "immersion_cell_bounds", side_effect=check),
                patch.object(
                    bounds.ImmersionNode, "at", wraps=bounds.ImmersionNode.at
                ) as nodes,
            ):
                result = bounds._integrate_piece(
                    replace(law, at=temperature),
                    point(0),
                    point(1),
                    flow=point(0),
                    evaporation=point(0),
                    volume=point(25),
                    end_of_profile=False,
                    depletion=None,
                    grid=32,
                    budget=cells,
                    tight=True,
                )
            return result, cells.remaining, nodes.call_count, repeated, tuple(phases)

        cached = integrate(False)
        independent = integrate(True)
        self.assertEqual(cached[:2], independent[:2])
        self.assertEqual(cached[3:], independent[3:])
        self.assertGreater(cached[3], 0)
        self.assertEqual(independent[2] - cached[2], cached[3])
        self.assertEqual(independent[2], 3 * (1000 - independent[1]))
        self.assertTrue(any(left == right == point(1) for left, right, _ in cached[4]))
        self.assertTrue(
            any(right.high < 1 and convex for _, right, convex in cached[4])
        )
        self.assertTrue(
            any(
                left.high == 1 and right.low < 1 and not convex
                for left, right, convex in cached[4]
            )
        )

    def test_pchip_cutoff_and_reheating_preserve_off_grid_events(self) -> None:
        profile = build_hot_profile(
            boil_minutes=10,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            event_minutes=(2.125, 10.037, 12.21),
            samples=(
                TemperatureSample(11, 90),
                TemperatureSample(12, 101),
                TemperatureSample(14, 48),
            ),
        )
        result = prepare_hot_kinetic_bounds(profile)
        assert isinstance(result, HotKineticBounds)
        self.assertEqual(tuple(x.start for x in result.boundaries), profile.boundaries)
        for suffix in result.boundaries[:-1]:
            a, b, withdrawn, u = _reference(profile, suffix.start)
            self.contains(suffix.transition.a, a)
            self.contains(suffix.transition.b, b)
            self.contains(suffix.transition.withdrawn_from_aa, withdrawn)
            self.contains(suffix.effective_minutes, u)
            # Apply the same coefficients to independent masses.
            for mass in (1, 150):
                self.contains(suffix.transition.b * Interval.point(mass), b * mass)
        with self.subTest("budget exhaustion"):
            self.assertEqual(
                prepare_hot_kinetic_bounds(profile, cell_budget=1), BoundsFailure.BUDGET
            )

    def test_event_at_rounded_cutoff_has_a_positive_suffix(self) -> None:
        event = 0.6666666666666666
        before, after = nextafter(event, 0), nextafter(event, 1)
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(1, 25),),
            event_minutes=(event, before, after, event),
        )
        self.assertEqual(profile.boundaries, (0, before, event))
        result = prepare_hot_kinetic_bounds(profile)
        assert isinstance(result, HotKineticBounds)
        self.assertEqual(
            tuple(bound.start for bound in result.boundaries), (0, before, event)
        )
        suffix = result.boundaries[-1]
        self.assertIsNone(suffix.end)
        with localcontext() as context:
            context.prec = 70
            cutoff = Decimal(2) / 3
            tail = cutoff - Decimal.from_float(event)
        self.assertLessEqual(result.terminal_minutes.low, cutoff)
        self.assertGreaterEqual(result.terminal_minutes.high, cutoff)
        self.assertGreater(suffix.effective_minutes.low, 0)
        self.assertLessEqual(suffix.effective_minutes.high, tail)
        self.assertEqual(suffix, result.intervals[-1])
        self.assertEqual(result.intervals[-2].then(suffix), result.boundaries[-2])

    def test_binary64_half_sample_is_exact_terminal_event(self) -> None:
        event = 0.1
        before, after = nextafter(event, 0), nextafter(event, 1)
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(0.2, 0),),
            event_minutes=(after, event, before, event),
        )
        result = prepare_hot_kinetic_bounds(profile)
        assert isinstance(result, HotKineticBounds)
        self.contains(result.terminal_minutes, event)
        self.assertEqual(
            tuple(bound.start for bound in result.boundaries), (0, before, event)
        )
        self.assertGreater(result.boundaries[-2].effective_minutes.low, 0)
        self.assertEqual(result.boundaries[-1].effective_minutes, Interval.point(0))
        self.assertEqual(result.boundaries[-1].end, event)

    def test_exact_flow_depletion_orders_events(self) -> None:
        event = 0.9765625
        before, after = nextafter(event, 0), nextafter(event, 1)
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=2.033203125,
            evaporation_l_hour=0,
            method=CoolingMethod.PLATE,
            event_minutes=(after, event, before, event),
        )
        result = prepare_hot_kinetic_bounds(profile)
        assert isinstance(result, HotKineticBounds)
        self.contains(result.terminal_minutes, event)
        self.assertEqual(
            tuple(bound.start for bound in result.boundaries), (0, before, event)
        )
        self.assertGreater(result.boundaries[-2].effective_minutes.low, 0)
        self.assertEqual(result.boundaries[-2].transition.a, Interval.point(0))
        self.assertEqual(result.boundaries[-1].effective_minutes, Interval.point(0))
        self.assertEqual(result.boundaries[-1].end, event)
        self.assertEqual(
            result.intervals[0].then(result.intervals[1]), result.boundaries[0]
        )

    def test_binary64_volume_depletes_before_one_minute(self) -> None:
        before = nextafter(1, 0)
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=2.082,
            evaporation_l_hour=0,
            method=CoolingMethod.PLATE,
            event_minutes=(before, 1),
        )
        self.assertIn(1, profile.boundaries)
        result = prepare_hot_kinetic_bounds(profile)
        assert isinstance(result, HotKineticBounds)
        with localcontext() as context:
            context.prec = 70
            cutoff = Decimal.from_float(2.082) / Decimal("2.082")
        self.assertLessEqual(result.terminal_minutes.low, cutoff)
        self.assertGreaterEqual(result.terminal_minutes.high, cutoff)
        self.assertLess(result.terminal_minutes.high, Decimal(1))
        self.assertEqual(tuple(bound.start for bound in result.boundaries), (0, before))
        self.assertGreater(result.boundaries[-1].effective_minutes.low, 0)
        self.assertIsNone(result.boundaries[-1].end)

    def test_event_at_exact_cutoff_shares_terminal_identity(self) -> None:
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(1, 0),),
            event_minutes=(0.5, nextafter(0.5, 0), nextafter(0.5, 1)),
        )
        result = prepare_hot_kinetic_bounds(profile)
        assert isinstance(result, HotKineticBounds)
        self.assertEqual(result.terminal_minutes, Interval.point("0.5"))
        self.assertEqual(
            tuple(item.start for item in result.boundaries), profile.boundaries
        )
        self.assertEqual(result.boundaries[-1].effective_minutes, Interval.point(0))

    def test_uncertain_evaporation_volume_is_distinct_from_cell_budget(self) -> None:
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=1,
            evaporation_l_hour=60,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(2, 50),),
        )
        # Independent integral of the capped exponential along T=100−25t.
        cap = log(3.679294682 / 0.0243) / 0.0502
        capped_time = max(0.0, (100 - cap) / 25)
        remaining = (
            1
            - capped_time
            - (exp(0.0502 * (100 - 25 * capped_time - cap)) - exp(0.0502 * (50 - cap)))
            / (25 * 0.0502)
        )
        self.assertGreater(remaining, 0)
        self.assertEqual(
            prepare_hot_kinetic_bounds(profile, cells_per_minute=1),
            BoundsFailure.UNCONFIRMED,
        )
        self.assertEqual(
            prepare_hot_kinetic_bounds(profile, cells_per_minute=1, cell_budget=1),
            BoundsFailure.BUDGET,
        )
        self.assertIsInstance(prepare_hot_kinetic_bounds(profile), HotKineticBounds)

    def test_overlapping_event_and_cutoff_remain_unconfirmed(self) -> None:
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(1, 0),),
            event_minutes=(0.5,),
        )
        assert profile.inputs is not None
        (law,) = exact_temperatures(profile.inputs)
        uncertain = replace(
            law,
            stop_exact=None,
            stop=Interval(Decimal("0.499999999999"), Decimal("0.500000000001")),
        )
        with patch(
            "custom_components.brewery.domain.calculations.smph_kinetic_bounds.exact_temperatures",
            return_value=(uncertain,),
        ):
            self.assertEqual(
                prepare_hot_kinetic_bounds(profile), BoundsFailure.UNCONFIRMED
            )

    def test_uncertain_flow_volume_before_event_is_unconfirmed(self) -> None:
        settings = {
            "boil_minutes": 64.0,
            "post_boil_l": 25.678,
            "evaporation_l_hour": 4.0,
        }
        base = build_hot_profile(method=CoolingMethod.PLATE, **settings)
        event = base.boundaries[-1] - 0.001
        profile = build_hot_profile(
            method=CoolingMethod.PLATE, event_minutes=(event,), **settings
        )
        self.assertEqual(
            prepare_hot_kinetic_bounds(profile, cells_per_minute=1),
            BoundsFailure.UNCONFIRMED,
        )
        result = prepare_hot_kinetic_bounds(profile)
        assert isinstance(result, HotKineticBounds)
        self.assertGreater(result.terminal_minutes.low, Decimal(event))

    def test_exact_isothermal_gravity_thresholds(self) -> None:
        for minute in (30, 40):
            profile = build_hot_profile(
                boil_minutes=minute,
                post_boil_l=25,
                evaporation_l_hour=0,
                method=CoolingMethod.NONE,
                samples=(TemperatureSample(minute, 50),),
            )
            result = prepare_hot_kinetic_bounds(profile)
            assert isinstance(result, HotKineticBounds)
            self.assertEqual(
                result.boundaries[0].effective_minutes, Interval.point(minute)
            )

    def test_exact_middle_cutoff_and_cutoff_before_depletion(self) -> None:
        measured = build_hot_profile(
            boil_minutes=0,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(4, 0),),
            event_minutes=(1.75,),
        )
        measured_result = prepare_hot_kinetic_bounds(measured)
        assert isinstance(measured_result, HotKineticBounds)
        self.assertEqual(measured_result.boundaries[1].start, 1.75)

        modeled = build_hot_profile(
            boil_minutes=2,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.PLATE,
            boiling_c=50.5,
        )
        self.assertFalse(modeled.depleted)
        result = prepare_hot_kinetic_bounds(modeled)
        assert isinstance(result, HotKineticBounds)
        suffix = result.boundaries[1]
        a, b, withdrawn, u = _reference(modeled, 2)
        self.assertGreater(suffix.transition.a.low, 0)
        self.contains(suffix.transition.a, a)
        self.contains(suffix.transition.b, b)
        self.contains(suffix.transition.withdrawn_from_aa, withdrawn)
        self.contains(suffix.effective_minutes, u)

    def test_one_pass_depletion_with_and_without_evaporation(self) -> None:
        for evaporation in (0, 4):
            with self.subTest(evaporation=evaporation):
                profile = build_hot_profile(
                    boil_minutes=64,
                    post_boil_l=25.678,
                    evaporation_l_hour=evaporation,
                    method=CoolingMethod.COUNTERFLOW,
                    event_minutes=(67.123,),
                )
                self.assertTrue(profile.depleted)
                result = prepare_hot_kinetic_bounds(profile)
                assert isinstance(result, HotKineticBounds)
                suffix = next(item for item in result.boundaries if item.start == 64)
                self.assertEqual(suffix.transition.a, Interval.point(0))
                self.assertEqual(suffix.transition.b, Interval.point(0))
                self.assertEqual(suffix.transition.d, Interval.point(0))
                t, aa, iaa, u = _one_pass_reference(25.678, evaporation)
                if evaporation:
                    self.contains(result.terminal_minutes, 64 + t)
                else:
                    with localcontext() as context:
                        context.prec = 70
                        terminal = Decimal(64) + Decimal.from_float(25.678) / Decimal(
                            "2.082"
                        )
                    self.assertLessEqual(result.terminal_minutes.low, terminal)
                    self.assertGreaterEqual(result.terminal_minutes.high, terminal)
                self.contains(suffix.transition.withdrawn_from_aa, aa)
                self.contains(suffix.transition.withdrawn_from_iaa, iaa)
                self.contains(suffix.effective_minutes, u)


def _one_pass_reference(
    volume: float, evaporation: float
) -> tuple[float, float, float, float]:
    # RK4 in s = ln(V0/V). Then dV/ds = -V, and neither time nor any
    # chemistry/withdrawal equation divides by the approaching zero volume.
    rate = 0.0002925 * pi * (36.83 / 2) ** 2 / volume + 0.0053834
    h = log(1e12) / 16000
    y = (0.0, 1.0, 0.0, 1.0, 0.0, 0.0, 0.0)

    def rhs(s: float, y: tuple[float, ...]) -> tuple[float, ...]:
        t, a, i, initial_i, _, _, _ = y
        c = 46.3 + 53.7 * exp(-rate * t)
        evap = evaporation / 60 * min(1.0, 0.0243 * exp(0.0502 * c) / 3.679294682)
        loss = 2.082 + evap
        dt, q = volume * exp(-s) / loss, 2.082 / loss
        k1 = 7.9e11 * exp(-11858 / (c + 273.15))
        k2 = 4.1e12 * exp(-12994 / (c + 273.15))
        w = min(1.0, 2.39e11 * exp(-9773 / (c + 273.15)))
        return (
            dt,
            -(k1 * dt + q) * a,
            k1 * dt * a - (k2 * dt + q) * i,
            -(k2 * dt + q) * initial_i,
            q * i,
            q * initial_i,
            w * dt,
        )

    for j in range(16000):
        s = j * h
        a = rhs(s, y)
        b = rhs(s + h / 2, tuple(v + h * d / 2 for v, d in zip(y, a, strict=True)))
        c = rhs(s + h / 2, tuple(v + h * d / 2 for v, d in zip(y, b, strict=True)))
        d = rhs(s + h, tuple(v + h * w for v, w in zip(y, c, strict=True)))
        y = tuple(
            v + h * (a1 + 2 * b1 + 2 * c1 + d1) / 6
            for v, a1, b1, c1, d1 in zip(y, a, b, c, d, strict=True)
        )
    return y[0], y[-3], y[-2], y[-1]
