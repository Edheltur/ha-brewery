"""Analytical and boundary cases for the pure SMPH hot wort profile."""

import unittest
from dataclasses import replace
from math import exp, expm1, log, pi

from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    CoolingSource,
    ProfileUnavailable,
    TemperatureSample,
    apply_volume_changes,
    build_hot_profile,
)


class HotWortProfileTest(unittest.TestCase):
    def test_planned_immersion_boils_then_cools_with_exact_event_boundaries(
        self,
    ) -> None:
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=25,
            evaporation_l_hour=3,
            method=CoolingMethod.IMMERSION,
            event_minutes=(15.125, 60, 60, 61.25, 1000),
        )
        boil, cooling = profile.spans
        self.assertEqual(boil.temperature.celsius(15), 100)
        self.assertEqual(boil.volume_l(0), 28)
        self.assertEqual(boil.volume_l(30), 26.5)
        self.assertEqual(boil.volume_l(60), 25)
        self.assertEqual(cooling.volume_l(60), 25)
        self.assertEqual(cooling.flow_l_min, 0)
        self.assertEqual(profile.cooling_source, CoolingSource.MODEL)
        duration = log(80 / 30) / (0.6075 * exp(-0.0704 * 25))
        self.assertAlmostEqual(profile.boundaries[-1], 60 + duration)
        self.assertEqual(profile.boundaries[:-1], (0, 15.125, 60, 61.25))
        self.assertAlmostEqual(cooling.temperature.celsius(profile.boundaries[-1]), 50)
        self.assertLess(profile.end_hot_volume_l, 25)

    def test_one_pass_depletion_and_free_cooling_use_the_original_volume(self) -> None:
        for method in (CoolingMethod.COUNTERFLOW, CoolingMethod.PLATE):
            with self.subTest(method=method):
                profile = build_hot_profile(
                    boil_minutes=30,
                    post_boil_l=25,
                    evaporation_l_hour=0,
                    method=method,
                    samples=(TemperatureSample(31, 10),),
                )
                hot = profile.spans[-1]
                self.assertEqual(hot.flow_l_min, 2.082)
                self.assertEqual(hot.volume_l(31), 25 - 2.082)
                end = 30 + 25 / 2.082
                rate = 0.0002925 * pi * (36.83 / 2) ** 2 / 25 + 0.0053834
                self.assertAlmostEqual(
                    hot.temperature.celsius(31), 46.3 + 53.7 * exp(-rate)
                )
                self.assertAlmostEqual(profile.boundaries[-1], end)
                self.assertGreater(hot.temperature.celsius(profile.boundaries[-1]), 50)
                self.assertEqual(profile.end_hot_volume_l, 0)
                self.assertTrue(profile.depleted)
                self.assertAlmostEqual(profile.transferred_l, 25)

    def test_depletion_caps_transfer_at_wort_available_after_evaporation(self) -> None:
        for evaporation in (0, 6):
            with self.subTest(evaporation=evaporation):
                profile = build_hot_profile(
                    boil_minutes=64,
                    post_boil_l=25.678,
                    evaporation_l_hour=evaporation,
                    method=CoolingMethod.COUNTERFLOW,
                )
                hot = profile.spans[-1]
                end = profile.boundaries[-1]
                available = replace(hot, flow_l_min=0).volume_l(end)
                self.assertTrue(profile.depleted)
                self.assertEqual(profile.end_hot_volume_l, 0)
                self.assertLessEqual(profile.transferred_l, available)
                self.assertAlmostEqual(profile.transferred_l, available, places=12)
                if evaporation:
                    self.assertLess(available, 25.678)
                else:
                    self.assertEqual(profile.transferred_l, 25.678)

    def test_one_pass_counts_evaporation_separately_and_can_end_at_cutoff(self) -> None:
        for volume in (25, 1100):
            with self.subTest(volume=volume):
                profile = build_hot_profile(
                    boil_minutes=0,
                    post_boil_l=volume,
                    evaporation_l_hour=6,
                    method=CoolingMethod.COUNTERFLOW,
                )
                self.assertLess(
                    profile.end_hot_volume_l + profile.transferred_l, volume
                )
                self.assertEqual(profile.depleted, volume == 25)
                if volume == 1100:
                    self.assertGreater(profile.end_hot_volume_l, 0)
                    self.assertAlmostEqual(
                        profile.spans[-1].temperature.celsius(profile.boundaries[-1]),
                        50,
                    )

    def test_unknown_and_no_chiller_plans_do_not_pick_a_model(self) -> None:
        for method in (CoolingMethod.NONE, CoolingMethod.UNKNOWN):
            with self.subTest(method=method), self.assertRaises(ProfileUnavailable):
                build_hot_profile(
                    boil_minutes=60, post_boil_l=25, evaporation_l_hour=3, method=method
                )
        with self.assertRaisesRegex(ProfileUnavailable, "unknown"):
            build_hot_profile(
                boil_minutes=0,
                post_boil_l=25,
                evaporation_l_hour=0,
                method=CoolingMethod.UNKNOWN,
                samples=(TemperatureSample(10, 50),),
            )

    def test_linear_exact_cutoff_and_analytic_evaporation(self) -> None:
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=25,
            evaporation_l_hour=3,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(60, 90), TemperatureSample(80, 50)),
        )
        span = profile.spans[-1]
        self.assertEqual(profile.boundaries, (0, 60, 80))
        self.assertEqual(span.temperature.celsius(65), 80)
        self.assertEqual(profile.cooling_source, CoolingSource.MEASURED)
        rate_at_start = 0.0243 * exp(0.0502 * 90) / 3.679294682
        integrated_rate = rate_at_start * -expm1(-0.0502 * 40) / (0.0502 * 2)
        self.assertAlmostEqual(profile.end_hot_volume_l, 25 - 0.05 * integrated_rate)

    def test_sparse_linear_crossing_keeps_actual_time(self) -> None:
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(60, 20),),
        )
        self.assertAlmostEqual(profile.boundaries[-1], 37.5)
        self.assertAlmostEqual(profile.spans[0].temperature.celsius(20), 220 / 3)

    def test_pchip_crossing_reheat_and_tail_independence(self) -> None:
        samples = (
            TemperatureSample(2, 80),
            TemperatureSample(4, 90),
            TemperatureSample(6, 49.9),
        )
        profiles = [
            build_hot_profile(
                boil_minutes=0,
                post_boil_l=25,
                evaporation_l_hour=0,
                method=CoolingMethod.IMMERSION,
                samples=points,
                event_minutes=(3.125,),
            )
            for points in (
                samples,
                (*samples, TemperatureSample(10, 95), TemperatureSample(2, 75)),
            )
        ]
        first, extended = profiles
        self.assertEqual(first.boundaries, extended.boundaries)
        self.assertEqual(first.boundaries[:-1], (0, 2, 3.125, 4))
        end = first.boundaries[-1]
        self.assertTrue(5.9 < end < 6)
        self.assertAlmostEqual(first.spans[-1].temperature.celsius(end), 50)
        with self.assertRaises(ValueError):
            first.spans[-1].temperature.celsius(6)
        # Uniform widths, both interior derivatives vanish at the extrema.
        self.assertAlmostEqual(first.spans[0].temperature.celsius(1), 85.625)
        self.assertAlmostEqual(first.spans[1].temperature.celsius(3), 85)
        for actual, expected in zip(extended.spans, first.spans, strict=True):
            mid = (expected.temperature.start + expected.temperature.end) / 2
            self.assertEqual(
                actual.temperature.celsius(mid), expected.temperature.celsius(mid)
            )
        self.assertEqual(first.cooling_source, CoolingSource.MEASURED)

    def test_gap_duplicate_and_reversed_time_never_resume_a_measured_curve(
        self,
    ) -> None:
        for break_points in (
            (TemperatureSample(8, None),),
            (TemperatureSample(8, 70), TemperatureSample(8, 65)),
            (TemperatureSample(8, 70), TemperatureSample(7, 65)),
            (TemperatureSample(8, 49.9), TemperatureSample(8, 65)),
            (
                TemperatureSample(8, 70),
                TemperatureSample(10, 95),
                TemperatureSample(8, 65),
            ),
            (
                TemperatureSample(8, 49.9),
                TemperatureSample(10, 95),
                TemperatureSample(8, 65),
            ),
        ):
            with self.subTest(break_points=break_points):
                samples = (
                    TemperatureSample(4, 80),
                    *break_points,
                    TemperatureSample(10, 50),
                )
                with self.assertRaises(ProfileUnavailable):
                    build_hot_profile(
                        boil_minutes=0,
                        post_boil_l=25,
                        evaporation_l_hour=0,
                        method=CoolingMethod.NONE,
                        samples=samples,
                    )
                immersion = build_hot_profile(
                    boil_minutes=0,
                    post_boil_l=25,
                    evaporation_l_hour=0,
                    method=CoolingMethod.IMMERSION,
                    samples=samples,
                )
                self.assertEqual(
                    immersion.cooling_source, CoolingSource.MEASURED_AND_MODEL
                )
                self.assertEqual(immersion.boundaries[1], 4)
                self.assertEqual(
                    immersion.spans[-1].temperature.start,
                    8 if break_points[-1].minute == 7 else 4,
                )
                if immersion.spans[-1].temperature.start == 4:
                    rate = log(80 / 60) / 4
                    self.assertAlmostEqual(immersion.boundaries[-1], 4 + log(2) / rate)

    def test_immersion_continuation_rates(self) -> None:
        for sample_c in (80, 102):
            with self.subTest(sample_c=sample_c):
                profile = build_hot_profile(
                    boil_minutes=0,
                    post_boil_l=25,
                    evaporation_l_hour=0,
                    method=CoolingMethod.IMMERSION,
                    samples=(TemperatureSample(4, sample_c),),
                )
                measured, modeled = profile.spans
                rate = (
                    log(80 / 60) / 4 if sample_c == 80 else 0.6075 * exp(-0.0704 * 25)
                )
                self.assertEqual(measured.temperature.celsius(4), sample_c)
                self.assertAlmostEqual(
                    modeled.temperature.celsius(5), 20 + (sample_c - 20) * exp(-rate)
                )
                self.assertAlmostEqual(
                    profile.boundaries[-1], 4 + log((sample_c - 20) / 30) / rate
                )

    def test_ordered_volume_changes_and_physical_limits(self) -> None:
        loss = apply_volume_changes(25, (-5,))
        self.assertAlmostEqual(loss.retained_fraction / loss.volume_l, 1 / 25)
        loss_then_water = apply_volume_changes(25, (-5, 5))
        water_then_loss = apply_volume_changes(25, (5, -5))
        self.assertEqual(loss_then_water.volume_l, water_then_loss.volume_l)
        self.assertEqual(loss_then_water.retained_fraction, 0.8)
        self.assertEqual(water_then_loss.retained_fraction, 25 / 30)
        for changes in ((-26, 5), (-25,), (float("nan"),)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                apply_volume_changes(25, changes)
        with self.assertRaises(ProfileUnavailable):
            build_hot_profile(
                boil_minutes=0,
                post_boil_l=1,
                evaporation_l_hour=600,
                method=CoolingMethod.NONE,
                samples=(TemperatureSample(60, 50),),
            )

    def test_pchip_weights_derivatives_by_unequal_intervals(self) -> None:
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(
                TemperatureSample(2, 80),
                TemperatureSample(6, 60),
                TemperatureSample(10, 50),
            ),
        )
        self.assertEqual(profile.boundaries, (0, 2, 6, 10))
        self.assertAlmostEqual(profile.spans[0].temperature.celsius(1), 90 - 185 / 156)
