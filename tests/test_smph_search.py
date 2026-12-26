"""Independent root-selection controls and integration with the SMPH forecast."""

import unittest
from dataclasses import replace
from decimal import Decimal
from fractions import Fraction

from custom_components.brewery.domain.calculations._smph_ibu_bounds import (
    Enclosure,
    gravity_bounds,
    prepare_forecast_bounds,
)
from custom_components.brewery.domain.calculations._smph_interval import Interval
from custom_components.brewery.domain.calculations.hot_wort_profile import CoolingMethod
from custom_components.brewery.domain.calculations.smph_forecast import HopForm
from custom_components.brewery.domain.calculations.smph_kinetic_bounds import (
    HotKineticBounds,
    prepare_hot_kinetic_bounds,
)
from custom_components.brewery.domain.calculations.smph_search import (
    Root,
    SearchUnavailable,
    find_closest_hop_scale,
    search_closest,
)
from tests.test_smph_forecast import _HOPS, _kettle

P = Interval.point


class SearchTest(unittest.TestCase):
    def search(self, enclose, nominal, **options):
        inputs = {
            "target": 0.0,
            "anchor": 1.0,
            "upper": 2.0,
            "scaled_grams": P(1),
            "budget": 200,
        }
        inputs.update(options)
        return search_closest(enclose, nominal, **inputs)

    def test_tolerance_is_not_evidence_of_a_root(self):
        tiny = Decimal(1) / 2048
        self.assertEqual(
            self.search(lambda _: Enclosure(P(tiny), P(0)), lambda _: float(tiny)),
            SearchUnavailable.UNREACHABLE,
        )
        self.assertEqual(
            self.search(
                lambda _: Enclosure(Interval(-tiny, tiny), P(0)),
                lambda _: float(tiny),
                budget=2,
            ),
            SearchUnavailable.BUDGET,
        )

    def test_exact_tie(self):
        for orientation in (1, -1):
            with self.subTest(orientation=orientation):

                def enclose(k, orientation=orientation):
                    return Enclosure(
                        (k - P(".75")) * (k - P("1.25")) * P(orientation),
                        (P(2) * k - P(2)) * P(orientation),
                    )

                result = self.search(
                    enclose,
                    lambda k, orientation=orientation: (
                        (k - 0.75) * (k - 1.25) * orientation
                    ),
                )
                assert isinstance(result, Root)
                self.assertEqual(result.factor, 0.75)

    def test_plateau_boundary_and_expansion(self):
        result = self.search(lambda _: Enclosure(P(0), P(0)), lambda _: 0.0)
        assert isinstance(result, Root)
        self.assertEqual(result.factor, 1)
        for root, expand in ((0, False), (2, False), (4, True)):
            result = self.search(
                lambda k, root=root: Enclosure(k - P(root), P(1)),
                lambda k, root=root: k - root,
                expand=expand,
            )
            assert isinstance(result, Root)
            self.assertEqual(result.factor, root)

    def test_tangency_without_sign_evidence_remains_unconfirmed(self):
        result = self.search(
            lambda k: Enclosure((k - P(".75")) * (k - P(".75")), P(2) * k - P("1.5")),
            lambda k: (k - 0.75) ** 2,
        )
        self.assertIn(result, (SearchUnavailable.UNCONFIRMED, SearchUnavailable.BUDGET))

    def test_unresolved_nearer_interval_blocks_farther_root(self):
        def enclose(k):
            if k.low <= 1 <= k.high:
                return None
            return Enclosure(k - P(".5"), P(1))

        result = self.search(enclose, lambda k: k - 0.5)
        self.assertIn(result, (SearchUnavailable.UNCONFIRMED, SearchUnavailable.BUDGET))

    def test_ambiguous_midpoint_preserves_a_monotone_bracket(self):
        spread = Decimal(1) / 2**20
        result = self.search(
            lambda k: Enclosure(k - P(".75") + Interval(-spread, spread), P(1)),
            lambda k: k - 0.75,
        )
        assert isinstance(result, Root)
        self.assertLessEqual(result.bracket.low, Decimal(".75") - spread)
        self.assertGreaterEqual(result.bracket.high, Decimal(".75") + spread)
        self.assertLessEqual(result.bracket.high - result.bracket.low, Decimal(".001"))

    def test_proven_anchor_tangency(self):
        result = self.search(
            lambda k: Enclosure((k - P(1)) * (k - P(1)), P(2) * (k - P(1))),
            lambda k: (k - 1) ** 2,
        )
        assert isinstance(result, Root)
        self.assertEqual(result.factor, 1)

    def test_variable_cooling_refinement_confirms_unrounded_mass(self):
        from custom_components.brewery.domain.calculations.smph_forecast import (
            BatchForecast,
            forecast_batch,
        )
        from custom_components.brewery.domain.calculations.smph_kinetics import (
            prepare_hot_kinetics,
        )

        profile = _kettle()
        forecast = forecast_batch(
            profile, prepare_hot_kinetics(profile), (replace(_HOPS, grams=15),), og=1.05
        )
        assert isinstance(forecast, BatchForecast)
        args = {
            "og": 1.05,
            "target": forecast.ibu_42,
            "anchor": 1,
            "upper": 2,
            "budget": 1500,
        }
        self.assertEqual(
            find_closest_hop_scale(profile, (_HOPS,), (True,), **args),
            SearchUnavailable.UNCONFIRMED,
        )
        result = find_closest_hop_scale(
            profile, (_HOPS,), (True,), cells_per_minute=512, **args
        )
        assert isinstance(result, Root)
        self.assertLessEqual(
            (result.bracket.high - result.bracket.low) * 20, Decimal(".001")
        )
        self.assertLessEqual(abs(result.factor - 0.75) * 20, 0.001)
        self.assertLessEqual(
            max(abs(result.residual.low), abs(result.residual.high)), Decimal(".001")
        )

    def test_group_load_forecast_and_slope_against_exact_added_polyphenols(self):
        profile = _kettle()
        hops = replace(_HOPS, alpha=0, beta=0)
        bounds = prepare_hot_kinetic_bounds(profile)
        assert isinstance(bounds, HotKineticBounds)
        model = prepare_forecast_bounds(profile, bounds, (hops,), (True,), og=1.0)
        assert model is not None
        # Exact model reduces to the polyphenol term.
        slope = (
            Fraction(50)
            / Fraction("69.68")
            * Fraction("0.03066")
            * Fraction("0.0056")
            * 800
        )
        enclosed = model.enclose(Interval(Decimal(0), Decimal(2)))
        assert enclosed is not None
        self.assertLessEqual(enclosed.slope.low, slope)
        self.assertGreaterEqual(enclosed.slope.high, slope)
        self.assertEqual(enclosed.ibu.low, 0)
        target = float(slope) * 0.75
        result = find_closest_hop_scale(
            profile,
            (hops,),
            (True,),
            og=1.0,
            target=target,
            anchor=1,
            upper=2,
            budget=2000,
        )
        assert isinstance(result, Root)
        self.assertLessEqual(abs(result.factor - 0.75) * 20, 0.001)

    def test_gravity_jump_and_cap(self):
        og = P(1.116)
        self.assertEqual(gravity_bounds(P(30), og), P(1))
        ambiguous = gravity_bounds(Interval(Decimal("29.98"), Decimal("30.02")), og)
        self.assertEqual(ambiguous.high, 1)
        self.assertLess(ambiguous.low, Decimal("0.99964"))
        self.assertEqual(gravity_bounds(P(40), og), gravity_bounds(P(50), og))

    def test_saturated_group_against_independent_analytic_derivative(self):
        from math import exp, log

        profile = _kettle(method=CoolingMethod.PLATE)
        kinetics = prepare_hot_kinetic_bounds(profile)
        assert isinstance(kinetics, HotKineticBounds)
        adjustable = replace(_HOPS, grams=100, beta=0, reference_loss=0)
        fixed = replace(adjustable, grams=50, form=HopForm.CONE)
        model = prepare_forecast_bounds(
            profile,
            kinetics,
            (adjustable, fixed),
            (True, False),
            og=1.05,
            post_boil_ph=5.0,
        )
        assert model is not None
        box = model.enclose(Interval(Decimal("0.9"), Decimal("1.1")))
        assert box is not None
        t = kinetics.boundaries[0].transition
        for k in (0.9, 1.0, 1.1):
            # Below saturation H=x; here x=200+400*k and H follows
            # the original exponential law, independent of the recurrence.
            x = 200 + 400 * k
            c = -log(1 - 200 / 580) / 200
            dissolved = 580 * (1 - exp(-c * x))
            dissolved_slope = 580 * c * exp(-c * x) * 400
            scale = 50 / 69.68
            age = 0.65 + 0.35 * exp(-0.073 * 6)
            polyphenols = scale * 0.03066 * 0.0056 / 25
            malt = 19 * 0.05 * (1 + 1.7348 * 0.75 / 0.70)
            # At pH 5 the kettle oAA coefficient is positive; separate
            # the pellet and cone shares and differentiate their quotient.
            fraction = 400 * k / x
            share_slope = 400 * 200 / x**2
            oaa = 0.9155 * 0.51 * (1.178506 * 5 - 5.776411) * 0.85
            iaa = 0.51 * (0.071 * 5 + 0.592) * 0.85
            for reaction in (
                float(t.b.low + t.withdrawn_from_aa.low),
                float(t.b.high + t.withdrawn_from_aa.high),
            ):
                for g in (
                    float(model.groups[0].gravity.low),
                    float(model.groups[0].gravity.high),
                ):
                    coefficient = iaa * reaction + oaa * (0.11 + 0.11 * fraction)
                    ibu = (
                        malt
                        + scale * age * g * dissolved * coefficient
                        + polyphenols * (100000 * k + 50000)
                    )
                    slope = (
                        scale
                        * age
                        * g
                        * (
                            dissolved_slope * coefficient
                            + dissolved * oaa * 0.11 * share_slope
                        )
                        + polyphenols * 100000
                    )
                    self.assertLessEqual(box.ibu.low, ibu)
                    self.assertGreaterEqual(box.ibu.high, ibu)
                    self.assertLessEqual(box.slope.low, slope)
                    self.assertGreaterEqual(box.slope.high, slope)

    def test_archived_near_gravity_profiles_do_not_certify_wide_point(self):
        from math import exp, log
        from unittest.mock import patch

        from custom_components.brewery.domain.calculations._smph_profile_bounds import (
            _exponential,
            exact_temperatures,
        )
        from custom_components.brewery.domain.calculations.hot_wort_profile import (
            TemperatureSpan,
            build_hot_profile,
        )

        for rate in (0.039964463242111004, 0.03996446316218206):
            with self.subTest(rate=rate):
                profile = build_hot_profile(
                    boil_minutes=25,
                    post_boil_l=25,
                    evaporation_l_hour=0,
                    method=CoolingMethod.IMMERSION,
                )
                assert profile.inputs is not None
                boil, _ = exact_temperatures(profile.inputs)
                end = 25 + log(80 / 30) / rate
                cooling = replace(
                    profile.spans[1],
                    temperature=TemperatureSpan(
                        25, end, lambda t, rate=rate: 20 + 80 * exp(-rate * (t - 25))
                    ),
                )
                profile = replace(
                    profile,
                    spans=(profile.spans[0], cooling),
                    boundaries=(0.0, 25.0, end),
                )
                curve = _exponential(P(25), P(100), P(20), P(rate))
                with patch(
                    "custom_components.brewery.domain.calculations.smph_kinetic_bounds.exact_temperatures",
                    return_value=(boil, curve),
                ):
                    kinetics = prepare_hot_kinetic_bounds(profile)
                    assert isinstance(kinetics, HotKineticBounds)
                    time = kinetics.boundaries[0].effective_minutes
                    self.assertLess(time.low, 30)
                    self.assertGreater(time.high, 30)
                    rows = (replace(_HOPS, grams=300, retention=0),)
                    model = prepare_forecast_bounds(
                        profile,
                        kinetics,
                        rows,
                        (True,),
                        og=1.116,
                        post_boil_ph=14,
                    )
                    assert model is not None
                    point = model.enclose(P(1))
                    assert point is not None
                    self.assertGreater(point.ibu.high - point.ibu.low, Decimal(".002"))
                    midpoint = float((point.ibu.high + point.ibu.low) / 2)
                    result = find_closest_hop_scale(
                        profile,
                        rows,
                        (True,),
                        og=1.116,
                        target=midpoint,
                        anchor=1,
                        upper=2,
                        budget=20,
                        post_boil_ph=14,
                    )
                    self.assertEqual(result, SearchUnavailable.BUDGET)

    def test_outside_model_is_distinct_from_unreachable(self):
        from custom_components.brewery.domain.calculations.hot_wort_profile import (
            TemperatureSample,
            build_hot_profile,
        )

        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=25,
            evaporation_l_hour=150,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(61, 50),),
        )
        fixed = replace(_HOPS, grams=10_000)
        late = replace(_HOPS, minute=60)
        result = find_closest_hop_scale(
            profile,
            (fixed, late),
            (False, True),
            og=1.05,
            target=0,
            anchor=1,
            upper=2,
            budget=100,
        )
        self.assertEqual(result, SearchUnavailable.OUTSIDE_MODEL)

    def test_selects_nearest_end_of_a_partial_plateau(self):
        def enclose(k):
            low, high = k.low, k.high
            least = max(0, Decimal(".75") - high, low - Decimal("1.25"))
            most = max(0, Decimal(".75") - low, high - Decimal("1.25"))
            if low == high:
                return Enclosure(P(least), Interval(Decimal(-1), Decimal(1)))
            slope = Interval(
                Decimal(-1 if low < Decimal(".75") else int(low >= Decimal("1.25"))),
                Decimal(1 if high > Decimal("1.25") else -int(high <= Decimal(".75"))),
            )
            return Enclosure(Interval(Decimal(least), Decimal(most)), slope)

        result = self.search(enclose, lambda k: max(0, 0.75 - k, k - 1.25), anchor=1.5)
        assert isinstance(result, Root)
        self.assertEqual(result.factor, 1.25)
