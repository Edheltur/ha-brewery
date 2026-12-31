"""Planning controls for the scaled recipe, base columns and manual doses."""

import unittest
from dataclasses import replace
from datetime import date, timedelta
from decimal import Decimal
from fractions import Fraction
from math import inf, nextafter
from unittest.mock import patch

from custom_components.brewery.adapters.hop_calculation import _recommendation
from custom_components.brewery.domain.calculations._smph_ibu_bounds import Enclosure
from custom_components.brewery.domain.calculations._smph_interval import Interval
from custom_components.brewery.domain.calculations._smph_model import WorkBudget
from custom_components.brewery.domain.calculations.hop_aging import (
    AgingEstimate,
    CatalogRange,
    PackageDates,
    Packaging,
    StorageConditions,
    estimate_aging,
)
from custom_components.brewery.domain.calculations.hop_recommendation import (
    AgingDirection,
    Column,
    Dose,
    PackageChemistry,
    PlanningForecast,
    Recommendation,
    _direction,
    _Dosing,
    _Scale,
    recommend_hop_doses,
)
from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    build_hot_profile,
)
from custom_components.brewery.domain.calculations.smph_forecast import (
    BatchForecast,
    ForecastUnavailable,
    HopUse,
)
from custom_components.brewery.domain.calculations.smph_kinetics import (
    prepare_hot_kinetics,
)
from custom_components.brewery.domain.calculations.smph_search import (
    Root,
    SearchUnavailable,
    _Search,
    search_closest,
)
from tests.test_smph_forecast import _HOPS

_MODULE = "custom_components.brewery.domain.calculations.hop_recommendation"
_PACKAGE = PackageChemistry(0.1, 0.0475, 0.35, 1, _HOPS.form)


class HopRecommendationSelectionTest(unittest.TestCase):
    def test_selects_only_a_supported_basis(self):
        unknown = ForecastUnavailable.MISSING_INPUT
        dose = Dose((20.0, 0.0), unknown)
        label = Column(1, dose, unknown)
        result = Recommendation(None, unknown, (True, False), 45, dose, label)
        cases = (
            (AgingDirection.INCREASE, label, "aged"),
            (AgingDirection.DECREASE, label, "aged"),
            (AgingDirection.NEUTRAL, label, "label"),
            (None, replace(label, reason=unknown), "label"),
            (None, replace(label, reason=SearchUnavailable.UNCONFIRMED), "label"),
            (None, replace(label, reason=SearchUnavailable.BUDGET), None),
            (None, replace(label, reason=SearchUnavailable.OUTSIDE_MODEL), None),
            (
                AgingDirection.NEUTRAL,
                replace(label, reason=SearchUnavailable.UNREACHABLE),
                None,
            ),
            (
                AgingDirection.INCREASE,
                replace(
                    label, reason=SearchUnavailable.UNREACHABLE, improved_at_limit=True
                ),
                "aged",
            ),
            (None, None, None),
        )
        for direction, aged, expected in cases:
            with self.subTest(direction=direction, aged=aged):
                self.assertEqual(
                    replace(result, aged=aged, direction=direction).preferred_basis,
                    expected,
                )

        rejected = replace(label, reason=SearchUnavailable.UNREACHABLE)
        self.assertIsNone(
            replace(result, label=rejected, aged=rejected).preferred_basis
        )


def _root(k, bounds=None):
    bracket = Interval.point(k) if bounds is None else Interval(*bounds)
    return Root(k, bracket, Interval.point(0))


class HopRecommendationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.PLATE,
            event_minutes=(10, 30),
        )
        cls.context = PlanningForecast(profile, prepare_hot_kinetics(profile), 1.05)

    def recommend(self, recipe, packages=None, **options):
        return recommend_hop_doses(
            self.context,
            recipe,
            packages or (_PACKAGE,) * len(recipe),
            budget=200,
            **options,
        )

    def test_serialized_recommendation_status_and_basis(self):
        target = self.context.forecast((_HOPS,))
        lower = self.context.forecast((replace(_HOPS, grams=1),))
        dose = Dose((1,), lower)
        label = Column(1, dose, lower)
        reserve = replace(label, reason=SearchUnavailable.UNREACHABLE)
        result = Recommendation(None, target, (True,), 45, dose, label)
        for direction in (AgingDirection.NEUTRAL, AgingDirection.INCREASE):
            with self.subTest(direction=direction):
                rejected = replace(
                    result, label=reserve, aged=label, direction=direction
                )
                self.assertEqual(
                    _recommendation(rejected, (20,)),
                    {"status": "unavailable", "reason": "unreachable"},
                )

        cap = replace(reserve, improved_at_limit=True)
        for direction, basis in (
            (AgingDirection.NEUTRAL, "label"),
            (AgingDirection.INCREASE, "aged"),
        ):
            with self.subTest(direction=direction):
                limited = replace(result, label=cap, aged=cap, direction=direction)
                changed = _recommendation(limited, (20,))
                self.assertEqual(changed["status"], "at_limit")
                self.assertEqual(changed["basis"], basis)
                self.assertAlmostEqual(
                    changed["residual_ibu"], lower.ibu_42 - target.ibu_42
                )
                self.assertEqual(
                    _recommendation(limited, (1,)),
                    {
                        **changed,
                        "status": "unchanged",
                        "at_limit": True,
                    },
                )

        unknown = ForecastUnavailable.MISSING_INPUT
        conditional = replace(
            result, aged=Column(None, Dose((1,), unknown), unknown, unknown)
        )
        response = _recommendation(conditional, (20,))
        self.assertEqual(response["status"], "conditional")
        self.assertEqual(response["reason"], "missing_input")
        self.assertNotIn("actual_forecast", response)
        for reason in (SearchUnavailable.BUDGET, SearchUnavailable.UNCONFIRMED):
            rejected = replace(result, label=replace(label, reason=reason))
            self.assertEqual(
                _recommendation(rejected, (20,)),
                {
                    "status": "unavailable",
                    "reason": reason.value,
                },
            )

    def test_magnum_with_fixed_late_addition(self):
        for grams, alpha, expected in (
            (32.065217391304344, 0.131, None),
            (64.13, 0.131, None),
            (32.065217391304344, 0.01, SearchUnavailable.UNREACHABLE),
        ):
            with self.subTest(grams=grams, alpha=alpha):
                rows = (
                    replace(
                        _HOPS,
                        grams=grams,
                        minute=0,
                        alpha=0.131,
                        beta=0.0475,
                        reference_loss=0.25,
                    ),
                    replace(
                        _HOPS,
                        grams=4,
                        minute=45,
                        alpha=0.10,
                        beta=0.0475,
                        reference_loss=0.35,
                    ),
                )
                profile = build_hot_profile(
                    boil_minutes=60,
                    post_boil_l=30.173913043478258,
                    evaporation_l_hour=4.448695652173917,
                    method=CoolingMethod.IMMERSION,
                    boil_additions=((50, 0.38347826086956516),),
                    event_minutes=(0, 45),
                )
                budget, cells = WorkBudget(100), WorkBudget(12_000)
                cells.spend(3)
                planning = PlanningForecast(
                    profile,
                    prepare_hot_kinetics(profile, budget=cells),
                    1.0643015073172122,
                    refine_cells_per_minute=(128, 512),
                    post_boil_ph=5.25,
                )
                result = recommend_hop_doses(
                    planning,
                    rows,
                    (
                        PackageChemistry(
                            alpha, 0.05, 0.15, 0.9918086788310664, _HOPS.form
                        ),
                        _PACKAGE,
                    ),
                    budget=budget,
                    cell_budget=cells,
                )
                self.assertEqual(result.selected, (True, False))
                self.assertIsNotNone(result.label)
                self.assertEqual(result.label.reason, expected)
                self.assertEqual(result.label.dose.grams[1], 4)
                if expected is None:
                    self.assertIsNotNone(result.aged)
                    self.assertIsNone(result.aged.reason)
                    self.assertEqual(result.aged.dose.grams[1], 4)
                self.assertGreater(budget.remaining, 0)
                self.assertGreater(cells.remaining, 0)

    def test_both_columns_fit_shared_budget_with_full_strength_magnum(self):
        recipe = replace(_HOPS, grams=29.5 * 27.2 / 25, alpha=0.131)
        package = replace(_PACKAGE, alpha=0.13, retention=0.998)
        cells, evaluations = WorkBudget(12_000), WorkBudget(100)
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=29.33,
            evaporation_l_hour=4.26,
            method=CoolingMethod.IMMERSION,
            event_minutes=(0,),
        )
        cells.spend()
        context = PlanningForecast(
            profile,
            prepare_hot_kinetics(profile, budget=cells),
            1.072,
            refine_cells_per_minute=(128, 512),
        )
        result = recommend_hop_doses(
            context, (recipe,), (package,), budget=evaluations, cell_budget=cells
        )
        assert isinstance(result.target, BatchForecast)
        self.assertGreaterEqual(evaluations.remaining, 1)
        self.assertGreaterEqual(cells.remaining, 1_500)
        for column, as_labeled in ((result.label, True), (result.aged, False)):
            assert column is not None
            assert column.factor is not None
            self.assertIsNone(column.reason)
            row = package.portion(recipe, as_labeled=as_labeled)
            unrounded = context.forecast(
                (replace(row, grams=recipe.grams * column.factor),)
            )
            assert isinstance(unrounded, BatchForecast)
            self.assertAlmostEqual(unrounded.ibu_42, result.target.ibu_42, delta=0.001)
            self.assertEqual(
                column.scenario_forecast,
                context.forecast((replace(row, grams=column.dose.grams[0]),)),
            )
        self.assertEqual(result.label.dose.grams, (32.3,))
        self.assertEqual(result.aged.dose.grams, (32.4,))

    def test_real_recipe_target_and_package_aging(self):
        recipe = (_HOPS, replace(_HOPS, minute=30, grams=4))
        brew = date(2026, 12, 26)
        stored = brew - timedelta(days=1260)
        aging = estimate_aging(
            PackageDates(stored, purchase=stored, industrial=stored),
            brew,
            aa0=0.1,
            catalog_ba=CatalogRange(0.0475, 0.0475, "test card", "v1"),
            catalog_loss=CatalogRange(0.35, 0.35, "test card", "v1"),
            conditions=StorageConditions(home_c=20, home_packaging=Packaging.AIR),
        )
        self.assertIsInstance(aging, AgingEstimate)
        aged = PackageChemistry.from_aging(aging, _HOPS.form)
        result = self.recommend(recipe, (aged, _PACKAGE), author_ibu=99)
        self.assertEqual(result.selected, (True, False))
        self.assertEqual(result.author_ibu, 99)
        self.assertEqual(result.limit_grams, 45)
        self.assertIsInstance(result.target, BatchForecast)
        self.assertEqual(result.target.ph, 5.25)
        self.assertAlmostEqual(result.target.ibu_42, result.target.ibu_at_age(42))
        self.assertEqual(result.label.factor, 1)
        self.assertEqual(result.label.dose, result.original)
        self.assertEqual(result.direction, AgingDirection.INCREASE)
        self.assertEqual(result.aged.reason, SearchUnavailable.UNREACHABLE)
        self.assertEqual(result.suggested.grams, (45, 4))
        self.assertEqual(result.suggested.grams[1], 4)
        self.assertLess(
            abs(result.suggested.forecast.ibu_42 - result.target.ibu_42),
            abs(result.original.forecast.ibu_42 - result.target.ibu_42),
        )

    def test_real_refined_search_confirms_age_correction(self):
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.IMMERSION,
        )
        context = PlanningForecast(
            profile, prepare_hot_kinetics(profile), 1.05, refine_cells_per_minute=(512,)
        )
        recipe = (replace(_HOPS, alpha=0.0001, beta=0),)
        packages = (replace(_PACKAGE, alpha=0.0001, beta=0, retention=0.8),)
        result = recommend_hop_doses(context, recipe, packages, budget=1500)
        self.assertEqual(result.direction, AgingDirection.INCREASE)
        self.assertIsNone(result.aged.reason)
        self.assertEqual(result.suggested.grams, (20.4,))

    def test_group_order_selection_and_unsupported_whirlpool(self):
        recipe = tuple(
            replace(_HOPS, minute=t, grams=g)
            for t, g in (
                (30, 2),
                (0, 0),
                (10, 12),
                (10, 8),
                (60, 2),
            )
        )
        with patch(
            f"{_MODULE}.find_closest_hop_scale", return_value=_root(1)
        ) as search:
            result = self.recommend(
                recipe, (replace(_PACKAGE, alpha=0.09),) * len(recipe)
            )
            self.assertEqual(result.selected, (False, False, True, True, False))
            self.assertEqual(search.call_args.kwargs["upper"], 2.25)
            only_late = self.recommend(
                recipe, selected=(False, False, False, False, True)
            )
            self.assertEqual(only_late.selected, (False, False, False, False, True))
        whirlpool = replace(_HOPS, use=HopUse.WHIRLPOOL)
        result = self.recommend((whirlpool, *recipe), selected=(True,) * 6)
        self.assertFalse(result.selected[0])
        self.assertEqual(result.target, ForecastUnavailable.UNSUPPORTED_ADDITION)

    def test_search_uses_manual_fixed_rows_and_the_recipe_target(self):
        recipe = (
            replace(_HOPS, grams=20, minute=0),
            replace(_HOPS, grams=15, minute=30),
            replace(_HOPS, grams=0, minute=30),
        )
        packages = (_PACKAGE,) * len(recipe)
        with patch(
            f"{_MODULE}.find_closest_hop_scale", return_value=_root(1)
        ) as search:
            result = self.recommend(
                recipe,
                packages,
                selected=(True, False, True),
                draft_grams=(25, 18.125, 0),
            )
        args = search.call_args.args
        self.assertEqual(tuple(row.grams for row in args[1]), (20, 18.125, 0))
        self.assertEqual(args[2], (True, False, False))
        self.assertEqual(result.selected, args[2])
        self.assertEqual(result.target, self.context.forecast(recipe))
        self.assertEqual(result.original.grams, (20, 15, 0))
        self.assertEqual(result.label.dose.grams, (20, 18.125, 0))
        self.assertEqual(
            result.label.dose.forecast,
            self.context.manual(recipe, packages, (20, 18.125, 0)).forecast,
        )

    def test_empty_and_zero_selection_keep_forecast_without_search(self):
        recipe = (_HOPS, replace(_HOPS, minute=10, grams=0))
        with patch(f"{_MODULE}.find_closest_hop_scale") as search:
            for selected in ((False, False), (False, True)):
                result = self.recommend(recipe, selected=selected)
                self.assertIsNone(result.label)
                self.assertIsInstance(result.original.forecast, BatchForecast)
            search.assert_not_called()

    def test_unknown_fixed_package_retention(self):
        recipe = (_HOPS, replace(_HOPS, minute=30, grams=4))
        result = self.recommend(recipe, (_PACKAGE, replace(_PACKAGE, retention=None)))
        self.assertEqual(result.label.factor, 1)
        self.assertIsInstance(result.label.scenario_forecast, BatchForecast)
        self.assertEqual(result.aged.reason, SearchUnavailable.MISSING_INPUT)
        self.assertEqual(result.original.forecast, ForecastUnavailable.MISSING_INPUT)
        self.assertEqual(result.suggested.forecast, ForecastUnavailable.MISSING_INPUT)

    def test_common_cap_and_unrounded_label_anchor(self):
        with patch(
            f"{_MODULE}.find_closest_hop_scale", side_effect=[_root(1.001), _root(1.01)]
        ) as search:
            result = self.recommend(
                (_HOPS,), (replace(_PACKAGE, alpha=0.09, retention=0.8),)
            )
        label, age = search.call_args_list
        self.assertEqual(label.kwargs["anchor"], 1)
        self.assertEqual(age.kwargs["anchor"], 1.001)
        self.assertEqual(label.kwargs["upper"], 2.25)
        self.assertEqual(age.kwargs["upper"], 2.25)
        self.assertEqual(result.label.dose.grams, (20,))

    def test_age_root_must_be_nearest_across_label_bracket(self):
        fixed = replace(_HOPS, grams=4, minute=30)
        fixed_package = replace(_PACKAGE, retention=0.9)
        left = Interval.point(0.98046875)

        right = Interval.point(1.0244140625)
        midpoint = 1.00244140625
        label_bracket = Interval(
            Interval.point(1.00243).low, Interval.point(1.00245).high
        )

        def enclose(k):
            return Enclosure(
                (k - left) * (k - right),
                Interval.point(2) * k - left - right,
            )

        def nominal(k):
            return (k - float(left.low)) * (k - float(right.high))

        for outcome in ("narrowed", "no_progress", "budget"):
            with self.subTest(outcome=outcome):
                counters = []

                def bridge(
                    _profile,
                    rows,
                    selected,
                    *,
                    outcome=outcome,
                    counters=counters,
                    **options,
                ):
                    self.assertEqual(selected, (True, False))
                    self.assertEqual(rows[1].grams, 4)
                    self.assertEqual(options["upper"], 2.25)
                    evaluations, cells = options["budget"], options["cell_budget"]
                    counters.append((evaluations, cells))
                    if rows[0].retention == 1:
                        evaluations.spend()
                        cells.spend()
                        exact_label = Interval.point(1.002447)
                        if outcome == "no_progress":
                            exact_label = label_bracket
                        label_search = _Search(
                            lambda k: Enclosure(k - exact_label, Interval.point(1)),
                            lambda k: k - float(exact_label.low),
                            Interval.point(0),
                            Interval.point(1),
                            Interval.point(20),
                            evaluations,
                            None,
                            options["accepts"],
                        )
                        bracket = Root(
                            midpoint,
                            label_bracket,
                            Interval.point(midpoint) - exact_label,
                        )
                        if outcome == "budget":

                            def narrow():
                                evaluations.spend(evaluations.remaining + 1)
                                return label_search.narrow_root(
                                    bracket, Interval.point(1)
                                )

                            return replace(bracket, narrow=narrow)
                        return label_search._localized(bracket, Interval.point(1))
                    self.assertEqual(rows[1].retention, 0.9)
                    self.assertIs(evaluations, counters[0][0])
                    self.assertIs(cells, counters[0][1])
                    self.assertEqual(evaluations.remaining, 199)
                    self.assertEqual(cells.remaining, 99_999)
                    return search_closest(
                        enclose,
                        nominal,
                        target=0,
                        scaled_grams=Interval.point(20),
                        narrow_anchor=lambda: options["narrow_anchor"](32),
                        **{
                            name: options[name]
                            for name in (
                                "anchor",
                                "anchor_bounds",
                                "upper",
                                "budget",
                                "accepts",
                                "accepts_choice",
                            )
                        },
                    )

                with patch(f"{_MODULE}.find_closest_hop_scale", side_effect=bridge):
                    result = self.recommend(
                        (_HOPS, fixed),
                        (replace(_PACKAGE, alpha=0.09, retention=0.8), fixed_package),
                    )
                self.assertEqual(result.label.dose.grams, (20, 4))
                self.assertLess(counters[0][0].remaining, 199)
                if outcome == "narrowed":
                    self.assertIsNone(result.aged.reason)
                    self.assertEqual(result.suggested.grams, (20.5, 4))
                else:
                    self.assertEqual(
                        result.aged.reason,
                        SearchUnavailable.BUDGET
                        if outcome == "budget"
                        else SearchUnavailable.UNCONFIRMED,
                    )
                    self.assertEqual(result.suggested.grams, (20, 4))

    def test_age_anchor_can_continue_on_a_finer_grid(self):
        from types import SimpleNamespace

        from custom_components.brewery.domain.calculations import smph_search

        point = Interval.point
        left, right = point(0.98046875), point(1.0244140625)
        midpoint = 1.00244140625
        bracket = Interval(point(1.00243).low, point(1.00245).high)
        exact_label = point(1.002447)
        fixed = replace(_HOPS, grams=4, minute=30)
        packages = (
            replace(_PACKAGE, alpha=0.09, retention=0.8),
            replace(_PACKAGE, retention=0.9),
        )
        build_bounds = smph_search.prepare_hot_kinetic_bounds

        def run(first_resolving_grid, exhausted):
            evaluations, cells = (
                WorkBudget(300 if first_resolving_grid > 512 else 100),
                WorkBudget(12_000),
            )
            from custom_components.brewery.domain.calculations.hot_wort_profile import (
                TemperatureSample,
            )

            profile = build_hot_profile(
                boil_minutes=60,
                post_boil_l=25,
                evaporation_l_hour=0,
                method=CoolingMethod.NONE,
                event_minutes=(10, 30),
                samples=(TemperatureSample(61, 50),),
            )
            compact = replace(
                self.context,
                profile=profile,
                kinetics=prepare_hot_kinetics(profile, budget=cells),
            )
            built = {}
            visited = []
            active = None
            initial_label = 0
            aged_passes = []

            def bounds(profile, *, cells_per_minute, cell_budget):
                self.assertIs(cell_budget, cells)
                if exhausted == "cells" and cells_per_minute == 128:
                    return smph_search.BoundsFailure.BUDGET
                prepared = build_bounds(
                    profile, cells_per_minute=cells_per_minute, cell_budget=cell_budget
                )
                built[id(prepared)] = cells_per_minute
                return prepared

            def model(_profile, bounded, rows, selected, **options):
                nonlocal active
                self.assertEqual(selected, (True, False))
                self.assertEqual(rows[1].grams, 4)
                density = built[id(bounded)]
                label = rows[0].retention == 1
                active = label, density
                target = compact.forecast((_HOPS, fixed)).ibu_42
                self.assertEqual(options["og"], self.context.og)

                def enclose(k):
                    visited.append((label, density))
                    if label:
                        if exhausted == "evaluations" and density == 128:
                            evaluations.spend(evaluations.remaining + 1)
                        center = (
                            exact_label if density >= first_resolving_grid else bracket
                        )
                        return Enclosure(point(target) + k - center, point(1))
                    return Enclosure(
                        point(target) + (k - left) * (k - right),
                        point(2) * k - left - right,
                    )

                return SimpleNamespace(enclose=enclose)

            def nominal(domain, budget, target, kinetics):
                self.assertIs(budget, cells)
                self.assertIs(kinetics, compact.kinetics)
                if domain.portions[0].retention == 1:
                    return lambda k: k - float(exact_label.low), None
                return lambda k: (k - float(left.low)) * (k - float(right.high)), None

            def closest(enclose, nominal_residual, **options):
                nonlocal initial_label
                self.assertIs(options["budget"], evaluations)
                if active == (True, 32):
                    initial_label += 1
                    target = point(options["target"])
                    search = _Search(
                        enclose,
                        nominal_residual,
                        target,
                        point(1),
                        point(20),
                        evaluations,
                        None,
                        options["accepts"],
                    )
                    evaluations.spend()
                    return search._localized(
                        Root(midpoint, bracket, point(midpoint) - bracket), point(1)
                    )
                aged_passes.append(active)
                return search_closest(enclose, nominal_residual, **options)

            with (
                patch.object(
                    smph_search, "prepare_hot_kinetic_bounds", side_effect=bounds
                ) as prepare,
                patch.object(smph_search, "prepare_forecast_bounds", side_effect=model),
                patch.object(smph_search, "_nominal_callbacks", side_effect=nominal),
                patch.object(smph_search, "search_closest", side_effect=closest),
            ):
                result = recommend_hop_doses(
                    replace(compact, refine_cells_per_minute=(128, 512)),
                    (_HOPS, fixed),
                    packages,
                    budget=evaluations,
                    cell_budget=cells,
                )
            self.assertEqual(initial_label, 1)
            self.assertEqual(result.label.dose.grams, (20, 4))
            densities = [
                call.kwargs["cells_per_minute"] for call in prepare.call_args_list
            ]
            self.assertEqual(densities, sorted(set(densities)))
            self.assertIn((True, 32), visited)
            if exhausted is None and first_resolving_grid <= 512:
                self.assertIn((True, first_resolving_grid), visited)
                self.assertEqual(aged_passes, [(False, 32)])
                self.assertEqual(densities[-1], first_resolving_grid)
                self.assertAlmostEqual(
                    result.aged.factor, float(right.low), delta=0.00001
                )
                self.assertEqual(result.suggested.grams, (20.5, 4))
            else:
                self.assertEqual(
                    result.aged.reason,
                    SearchUnavailable.BUDGET
                    if exhausted
                    else SearchUnavailable.UNCONFIRMED,
                )
                self.assertEqual(result.suggested.grams, (20, 4))

        for density, exhausted in (
            (128, None),
            (512, None),
            (1024, None),
            (128, "cells"),
            (128, "evaluations"),
        ):
            with self.subTest(density=density, exhausted=exhausted):
                run(density, exhausted)

    def test_localization_and_dosing_must_both_be_confirmed(self):
        from custom_components.brewery.domain.calculations.smph_search import _Box

        dosing = _Dosing((replace(_HOPS, grams=1),), (True,), Fraction(60))
        for low, high, expected in (
            (30.912, 30.918, (30.9,)),
            (30.91176, 30.92401, None),
            (30.949, 30.951, None),
        ):
            with self.subTest(low=low, high=high):
                factor = (low + high) / 2
                search = _Search(
                    lambda _: None,
                    lambda _: 0.004,
                    Interval.point(0),
                    Interval.point(0),
                    Interval.point(1),
                    WorkBudget(10),
                    None,
                    lambda root: dosing.localized(root) is not None,
                )
                residual = Interval(Decimal("-0.004"), Decimal("0.004"))
                root = search.verify(
                    factor, _Box(low, high), Enclosure(residual, Interval.point(1))
                )
                self.assertEqual(
                    dosing.localized(root) if root is not None else None, expected
                )

    def test_exact_binary64_rounding_point_and_crossing_bracket(self):
        dosing = _Dosing((_HOPS,), (True,), Fraction(45))
        below = _root(1.0025)
        above = _root(nextafter(below.factor, inf))
        self.assertEqual(dosing.localized(below), (20,))
        self.assertEqual(dosing.localized(above), (20.1,))
        self.assertEqual(_Scale.from_root(below).anchor, Fraction(below.factor))
        self.assertIsNone(
            dosing.localized(
                _root(below.factor, (below.bracket.low, above.bracket.high))
            )
        )

    def test_neutral_zone_before_rounding_including_zero_and_uncertainty(self):
        for factor, direction in (
            (1.005, AgingDirection.NEUTRAL),
            (1.0055, AgingDirection.INCREASE),
            (0.995, AgingDirection.NEUTRAL),
            (0.9945, AgingDirection.DECREASE),
            (nextafter(1.005, inf), AgingDirection.INCREASE),
            (nextafter(0.995, -inf), AgingDirection.DECREASE),
        ):
            with (
                self.subTest(factor=factor),
                patch(
                    f"{_MODULE}.find_closest_hop_scale",
                    side_effect=[_root(1), _root(factor)],
                ),
            ):
                result = self.recommend(
                    (_HOPS,), (replace(_PACKAGE, alpha=0.09, retention=0.8),)
                )
                self.assertEqual(result.direction, direction)
                if direction == AgingDirection.NEUTRAL:
                    self.assertEqual(result.suggested.grams, (20,))
                self.assertEqual(
                    result.aged.dose.grams, (20.1 if factor > 1 else 19.9,)
                )
        zero = _Scale.point(Fraction(0))
        self.assertEqual(_direction(zero, zero), AgingDirection.NEUTRAL)
        self.assertEqual(
            _direction(zero, _Scale.point(Fraction(1, 1000))), AgingDirection.INCREASE
        )
        edge = _Scale(Fraction("1.005"), Fraction("1.00499"), Fraction("1.00501"))
        self.assertIsNone(_direction(_Scale.point(Fraction(1)), edge))
        with patch(
            f"{_MODULE}.find_closest_hop_scale",
            side_effect=[
                _root(1),
                Root(
                    1.005,
                    Interval.point("1.005")
                    + Interval(
                        Interval.point("-.00001").low, Interval.point(".00001").high
                    ),
                    Interval.point(0),
                ),
            ],
        ):
            result = self.recommend(
                (_HOPS,), (replace(_PACKAGE, alpha=0.09, retention=0.8),)
            )
        self.assertEqual(result.aged.reason, SearchUnavailable.UNCONFIRMED)
        self.assertEqual(result.suggested, result.label.dose)

    def test_label_interval_uses_exact_neutral_edges(self):
        for low, high, representative, aged, fallback in (
            ("0.99998", "1", 0.99999, 0.995, 20),
            ("1.25", "1.25002", 1.25001, 1.25625, 25),
        ):
            with (
                self.subTest(low=low, high=high, aged=aged),
                patch(
                    f"{_MODULE}.find_closest_hop_scale",
                    side_effect=[
                        _root(representative, (Decimal(low), Decimal(high))),
                        _root(aged),
                    ],
                ),
            ):
                result = self.recommend(
                    (_HOPS,), (replace(_PACKAGE, alpha=0.09, retention=0.8),)
                )
                self.assertIsNone(result.label.reason)
                self.assertIsNone(result.direction)
                self.assertEqual(result.aged.reason, SearchUnavailable.UNCONFIRMED)
                self.assertEqual(result.suggested.grams, (fallback,))

    def test_rounding_at_cap_preserves_earlier_then_first(self):
        for minutes in ((10, 10, 10), (0, 10, 10), (10, 0, 10)):
            with self.subTest(minutes=minutes):
                recipe = tuple(
                    replace(_HOPS, minute=t, grams=g)
                    for t, g in zip(minutes, (14.96, 14.96, 15.08), strict=True)
                )
                dosing = _Dosing(recipe, (True,) * 3, Fraction(45))
                expected = (
                    (14.9, 15, 15.1) if minutes[1] < minutes[0] else (15, 14.9, 15.1)
                )
                self.assertEqual(dosing.rounded(Fraction(1)), expected)
        dosing = _Dosing((_HOPS,), (True,), Fraction(45))
        self.assertIsNone(
            dosing.localized(
                Root(
                    1.0025,
                    Interval(
                        Interval.point("1.00249").low, Interval.point("1.00251").high
                    ),
                    Interval.point(0),
                )
            )
        )

    def test_proven_cap_improves_but_unconfirmed_never_uses_cap(self):
        recipe = (replace(_HOPS, grams=12), replace(_HOPS, grams=8))
        weak = replace(_PACKAGE, alpha=0.01)
        for reason in (
            SearchUnavailable.UNREACHABLE,
            SearchUnavailable.BUDGET,
            SearchUnavailable.UNCONFIRMED,
            SearchUnavailable.MISSING_INPUT,
        ):
            with (
                self.subTest(reason=reason),
                patch(f"{_MODULE}.find_closest_hop_scale", return_value=reason),
            ):
                result = self.recommend(recipe, (weak, weak))
                self.assertEqual(result.label.reason, reason)
                self.assertEqual(
                    result.label.improved_at_limit,
                    reason == SearchUnavailable.UNREACHABLE,
                )
                expected = (
                    (27, 18) if reason == SearchUnavailable.UNREACHABLE else (12, 8)
                )
                self.assertEqual(result.suggested.grams, expected)
        with patch(
            f"{_MODULE}.find_closest_hop_scale",
            return_value=SearchUnavailable.UNREACHABLE,
        ):
            original_forecast = self.context.forecast(recipe)
            with patch.object(
                PlanningForecast, "forecast", return_value=original_forecast
            ):
                result = self.recommend(recipe, (weak, weak))
            self.assertEqual(result.label.reason, SearchUnavailable.UNREACHABLE)
            self.assertEqual(result.suggested.grams, (12, 8))
            self.assertFalse(result.label.improved_at_limit)

    def test_manual_whole_batch_uses_exact_masses_and_same_retention(self):
        recipe = (
            replace(_HOPS, grams=12),
            replace(_HOPS, grams=8),
            replace(_HOPS, grams=3, minute=30),
        )
        packages = (replace(_PACKAGE, retention=0.75), _PACKAGE, _PACKAGE)
        original = self.context.manual(recipe, packages, (12, 8, 3))
        manual = self.context.manual(recipe, packages, (35, 18, 3))
        self.assertEqual(manual.grams, (35, 18, 3))
        self.assertEqual(
            manual.forecast,
            self.context.forecast(
                (
                    replace(recipe[0], grams=35, retention=0.75),
                    replace(recipe[1], grams=18),
                    recipe[2],
                )
            ),
        )
        self.assertNotEqual(manual.forecast, original.forecast)
