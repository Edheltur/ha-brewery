"""Independent formula controls and whole-batch checks for SMPH 01–20."""

import unittest
from dataclasses import replace
from math import exp, log

from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    CoolingSource,
    HotProfile,
    HotSpan,
    TemperatureSample,
    TemperatureSpan,
    build_hot_profile,
)
from custom_components.brewery.domain.calculations.smph_forecast import (
    BatchForecast,
    Flocculation,
    ForecastUnavailable,
    HopForm,
    HopPortion,
    HopUse,
    PhSource,
    forecast_batch,
)
from custom_components.brewery.domain.calculations.smph_kinetics import (
    prepare_hot_kinetics,
)

_HOPS = HopPortion(HopUse.BOIL, 0, 20, 0.10, 0.0475, 1, 0.35, HopForm.PELLET)


def _kettle(*, evaporation: float = 0, method=CoolingMethod.IMMERSION) -> HotProfile:
    return build_hot_profile(
        boil_minutes=60,
        post_boil_l=25,
        evaporation_l_hour=evaporation,
        method=method,
        event_minutes=(10, 30),
    )


class SmphForecastTest(unittest.TestCase):
    def assert_forecast(
        self, result: BatchForecast | ForecastUnavailable
    ) -> BatchForecast:
        self.assertIsInstance(result, BatchForecast)
        assert isinstance(result, BatchForecast)
        return result

    def test_isothermal_formula_and_independent_tinseth_control(self) -> None:
        # Exact constant-temperature control deliberately isolates the boil.
        profile = HotProfile(
            (HotSpan(TemperatureSpan(0, 60, lambda _: 100), 25, 0, 0, True),),
            (0, 60),
            CoolingSource.MEASURED,
            25,
            0,
            False,
        )
        result = self.assert_forecast(
            forecast_batch(
                profile,
                prepare_hot_kinetics(profile),
                (_HOPS,),
                og=1.05,
                post_boil_ph=5.20,
                pre_boil_ph=6.0,
            )
        )
        self.assertEqual(result.ph_source, PhSource.POST_BOIL)
        aa_rate = 7.9e11 * exp(-11858 / 373.15)
        iaa_rate = 4.1e12 * exp(-12994 / 373.15)
        yield_ratio = (
            aa_rate * (exp(-60 * aa_rate) - exp(-60 * iaa_rate)) / (iaa_rate - aa_rate)
        )
        fermentation_and_age = 0.85 * (0.65 + 0.35 * exp(-0.438))
        common = 0.51 * (1 - 2 * exp(-1 / (4.91 * 0.05))) * fermentation_and_age
        iaa = 80 * yield_ratio * common * (0.071 * 5.2 + 0.592)
        oaa = 80 * 0.22 * common * (1.178506 * 5.2 - 5.776411)
        pp = 800 / 25 * 0.14
        malt = 19 * 0.05 * (1 + 1.7348 * 0.55 / 0.70)
        expected = malt + 50 * (iaa + 0.9155 * oaa + 0.03066 * pp) / 69.68
        self.assertAlmostEqual(result.ibu_42, expected, places=12)
        self.assertAlmostEqual(result.iaa_yield_percent_42 or 0, 100 * iaa / 80)
        self.assertEqual(result.portions[0].oba_mg_l, 0)
        tinseth = 80 * 1.65 * 0.000125**0.05 * (1 - exp(-0.04 * 60)) / 4.15
        self.assertAlmostEqual(tinseth, 18.453126, delta=0.00001)
        self.assertLess(result.ibu_42, tinseth)

    def test_archive_simultaneous_portions_share_saturation(self) -> None:
        profile = _kettle()
        kinetics = prepare_hot_kinetics(profile)
        fresh = replace(_HOPS, grams=37.5)
        aged = replace(_HOPS, grams=75, retention=0.5)
        direct = self.assert_forecast(
            forecast_batch(profile, kinetics, (fresh, aged), og=1.05)
        )
        swapped = self.assert_forecast(
            forecast_batch(profile, kinetics, (aged, fresh), og=1.05)
        )
        self.assertEqual(direct.ibu_42, swapped.ibu_42)
        self.assertEqual(direct.portions, swapped.portions[::-1])
        self.assertAlmostEqual(
            direct.portions[0].dissolved_aa_mg / 25, 136.209, places=3
        )
        self.assertEqual(
            direct.portions[0].dissolved_aa_mg, direct.portions[1].dissolved_aa_mg
        )
        self.assertGreater(direct.portions[1].oaa_mg_l, direct.portions[0].oaa_mg_l)
        self.assertAlmostEqual(
            direct.ibu_42, direct.malt_ibu + sum(p.ibu_42 for p in direct.portions)
        )

    def test_unequal_simultaneous_loads_share_growth_proportionally(self) -> None:
        profile = _kettle()
        kinetics = prepare_hot_kinetics(profile)
        fresh = replace(_HOPS, grams=37.5)
        aged = replace(fresh, retention=0.5)
        result = self.assert_forecast(
            forecast_batch(profile, kinetics, (fresh, aged), og=1.05)
        )
        swapped = self.assert_forecast(
            forecast_batch(profile, kinetics, (aged, fresh), og=1.05)
        )

        # At 25 L the available loads are 150 and 75 mg/L. The sum is
        # above 200 mg/L, so use the published exponential branch for D.
        saturation_rate = -log(1 - 200 / 580) / 200
        dissolved_mg = 25 * 580 * (1 - exp(-saturation_rate * 225))
        first, second = result.portions
        self.assertAlmostEqual(first.dissolved_aa_mg, dissolved_mg * 2 / 3)
        self.assertAlmostEqual(second.dissolved_aa_mg, dissolved_mg / 3)
        self.assertAlmostEqual(
            first.dissolved_aa_mg + second.dissolved_aa_mg, dissolved_mg
        )
        self.assertEqual(result.portions, swapped.portions[::-1])
        self.assertEqual(result.ibu_42, swapped.ibu_42)

    def test_profile_at_cutoff_without_hot_spans_is_outside_model(self) -> None:
        profile = build_hot_profile(
            boil_minutes=0,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(0, 50),),
        )
        self.assertEqual(profile.spans, ())
        self.assertEqual(profile.boundaries, (0,))
        kinetics = prepare_hot_kinetics(profile)
        self.assertEqual(
            forecast_batch(profile, kinetics, (), og=1.05),
            ForecastUnavailable.OUTSIDE_MODEL,
        )

    def test_residual_aa_uses_current_volume_and_inverse_above_200(self) -> None:
        profile = _kettle(evaporation=6)
        kinetics = prepare_hot_kinetics(profile)
        first, later = replace(_HOPS, grams=90), replace(_HOPS, minute=10, grams=60)
        result = self.assert_forecast(
            forecast_batch(profile, kinetics, (first, later), og=1.05)
        )
        c = -log(1 - 200 / 580) / 200
        first_mg = 31 * 580 * (1 - exp(-c * 9000 / 31))
        remaining = first_mg * exp(-10 * 7.9e11 * exp(-11858 / 373.15)) / 30
        self.assertGreater(remaining, 200)
        equivalent = -log(1 - remaining / 580) / c
        expected = 30 * (580 * (1 - exp(-c * (equivalent + 6000 / 30))) - remaining)
        self.assertAlmostEqual(result.portions[1].dissolved_aa_mg, expected, places=10)
        boundary = self.assert_forecast(
            forecast_batch(profile, kinetics, (replace(first, grams=62),), og=1.05)
        )
        self.assertEqual(boundary.portions[0].dissolved_aa_mg, 6200)
        saturated = self.assert_forecast(
            forecast_batch(profile, kinetics, (replace(first, grams=1e6),), og=1.05)
        )
        self.assertEqual(saturated.portions[0].dissolved_aa_mg / 31, 580)
        shrinking = _kettle(evaporation=60)
        self.assertEqual(
            forecast_batch(
                shrinking,
                prepare_hot_kinetics(shrinking),
                (replace(first, grams=1e6), later),
                og=1.05,
            ),
            ForecastUnavailable.OUTSIDE_MODEL,
        )

    def test_zero_aa_preserves_oba_polyphenols_and_malt(self) -> None:
        profile = _kettle()
        kinetics = prepare_hot_kinetics(profile)
        hops = replace(_HOPS, alpha=0, retention=0.5)
        result = self.assert_forecast(
            forecast_batch(
                profile,
                kinetics,
                (hops,),
                og=1.06,
                pre_boil_ph=5.35,
                flocculation=Flocculation.HIGH,
            )
        )
        (contribution,) = result.portions
        self.assertEqual(result.ph_source, PhSource.PRE_BOIL)
        self.assertAlmostEqual(result.ph, 5.25)
        self.assertEqual(contribution.iaa_mg_l, 0)
        self.assertEqual(contribution.oaa_mg_l, 0)
        self.assertIsNone(result.iaa_yield_percent_42)
        age_a = 50 / 69.68 * 0.85 * (20_000 * 0.0475 * 0.07125 * 0.5 / 25) * 0.85 * 0.95
        self.assertAlmostEqual(result.age_a, age_a)
        self.assertAlmostEqual(
            result.age_b, result.malt_ibu + 50 / 69.68 * 0.03066 * 4.48
        )
        self.assertAlmostEqual(result.ibu_at_age(0), result.age_a + result.age_b)
        self.assertEqual(result.ibu_at_age(105), result.ibu_at_age(200))
        self.assertGreater(result.ibu_42, result.ibu_at_age(105))
        empty = self.assert_forecast(forecast_batch(profile, kinetics, (), og=1.06))
        self.assertEqual(empty.ph_source, PhSource.DEFAULT)
        self.assertEqual(empty.ibu_42, empty.malt_ibu)
        self.assertGreater(empty.ibu_42, 0)

    def test_flameout_forms_storage_branch_and_terminal_volumes(self) -> None:
        profile = _kettle()
        kinetics = prepare_hot_kinetics(profile)
        pellet = replace(_HOPS, minute=60)
        cone = replace(pellet, form=HopForm.CONE)
        pellets, cones, stored = (
            self.assert_forecast(forecast_batch(profile, kinetics, (hop,), og=1.05))
            for hop in (pellet, cone, replace(cone, retention=0))
        )
        self.assertGreater(pellets.portions[0].iaa_mg_l, 0)
        self.assertAlmostEqual(
            pellets.portions[0].oaa_mg_l, 2 * cones.portions[0].oaa_mg_l
        )
        self.assertEqual(stored.portions[0].dissolved_aa_mg, 0)
        self.assertGreater(stored.portions[0].oaa_mg_l, pellets.portions[0].oaa_mg_l)
        loss_only, loss_first, water_first = (
            self.assert_forecast(
                forecast_batch(
                    profile, kinetics, (pellet,), og=1.05, volume_changes_l=changes
                )
            )
            for changes in ((-5,), (-5, 5), (5, -5))
        )
        self.assertAlmostEqual(loss_only.age_a, pellets.age_a)
        self.assertAlmostEqual(loss_first.age_a, 0.8 * pellets.age_a)
        self.assertAlmostEqual(water_first.age_a, 25 / 30 * pellets.age_a)

    def test_one_pass_retains_withdrawn_iaa_at_depletion(self) -> None:
        profile = _kettle(method=CoolingMethod.COUNTERFLOW)
        kinetics = prepare_hot_kinetics(profile)
        self.assertTrue(profile.depleted)
        suffix = kinetics.boundaries[0].to_end
        self.assertEqual(suffix.b, 0)
        result = self.assert_forecast(forecast_batch(profile, kinetics, (_HOPS,), og=1))
        expected = 80 * suffix.withdrawn_from_aa * 0.51 * (0.071 * 5.25 + 0.592)
        expected *= 0.85 * (0.65 + 0.35 * exp(-0.438))
        self.assertGreater(expected, 0)
        self.assertAlmostEqual(result.portions[0].iaa_mg_l, expected)

    def test_material_ambiguity_and_incomplete_batches(self) -> None:
        rate = 0.03996446316218206
        end = 25 + log(80 / 30) / rate
        profile = HotProfile(
            (
                HotSpan(TemperatureSpan(0, 25, lambda _: 100), 25, 0, 0, True),
                HotSpan(
                    TemperatureSpan(25, end, lambda t: 20 + 80 * exp(-rate * (t - 25))),
                    25,
                    0,
                    0,
                ),
            ),
            (0, 25, end),
            CoolingSource.MODEL,
            25,
            0,
            False,
        )
        kinetics = prepare_hot_kinetics(profile)
        self.assertEqual(
            forecast_batch(profile, kinetics, (replace(_HOPS, grams=100),), og=1.116),
            ForecastUnavailable.AMBIGUOUS_GRAVITY,
        )
        self.assert_forecast(
            forecast_batch(profile, kinetics, (replace(_HOPS, alpha=0),), og=1.116)
        )
        # With F=0 only storage oAA contributes to gravity sensitivity.
        small = replace(_HOPS, grams=10, retention=0)
        single = self.assert_forecast(
            forecast_batch(profile, kinetics, (small,), og=1.116)
        )
        self.assertAlmostEqual(single.gravity_sensitivity_ibu, 0.00057, delta=0.000005)
        self.assertEqual(
            forecast_batch(profile, kinetics, (small, small), og=1.116),
            ForecastUnavailable.AMBIGUOUS_GRAVITY,
        )
        for use in (HopUse.FIRST_WORT, HopUse.WHIRLPOOL, HopUse.DRY):
            with self.subTest(use=use):
                self.assertEqual(
                    forecast_batch(
                        profile, kinetics, (_HOPS, replace(_HOPS, use=use)), og=1.05
                    ),
                    ForecastUnavailable.UNSUPPORTED_ADDITION,
                )
        self.assertEqual(
            forecast_batch(
                profile, kinetics, (_HOPS, replace(_HOPS, beta=None)), og=1.05
            ),
            ForecastUnavailable.MISSING_INPUT,
        )
        self.assertEqual(
            forecast_batch(
                profile, kinetics, (_HOPS,), og=1.05, volume_changes_l=(-25,)
            ),
            ForecastUnavailable.OUTSIDE_MODEL,
        )
