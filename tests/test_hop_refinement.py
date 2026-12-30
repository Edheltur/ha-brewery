"""Directed brew-day refinement with the projector's resolved inputs."""

from dataclasses import replace
from decimal import Decimal
from math import inf, nan
from unittest import TestCase
from unittest.mock import patch

from custom_components.brewery.documents.hop_refinement import refine_pre_boil_hops
from custom_components.brewery.domain.calculations._smph_ibu_bounds import Enclosure
from custom_components.brewery.domain.calculations._smph_interval import Interval
from custom_components.brewery.domain.calculations._smph_model import WorkBudget
from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    build_hot_profile,
)
from custom_components.brewery.domain.calculations.smph_forecast import (
    BatchForecast,
    ForecastUnavailable,
    forecast_batch,
)
from custom_components.brewery.domain.calculations.smph_kinetics import (
    prepare_hot_kinetics,
)
from custom_components.brewery.domain.calculations.smph_search import (
    Root,
    SearchUnavailable,
    search_closest,
)
from custom_components.brewery.domain.efsm.pre_boil_context import (
    ContextIssue,
    Estimate,
    PreBoilContext,
)
from tests.test_smph_forecast import _HOPS

_MODULE = "custom_components.brewery.domain.calculations.hop_recommendation"
_EARLY = replace(_HOPS, grams=4, alpha=0.0001, beta=0, retention=0.8)
_FIXED = replace(_EARLY, minute=30, grams=2, retention=0.75)
_ACCEPTED = (_EARLY, _FIXED)
_START = PreBoilContext(
    volume_id=None,
    density_id=None,
    ph_id=None,
    pre_boil_volume_l=None,
    pre_boil_sg=None,
    volume_issue=ContextIssue.NO_CONTROL,
    density_issue=ContextIssue.NO_CONTROL,
    post_boil_volume=Estimate(25, "plan"),
    post_boil_density=Estimate(1.06, "plan"),
    post_boil_ph=Estimate(5.25, "default"),
    boil_minutes=60,
    evaporation_l=4,
    boiling_c=100,
    chiller="immersion",
)


def _direct(grams, volume, sg, ph, evaporation=4, *, budget=None):
    profile = build_hot_profile(
        boil_minutes=60,
        post_boil_l=volume,
        evaporation_l_hour=evaporation,
        method=CoolingMethod.IMMERSION,
        event_minutes=(_EARLY.minute, _FIXED.minute),
    )
    return forecast_batch(
        profile,
        prepare_hot_kinetics(profile, budget=budget),
        (replace(_EARLY, grams=grams), _FIXED),
        og=sg,
        post_boil_ph=ph,
    )


def _refine(context, goal, current=(4, 2), **kwargs):
    return refine_pre_boil_hops(
        context, _ACCEPTED, (True, False), current, target_ibu_42=goal, **kwargs
    )


class HopRefinementTest(TestCase):
    def setUp(self):
        self.target = _direct(4, 25, 1.06, 5.25).ibu_42
        self.ph_only = replace(
            _START, ph_id="ph-1", post_boil_ph=Estimate(5.26, "sample")
        )

    def assert_direct_pair(self, result, volume, sg, ph, evaporation=4):
        self.assertIsNone(result.reason)
        self.assertIsInstance(result.root, Root)
        self.assertEqual(result.proposed.grams[1], 2)
        for dose in (result.current, result.proposed):
            self.assertEqual(
                dose.forecast, _direct(dose.grams[0], volume, sg, ph, evaporation)
            )
        unrounded = _direct(4 * result.root.factor, volume, sg, ph, evaporation)
        self.assertAlmostEqual(unrounded.ibu_42, self.target, delta=0.001)

    def test_full_strength_magnum_refinement_certifies_the_unrounded_target(self):
        measured = replace(
            _START,
            post_boil_volume=Estimate(29.33, "balance"),
            post_boil_density=Estimate(1.0677, "balance"),
            evaporation_l=4.26,
        )
        accepted = replace(_HOPS, grams=32.07, alpha=0.13)
        target = 21.9
        result = refine_pre_boil_hops(
            measured, (accepted,), (True,), (32.07,), target_ibu_42=target
        )
        self.assertIsNone(result.reason)
        assert result.root is not None
        assert result.proposed is not None
        self.assertEqual(result.proposed.grams, (31.5,))
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=29.33,
            evaporation_l_hour=4.26,
            method=CoolingMethod.IMMERSION,
            event_minutes=(0,),
        )
        kinetics = prepare_hot_kinetics(profile)
        for grams, expected in (
            (32.07, result.current.forecast),
            (31.5, result.proposed.forecast),
            (32.07 * result.root.factor, None),
        ):
            direct = forecast_batch(
                profile,
                kinetics,
                (replace(accepted, grams=grams),),
                og=1.0677,
                post_boil_ph=5.25,
            )
            assert isinstance(direct, BatchForecast)
            if expected is not None:
                self.assertEqual(direct, expected)
            else:
                self.assertAlmostEqual(direct.ibu_42, target, delta=0.001)

    def test_new_measurements_and_correction_restart_from_accepted_grams(self):
        measured = replace(
            self.ph_only,
            volume_id="v-1",
            density_id="sg-1",
            pre_boil_volume_l=31,
            pre_boil_sg=1.052,
            post_boil_volume=Estimate(27, "balance"),
            post_boil_density=Estimate(1.0596529759891373, "balance"),
        )
        first = _refine(measured, self.target)
        self.assert_direct_pair(first, 27, measured.post_boil_density.value, 5.26)
        changed = replace(
            measured,
            volume_id="v-2",
            density_id="sg-2",
            ph_id="ph-2",
            pre_boil_volume_l=32,
            pre_boil_sg=1.054,
            post_boil_volume=Estimate(28, "balance"),
            post_boil_density=Estimate(1.0616623760824853, "balance"),
            post_boil_ph=Estimate(5.28, "sample"),
        )
        second = _refine(changed, self.target, first.proposed.grams)
        self.assert_direct_pair(second, 28, changed.post_boil_density.value, 5.28)
        self.assertEqual(second.current.grams, first.proposed.grams)
        self.assertNotEqual(second.proposed.grams, first.proposed.grams)
        corrected = _refine(measured, self.target, second.proposed.grams)
        self.assertEqual(corrected.current.grams, second.proposed.grams)
        self.assertEqual(corrected.root, first.root)
        self.assertEqual(corrected.proposed, first.proposed)

    def test_ph_only_expands_past_initial_shell_and_preserves_fixed_portion(self):
        first = _refine(self.ph_only, self.target, (5, 999))
        self.assertEqual(first.current.grams, (5, 2))
        self.assert_direct_pair(first, 25, 1.06, 5.26)
        corrected = replace(self.ph_only, post_boil_ph=Estimate(5.27, "sample"))
        second = _refine(corrected, self.target, first.proposed.grams)
        self.assert_direct_pair(second, 25, 1.06, 5.27)
        self.assertGreater(second.root.factor, 3)
        self.assertNotEqual(second.proposed.grams, first.proposed.grams)

    def test_large_scale_exceeds_the_planning_grams_per_liter_limit(self):
        context = replace(self.ph_only, post_boil_volume=Estimate(12, "balance"))
        target = _direct(20.5, 12, 1.06, 5.26).ibu_42
        result = _refine(context, target)
        self.assertIsNone(result.reason)
        self.assertAlmostEqual(result.root.factor, 5.125, delta=0.001 / 4)
        self.assertEqual(result.proposed.grams, (20.5, 2))
        self.assertGreater(result.proposed.grams[0], 4 + 12)
        self.assertEqual(result.proposed.forecast, _direct(20.5, 12, 1.06, 5.26))

    def test_projected_kettle_fallback_includes_residual_once(self):
        fallback = replace(
            self.ph_only,
            post_boil_volume=Estimate(28, "plan", ContextIssue.UNKNOWN_VOLUME_CHANGE),
            evaporation_l=3.5,
        )
        result = _refine(fallback, self.target)
        self.assertEqual(result.current.forecast, _direct(4, 28, 1.06, 5.26, 3.5))
        self.assertIsNone(result.reason)
        self.assert_direct_pair(result, 28, 1.06, 5.26, 3.5)

    def test_missing_target_control_and_input_keep_proposal_unavailable(self):
        absent = replace(self.ph_only, post_boil_density=Estimate(None, None))
        for context, target, guide in (
            (self.ph_only, None, _direct(4, 25, 1.06, 5.26)),
            (_START, self.target, _direct(4, 25, 1.06, 5.25)),
            (absent, self.target, ForecastUnavailable.MISSING_INPUT),
        ):
            with self.subTest(context=context, target=target):
                result = _refine(context, target)
                self.assertEqual(result.reason.value, "missing_input")
                self.assertIsNone(result.proposed)
                self.assertEqual(result.current.forecast, guide)

    def test_search_budget_preserves_direct_and_is_not_unreachability(self):
        for target in (self.target, 1000):
            result = _refine(self.ph_only, target, budget=3)
            self.assertEqual(result.reason, SearchUnavailable.BUDGET)
            self.assertIsNone(result.proposed)
            self.assertEqual(result.current.forecast, _direct(4, 25, 1.06, 5.26))

    def test_budget_before_direct_forecast_is_reported_on_current_dose(self):
        for limit, preparation_calls in ((1, 0), (len(_ACCEPTED), 1)):
            with (
                self.subTest(kinetic_budget=limit),
                patch(
                    "custom_components.brewery.documents.hop_refinement.prepare_hot_kinetics",
                    wraps=prepare_hot_kinetics,
                ) as prepare,
            ):
                result = _refine(
                    self.ph_only, self.target, (5, 2), kinetic_budget=limit
                )
                self.assertEqual(prepare.call_count, preparation_calls)
                self.assertIs(result.current.forecast, SearchUnavailable.BUDGET)
                self.assertIs(result.reason, SearchUnavailable.BUDGET)
                self.assertEqual(result.current.grams, (5, 2))
                self.assertIsNone(result.proposed)
                self.assertIsNone(result.root)

    def test_common_budget_exhausted_during_search_keeps_current_forecast(self):
        allowance = WorkBudget(12_000)
        direct = _direct(5, 25, 1.06, 5.26, budget=allowance)
        exact_preparation_cost = len(_ACCEPTED) + 12_000 - allowance.remaining
        result = _refine(
            self.ph_only, self.target, (5, 2), kinetic_budget=exact_preparation_cost
        )
        self.assertIs(result.reason, SearchUnavailable.BUDGET)
        self.assertEqual(result.current.grams, (5, 2))
        self.assertEqual(result.current.forecast, direct)
        self.assertIsNone(result.proposed)
        self.assertIsNone(result.root)

    def test_invalid_start_and_current_masses_do_not_produce_a_proposal(self):
        for mass in (None, -1, nan, inf):
            start_reason = (
                SearchUnavailable.MISSING_INPUT
                if mass is None
                else SearchUnavailable.OUTSIDE_MODEL
            )
            current_reason = (
                ForecastUnavailable.MISSING_INPUT
                if mass is None
                else ForecastUnavailable.OUTSIDE_MODEL
            )
            with self.subTest(start_mass=mass):
                result = refine_pre_boil_hops(
                    self.ph_only,
                    (replace(_EARLY, grams=mass), _FIXED),
                    (True, False),
                    (5, 2),
                    target_ibu_42=self.target,
                )
                self.assertIs(result.reason, start_reason)
                self.assertEqual(result.current.forecast, _direct(5, 25, 1.06, 5.26))
                self.assertIsNone(result.proposed)
            with self.subTest(current_mass=mass):
                result = _refine(self.ph_only, self.target, (mass, 2))
                self.assertIs(result.current.forecast, current_reason)
                self.assertIs(result.reason, current_reason)
                self.assertIsNone(result.proposed)

    def test_common_scale_uses_two_start_masses_and_preserves_fixed_portion(self):
        point = Interval.point
        root = Root(1.5, point(1.5), point(0))
        accepted = (_EARLY, replace(_EARLY, grams=6, minute=20), _FIXED)
        with patch(f"{_MODULE}.find_closest_hop_scale", return_value=root) as search:
            result = refine_pre_boil_hops(
                self.ph_only,
                accepted,
                (True, True, False),
                (8, 15, 99),
                target_ibu_42=self.target,
            )
        self.assertEqual(search.call_args.args[1:], (accepted, (True, True, False)))
        self.assertEqual(result.current.grams, (8, 15, 2))
        self.assertEqual(result.proposed.grams, (6, 9, 2))

    def test_refinement_continues_across_rounding_boundary_or_keeps_current(self):
        point = Interval.point
        root_factor = Decimal("1.012501")
        boundary = Decimal("1.0125")
        current = _direct(4, 25, 1.06, 5.26)

        def run(exhaust_after_crossing):
            crossed = []

            def bridge(_profile, rows, selected, **options):
                self.assertEqual(selected, (True, False))
                self.assertEqual(rows[1].grams, 2)
                budget = options["budget"]
                self.assertIsInstance(budget, WorkBudget)

                def enclose(k):
                    slope = (
                        Interval(Decimal("0.8"), Decimal("1.2"))
                        if k.high - k.low > Decimal("0.000001")
                        else point(1)
                    )
                    return Enclosure(k - point(root_factor), slope)

                def accepts(root):
                    decision = options["accepts"](root)
                    if root.bracket.low < boundary <= root.bracket.high:
                        crossed.append(root.bracket)
                        self.assertFalse(decision)
                        if exhaust_after_crossing:
                            budget.spend(budget.remaining)
                    return decision

                return search_closest(
                    enclose,
                    lambda k: k - float(root_factor),
                    target=0,
                    anchor=options["anchor"],
                    upper=options["upper"],
                    expand=options["expand"],
                    scaled_grams=point(4),
                    budget=budget,
                    accepts=accepts,
                )

            with patch(f"{_MODULE}.find_closest_hop_scale", side_effect=bridge):
                result = _refine(self.ph_only, self.target, budget=WorkBudget(100))
            self.assertTrue(crossed)
            self.assertEqual(result.current.forecast, current)
            return result

        accepted = run(False)
        self.assertIsNone(accepted.reason)
        self.assertEqual(accepted.proposed.grams, (4.1, 2))
        self.assertLessEqual(accepted.root.bracket.low, root_factor)
        self.assertGreaterEqual(accepted.root.bracket.high, root_factor)
        rejected = run(True)
        self.assertEqual(rejected.reason, SearchUnavailable.BUDGET)
        self.assertIsNone(rejected.proposed)

    def test_equal_roots_choose_lower_and_uncertain_rounding_is_withheld(self):
        point = Interval.point

        def tied(_profile, _rows, _selected, *, anchor, upper, expand, **_):
            def enclose(k):
                return Enclosure(
                    (k - point(0.5)) * (k - point(1.5)), point(2) * k - point(2)
                )

            return search_closest(
                enclose,
                lambda k: (k - 0.5) * (k - 1.5),
                target=0,
                anchor=anchor,
                upper=upper,
                expand=expand,
                scaled_grams=point(4),
                budget=100,
            )

        with patch(f"{_MODULE}.find_closest_hop_scale", side_effect=tied):
            result = _refine(self.ph_only, self.target, (8, 2))
        self.assertEqual(result.root.factor, 0.5)
        self.assertEqual(result.proposed.grams, (2, 2))

        straddles_rounding = Root(
            1.0125, Interval(Decimal("1.0124"), Decimal("1.0126")), point(0)
        )
        for unavailable in (straddles_rounding, SearchUnavailable.UNCONFIRMED):
            with patch(f"{_MODULE}.find_closest_hop_scale", return_value=unavailable):
                result = _refine(self.ph_only, self.target)
            self.assertEqual(result.reason, SearchUnavailable.UNCONFIRMED)
            self.assertIsNone(result.proposed)
