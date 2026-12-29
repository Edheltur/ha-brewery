"""Directed controls for the SMPH sugar balance and its numerical consumers."""

from dataclasses import replace
from math import exp
from unittest import TestCase

from custom_components.brewery.domain.calculations._smph_ibu_bounds import (
    prepare_forecast_bounds,
)
from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    TemperatureSample,
    build_hot_profile,
)
from custom_components.brewery.domain.calculations.smph_forecast import (
    BatchForecast,
    forecast_batch,
)
from custom_components.brewery.domain.calculations.smph_kinetic_bounds import (
    HotKineticBounds,
    prepare_hot_kinetic_bounds,
)
from custom_components.brewery.domain.calculations.smph_kinetics import (
    prepare_hot_kinetics,
)
from custom_components.brewery.domain.calculations.smph_search import (
    Root,
    find_closest_hop_scale,
)
from custom_components.brewery.domain.efsm.smph_sugar import dry_sugar, malt_gravity
from tests.test_smph_forecast import _HOPS


class SmphSugarTest(TestCase):
    def test_mass_yield_and_gravity_are_independent(self):
        for name, amount, yield_pct in (
            ("Lactose", {"unit": "kg", "value": 1}, 80),
            ("Sucrose", {"unit": "g", "value": 1000}, 100),
            ("Dextrose", {"unit": "g", "value": 1000}, 90),
        ):
            with self.subTest(name=name):
                sugar = {
                    "name": name,
                    "type": "sugar",
                    "amount": amount,
                    "yield": {"fine_grind": {"unit": "%", "value": yield_pct}},
                }
                dose = dry_sugar(sugar)
                assert dose is not None
                self.assertEqual(dose.liters, 0.63)
                self.assertEqual(dose.extract_kg, yield_pct / 100)
                self.assertIsNone(dry_sugar({**sugar, "yield": {}}))
                self.assertIsNone(
                    dry_sugar({**sugar, "amount": {"unit": "l", "value": 1}})
                )

        # Independent substitution into the SG-to-Plato and mass polynomials.
        def extract(sg):
            plato = 135.997 * sg**3 - 630.272 * sg**2 + 1111.14 * sg - 616.868
            return 30.63 * 0.998203 * sg * plato / 100

        sg = malt_gravity(30.63, 1.071, 1)
        assert sg is not None
        self.assertAlmostEqual(extract(1.071) - extract(sg), 1, places=4)
        self.assertIsNone(malt_gravity(30.63, 1.010, 2))
        self.assertEqual(malt_gravity(30.63, 1.071, 0), 1.071)

    def test_same_time_saturation_volume_and_inverse(self):
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=30.63,
            evaporation_l_hour=3,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(60, 50),),
            event_minutes=(10, 20),
            boil_additions=((20, 0.30), (20, 0.33)),
        )
        self.assertAlmostEqual(profile.spans[0].volume_l(10), 32.5)
        self.assertAlmostEqual(profile.spans[0].volume_l(20), 32.63)
        sg = 1.059
        hops = (replace(_HOPS, minute=10), replace(_HOPS, minute=20))
        kinetics = prepare_hot_kinetics(profile)
        bounded_kinetics = prepare_hot_kinetic_bounds(profile)
        assert isinstance(bounded_kinetics, HotKineticBounds)
        bounds = prepare_forecast_bounds(
            profile, bounded_kinetics, hops, (True, True), og=sg
        )
        assert bounds is not None
        for group, volume in zip(bounds.groups, (32.5, 32.63), strict=True):
            self.assertAlmostEqual(float(group.volume.low), volume)
            self.assertAlmostEqual(float(group.volume.high), volume)
        at_10 = next(
            boundary for boundary in kinetics.boundaries if boundary.minute == 10
        )
        self.assertAlmostEqual(
            at_10.gravity_factors(sg)[0], 1 - 2 * exp(-1 / (4.91 * (sg - 1)))
        )
        actual = forecast_batch(
            profile, kinetics, tuple(replace(hop, grams=15) for hop in hops), og=sg
        )
        assert isinstance(actual, BatchForecast)
        self.assertAlmostEqual(
            actual.malt_ibu, 19 * (sg - 1) * (1 + 1.7348 * 0.5 / 0.70)
        )
        root = find_closest_hop_scale(
            profile,
            hops,
            (True, True),
            og=sg,
            target=actual.ibu_42,
            anchor=1,
            upper=2,
            budget=400,
        )
        self.assertIsInstance(root, Root)
        self.assertAlmostEqual(root.factor, 0.75, places=4)

    def test_cooling_start_dilutes_once_without_changing_hot_gravity(self):
        def calculate(cooling_l):
            profile = build_hot_profile(
                boil_minutes=60,
                post_boil_l=30,
                evaporation_l_hour=0,
                method=CoolingMethod.NONE,
                samples=(TemperatureSample(60, 50),),
                cooling_start_addition_l=cooling_l,
                dilute_malt=bool(cooling_l),
            )
            result = forecast_batch(
                profile,
                prepare_hot_kinetics(profile),
                (_HOPS,),
                og=1.060,
                volume_changes_l=(cooling_l,) if cooling_l else (),
            )
            assert isinstance(result, BatchForecast)
            return result

        before, after = calculate(0), calculate(0.63)
        self.assertAlmostEqual(after.malt_ibu / before.malt_ibu, 30 / 30.63)
        self.assertAlmostEqual(after.ibu_42 / before.ibu_42, 30 / 30.63)
