"""Analytical and independent reference checks for SMPH hot kinetics."""

import unittest
from math import ceil, exp, log, nextafter
from unittest.mock import patch

from custom_components.brewery.domain.calculations import smph_kinetics as kinetics
from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    CoolingSource,
    HotProfile,
    HotSpan,
    TemperatureSample,
    TemperatureSpan,
    build_hot_profile,
)


def _reference(
    profile: HotProfile, start: float, *, step_limit: float = 0.001
) -> tuple[float, ...]:
    # RK4 on AA and IAA concentrations, expressed per initial liter. With
    # zero evaporation the dilution term cancels, including at depletion.
    aa, iaa, withdrawn, time = 1.0, 0.0, 0.0, 0.0
    retained = 1.0
    for span in profile.spans:
        curve = span.temperature
        beginning = max(start, curve.start)
        if beginning >= curve.end:
            continue
        volume = span.volume_l(beginning)
        steps = ceil((curve.end - beginning) / step_limit)
        h = (curve.end - beginning) / steps

        def slope(
            minute: float,
            a: float,
            i: float,
            curve=curve,
            flow=span.flow_l_min,
            volume=volume,
        ) -> tuple[float, ...]:
            kelvin = curve.celsius(min(minute, curve.end)) + 273.15
            produced = 7.9e11 * exp(-11858 / kelvin) * a
            return (
                -produced,
                produced - 4.1e12 * exp(-12994 / kelvin) * i,
                i * flow / volume,
                min(1.0, 2.39e11 * exp(-9773 / kelvin)),
            )

        for step in range(steps):
            t = beginning + step * h
            k1 = slope(t, aa, iaa)
            k2 = slope(t + h / 2, aa + h * k1[0] / 2, iaa + h * k1[1] / 2)
            k3 = slope(t + h / 2, aa + h * k2[0] / 2, iaa + h * k2[1] / 2)
            k4 = slope(t + h, aa + h * k3[0], iaa + h * k3[1])
            da, di, dout, du = (
                h * (a + 2 * b + 2 * c + d) / 6
                for a, b, c, d in zip(k1, k2, k3, k4, strict=True)
            )
            aa += da
            iaa += di
            withdrawn += dout
            time += du
        if span.flow_l_min:
            retained *= span.volume_l(curve.end) / volume
    return aa * retained, iaa * retained, withdrawn, time


class SmphKineticsTest(unittest.TestCase):
    def test_isothermal_equal_and_near_equal_rates(self) -> None:
        for second in (0.02, nextafter(0.02, 0), nextafter(0.02, 1)):
            with self.subTest(second=second):
                result = kinetics.isothermal_transition(0.02, second, 45)
                self.assertAlmostEqual(result.b, 0.9 * exp(-0.9), places=15)
                self.assertAlmostEqual(result.a, exp(-0.9), places=15)
                self.assertAlmostEqual(result.d, exp(-second * 45), places=15)
        result = kinetics.isothermal_transition(0.04, 0.01, 20)
        self.assertAlmostEqual(result.b, 0.04 * (exp(-0.8) - exp(-0.2)) / -0.03)
        self.assertEqual(
            kinetics.isothermal_transition(0.02, 0.01, 0), kinetics.Transition()
        )

    def test_nested_grids_and_reheating_keep_exact_events(self) -> None:
        profile = build_hot_profile(
            boil_minutes=10,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            event_minutes=(2.125, 10.037, 10.037),
            samples=(
                TemperatureSample(11, 90),
                TemperatureSample(12, 101),
                TemperatureSample(14, 50),
            ),
        )
        with patch.object(
            kinetics, "_midpoint_grid", wraps=kinetics._midpoint_grid
        ) as grid:
            result = kinetics.prepare_hot_kinetics(profile)
        self.assertEqual(
            tuple(point.minute for point in result.boundaries), profile.boundaries
        )
        internal = {part.start for part in result.intervals} - set(profile.boundaries)
        self.assertEqual(len(internal), 3)
        for t in internal:
            span = next(
                s for s in profile.spans if s.temperature.start < t < s.temperature.end
            )
            self.assertAlmostEqual(span.temperature.celsius(t), 99.8691218, places=5)
        for coarse, fine in zip(
            grid.call_args_list[::2], grid.call_args_list[1::2], strict=True
        ):
            self.assertEqual(coarse.args[:3], fine.args[:3])
            _, start, end, cells = coarse.args
            self.assertEqual(cells, ceil((end - start) / 0.02))
            self.assertEqual(fine.args[-1], 2 * cells)
        point = result.boundaries[1]
        a, b, withdrawn, u = _reference(profile, point.minute)
        self.assertAlmostEqual(point.to_end.a, a, places=9)
        self.assertAlmostEqual(point.to_end.b, b, places=9)
        self.assertEqual(point.to_end.withdrawn_from_aa, withdrawn)
        self.assertAlmostEqual(point.effective_minutes, u, places=7)

    def test_archive_effective_time_and_ambiguous_g(self) -> None:
        for rate in (0.039964463242111004, log(80 / 60) / 6, 0.03996446316218206):
            with self.subTest(rate=rate):
                end = 25 + log(80 / 30) / rate
                boil = HotSpan(TemperatureSpan(0, 25, lambda _: 100), 25, 0, 0)
                cooling = HotSpan(
                    TemperatureSpan(
                        25, end, lambda t, rate=rate: 20 + 80 * exp(-rate * (t - 25))
                    ),
                    25,
                    0,
                    0,
                )
                profile = HotProfile(
                    (boil, cooling), (0, 25, end), CoolingSource.MODEL, 25, 0, False
                )
                expected = _reference(profile, 0)[3]
                point = kinetics.prepare_hot_kinetics(profile).boundaries[0]
                self.assertAlmostEqual(point.effective_minutes, expected, places=7)
                if rate != log(80 / 60) / 6:
                    self.assertAlmostEqual(point.effective_minutes, 30, delta=1.1e-8)
                    factors = point.gravity_factors(1.116)
                    self.assertIn(1.0, factors)
                    self.assertTrue(any(factor < 1 for factor in factors))

        self.assertEqual(kinetics.gravity_factor(30, 1.116), 1)
        self.assertLess(kinetics.gravity_factor(nextafter(30, 31), 1.116), 1)
        self.assertGreater(
            kinetics.gravity_factor(39.999, 1.116), kinetics.gravity_factor(40, 1.116)
        )
        self.assertEqual(
            kinetics.gravity_factor(40, 1.116), kinetics.gravity_factor(41, 1.116)
        )
        self.assertEqual(kinetics.gravity_factor(45, 1), 1)

    def test_one_pass_depletion_and_convergence(self) -> None:
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=25.678,
            evaporation_l_hour=0,
            method=CoolingMethod.PLATE,
        )
        expected = _reference(profile, 0)[2]
        errors = []
        for step in (0.08, 0.04, 0.02):
            with patch.object(kinetics, "_STEP_MIN", step):
                result = kinetics.prepare_hot_kinetics(profile).boundaries[0].to_end
            self.assertEqual((result.a, result.b, result.d), (0, 0, 0))
            errors.append(abs(result.withdrawn_from_aa - expected))
        self.assertLess(errors[-1], 2e-10)
        self.assertGreater(errors[0], 5 * errors[1])
        self.assertGreater(errors[1], 5 * errors[2])

    def test_partial_withdrawal_freezes_iaa_and_keeps_hot_remainder(self) -> None:
        curve = TemperatureSpan(0, 4.113, lambda t: 100 - 2 * t)
        span = HotSpan(curve, 25, 0, 2.082)
        drained = span.flow_l_min * curve.end
        profile = HotProfile(
            (span,),
            (0, 0.151, curve.end),
            CoolingSource.MODEL,
            25 - drained,
            drained,
            False,
        )
        with patch.object(kinetics, "_rates", return_value=(0.0, 0.07)):
            result = kinetics.prepare_hot_kinetics(profile).boundaries[0].to_end
        remaining = (1 - drained / 25) * exp(-0.07 * curve.end)
        out = 2.082 / 25 * (1 - exp(-0.07 * curve.end)) / 0.07
        self.assertAlmostEqual(result.d, remaining, places=12)
        self.assertAlmostEqual(result.withdrawn_from_iaa, out, places=12)
        self.assertAlmostEqual(result.a, 1 - drained / 25, places=12)

    def test_evaporation_does_not_remove_dissolved_iaa(self) -> None:
        for evaporation in (0, 6):
            with self.subTest(evaporation=evaporation):
                profile = build_hot_profile(
                    boil_minutes=64,
                    post_boil_l=25.678,
                    evaporation_l_hour=evaporation,
                    method=CoolingMethod.COUNTERFLOW,
                )
                with patch.object(kinetics, "_rates", return_value=(0.0, 0.0)):
                    cooling = (
                        kinetics.prepare_hot_kinetics(profile).boundaries[1].to_end
                    )
                self.assertEqual(cooling.d, 0)
                self.assertAlmostEqual(cooling.withdrawn_from_iaa, 1, places=13)
                self.assertEqual(cooling.withdrawn_from_aa, 0)
