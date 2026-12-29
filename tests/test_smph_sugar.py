"""Directed controls for the SMPH sugar balance and its numerical consumers."""

from dataclasses import replace
from decimal import localcontext
from math import exp, log
from unittest import TestCase

from custom_components.brewery.domain.calculations._smph_ibu_bounds import (
    Enclosure,
    prepare_forecast_bounds,
)
from custom_components.brewery.domain.calculations._smph_interval import Interval
from custom_components.brewery.domain.calculations.hop_aging import AcidChoices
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
from custom_components.brewery.domain.calculations.smph_range import (
    FixedHopPortion,
    forecast_ibu_range,
)
from custom_components.brewery.domain.calculations.smph_search import (
    Root,
    find_closest_hop_scale,
)
from custom_components.brewery.domain.efsm.smph_sugar import (
    dry_sugar,
    hot_malt_gravity,
    malt_gravity,
    planned_sugar,
)
from tests.test_smph_forecast import _HOPS
from tests.test_smph_range import _aging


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

    def test_recipe_does_not_infer_sugar_recovery_from_the_mash_charge(self):
        dose = {
            "type": "sugar",
            "amount": {"unit": "kg", "value": 1},
            "timing": {"use": "add_to_mash"},
            "yield": {"fine_grind": {"unit": "%", "value": 100}},
        }
        recipe = {"ingredients": {"fermentable_additions": [dose]}}
        sugar = planned_sugar(recipe, 60)
        assert sugar is not None
        self.assertIsNone(hot_malt_gravity(30, 1.070, sugar))
        dose["amount"]["value"] = 0
        zero = planned_sugar(recipe, 60)
        assert zero is not None
        self.assertEqual(hot_malt_gravity(30, 1.070, zero), 1.070)

    def test_mass_normalization_is_independent_of_decimal_context(self):
        ingredient = {
            "type": "sugar",
            "yield": {"fine_grind": {"unit": "%", "value": 80}},
        }
        with localcontext(prec=2, Emin=-2, Emax=2):
            grams = dry_sugar({**ingredient, "amount": {"unit": "g", "value": 1001}})
            kilograms = dry_sugar(
                {**ingredient, "amount": {"unit": "kg", "value": 1.001}}
            )
            milligrams = dry_sugar(
                {**ingredient, "amount": {"unit": "mg", "value": 1001000}}
            )
        assert kilograms is not None
        self.assertAlmostEqual(kilograms.liters, 0.63063)
        self.assertEqual(grams, kilograms)
        self.assertEqual(milligrams, kilograms)

    def test_mass_normalization_preserves_binary64_range_checks(self):
        ingredient = {
            "type": "sugar",
            "yield": {"fine_grind": {"unit": "%", "value": 80}},
        }
        largest = dry_sugar(
            {**ingredient, "amount": {"unit": "kg", "value": 1.7976931348623157e308}}
        )
        assert largest is not None
        self.assertEqual(largest.liters, 0.63 * 1.7976931348623157e308)
        self.assertIsNone(
            dry_sugar({**ingredient, "amount": {"unit": "g", "value": 5e-324}})
        )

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

    def test_flameout_saturation_uses_volume_after_simultaneous_sugar(self):
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=30,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(60, 50),),
            event_minutes=(59, 60),
            cooling_start_addition_l=0.63,
            dilute_malt=True,
        )
        early = replace(_HOPS, minute=59, grams=30, alpha=0.1, beta=0, reference_loss=0)
        flameout = replace(early, minute=60, grams=60)
        rows = (early, flameout)
        terminal = (0.63,)
        result = forecast_batch(
            profile,
            prepare_hot_kinetics(profile),
            rows,
            og=1.060,
            volume_changes_l=terminal,
        )
        assert isinstance(result, BatchForecast)

        volume = 30.63
        aa = 7.9e11 * exp(-11858 / 373.15)
        iaa = 4.1e12 * exp(-12994 / 373.15)
        previous = 3000 * exp(-aa) / volume
        load = 6000 / volume
        self.assertAlmostEqual(load, 195.886386, places=5)
        linear = 200 - previous
        curvature = -log(1 - 200 / 580) / 200
        assigned = volume * (linear + 380 * (1 - exp(-curvature * (load - linear))))
        self.assertAlmostEqual(result.portions[1].dissolved_aa_mg, assigned)

        ph = 5.25
        one_minute_yield = aa * (exp(-aa) - exp(-iaa)) / (iaa - aa)
        mature = 0.65 + 0.35 * exp(-0.438)
        malt = 19 * 0.060 * (1 + 1.7348 * 0.5 / 0.70) * 30 / volume
        acids = 3000 * one_minute_yield * (0.071 * ph + 0.592)
        acids += 0.9155 * 0.22 * (3000 + assigned) * (1.178506 * ph - 5.776411)
        polyphenols = 90000 * 0.04 * 0.20 * 0.70
        expected = (
            malt
            + (50 / 69.68)
            * (mature * 0.51 * 0.85 * acids + 0.03066 * polyphenols)
            / volume
        )
        self.assertAlmostEqual(result.ibu_42, expected, places=10)
        zero = AcidChoices(0, (), None)
        range_ = forecast_ibu_range(
            profile,
            prepare_hot_kinetics(profile),
            tuple(
                FixedHopPortion("fresh", row.use, row.minute, row.grams, row.form)
                for row in rows
            ),
            {"fresh": replace(_aging(), loss=zero, ba=zero)},
            og=1.060,
            volume_changes_l=terminal,
            as_labeled=True,
        )
        self.assertEqual((range_.covered, range_.total), (1, 1))
        self.assertAlmostEqual(range_.minimum, expected, places=10)
        self.assertAlmostEqual(range_.maximum, expected, places=10)

        kinetics = prepare_hot_kinetic_bounds(profile)
        assert isinstance(kinetics, HotKineticBounds)
        bounds = prepare_forecast_bounds(
            profile,
            kinetics,
            rows,
            (False, True),
            og=1.060,
            volume_changes_l=terminal,
        )
        assert bounds is not None
        self.assertAlmostEqual(float(bounds.groups[1].volume.low), volume)
        self.assertAlmostEqual(float(bounds.groups[1].volume.high), volume)
        enclosed = bounds.enclose(Interval.point(1))
        assert isinstance(enclosed, Enclosure)
        self.assertLessEqual(float(enclosed.ibu.low) - 1e-12, expected)
        self.assertGreaterEqual(float(enclosed.ibu.high) + 1e-12, expected)
        root = find_closest_hop_scale(
            profile,
            rows,
            (False, True),
            og=1.060,
            target=expected,
            volume_changes_l=terminal,
            anchor=0.9,
            upper=2,
            budget=400,
        )
        self.assertIsInstance(root, Root)
        self.assertAlmostEqual(root.factor, 1, places=4)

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
