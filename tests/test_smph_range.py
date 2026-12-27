"""Cross-check range reductions against full nominal scenario products."""

from dataclasses import replace
from datetime import date
from itertools import product
from math import exp, log
from unittest import TestCase

from custom_components.brewery.domain.calculations._smph_model import WorkBudget
from custom_components.brewery.domain.calculations.hop_aging import (
    AcidChoices,
    AgingEstimate,
    Exposure,
    PackageDates,
    RetailDate,
    StorageConditions,
    estimate_aging,
)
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
    ForecastUnavailable,
    HopForm,
    HopPortion,
    HopUse,
    forecast_batch,
)
from custom_components.brewery.domain.calculations.smph_kinetics import (
    HotKinetics,
    prepare_hot_kinetics,
)
from custom_components.brewery.domain.calculations.smph_range import (
    FixedHopPortion,
    RangeIncomplete,
    forecast_ibu_range,
)


def _aging(*, retail_c=None, aa0=0.10, repacked=True) -> AgingEstimate:
    purchase = date(2026, 8, 1)
    estimate = estimate_aging(
        PackageDates(
            purchase,
            purchase=purchase,
            industrial=date(2025, 11, 1),
            retail=RetailDate(2025, 12, 1) if repacked else None,
        ),
        date(2026, 9, 1),
        aa0=aa0,
        conditions=StorageConditions(retail_c=retail_c),
    )
    assert isinstance(estimate, AgingEstimate)
    return estimate


def _exhaustive(
    profile: HotProfile,
    kinetics: HotKinetics,
    rows: tuple[FixedHopPortion, ...],
    packages: dict[str, AgingEstimate],
    *,
    og: float = 1.05,
    post_boil_ph: float | None = None,
    as_labeled: bool = False,
) -> list[float | ForecastUnavailable]:
    # Explicit product of the original input axes and Garetz power. No
    # production range helpers, BA slope, factorized sums or saturation shortcut.
    def scenarios(estimate: AgingEstimate):
        betas = (estimate.ba.base, *estimate.ba.alternatives)
        losses = (estimate.loss.base, *estimate.loss.alternatives)
        days = (
            (0,)
            if as_labeled
            else tuple(exposure.days for exposure in estimate.exposures)
        )
        return tuple(product(betas, losses, days))

    ids = tuple(dict.fromkeys(row.package_id for row in rows))
    values = []
    for scenarios in product(*(scenarios(packages[key]) for key in ids)):
        selected = dict(zip(ids, scenarios, strict=True))
        portions = []
        for row in rows:
            ba, loss, days = selected[row.package_id]
            portions.append(
                HopPortion(
                    row.use,
                    row.minute,
                    row.grams,
                    packages[row.package_id].aa0,
                    ba,
                    (1 - loss) ** (days / 180),
                    loss,
                    row.form,
                )
            )
        try:
            forecast = forecast_batch(
                profile, kinetics, portions, og=og, post_boil_ph=post_boil_ph
            )
        except OverflowError:
            forecast = ForecastUnavailable.OUTSIDE_MODEL
        except ValueError as error:
            if error.args != ("-inf + inf in fsum",):
                raise
            forecast = ForecastUnavailable.OUTSIDE_MODEL
        values.append(
            forecast.ibu_42 if isinstance(forecast, BatchForecast) else forecast
        )
    return values


def _hop(key: str, minute: float, grams: float) -> FixedHopPortion:
    return FixedHopPortion(key, HopUse.BOIL, minute, grams, HopForm.PELLET)


class SmphRangeTest(TestCase):
    def setUp(self) -> None:
        self.profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=25,
            evaporation_l_hour=2,
            method=CoolingMethod.IMMERSION,
            event_minutes=(10, 30, 45),
        )
        self.kinetics = prepare_hot_kinetics(self.profile)
        self.packages = {"a": _aging(), "b": _aging(aa0=0.08)}

    def compare_with_product(self, rows, expected_count, *, budget) -> None:
        oracle = _exhaustive(self.profile, self.kinetics, rows, self.packages)
        result = forecast_ibu_range(
            self.profile,
            self.kinetics,
            rows,
            self.packages,
            og=1.05,
            max_evaluations=budget,
        )
        self.assertEqual(len(oracle), expected_count)
        self.assertEqual(
            (result.covered, result.total, result.incomplete),
            (expected_count, expected_count, None),
        )
        assert isinstance(result.base, BatchForecast)
        self.assertAlmostEqual(result.base.ibu_42, oracle[0], places=12)
        self.assertAlmostEqual(result.minimum, min(oracle), places=11)
        self.assertAlmostEqual(result.maximum, max(oracle), places=11)

    def test_one_package_uses_one_scenario_across_early_and_late_portions(self) -> None:
        self.compare_with_product((_hop("a", 0, 100), _hop("a", 60, 12)), 27, budget=9)

    def test_independent_tail_keeps_late_portion_of_early_package_joined(self) -> None:
        self.compare_with_product(
            (_hop("a", 0, 80), _hop("b", 45, 10), _hop("a", 60, 12)),
            729,
            budget=18,
        )

    def test_repeat_after_mass_change_recomputes_joint_boundary(self) -> None:
        small = (_hop("a", 0, 10), _hop("b", 10, 10), _hop("a", 60, 8))
        large = (replace(small[0], grams=140), replace(small[1], grams=60), small[2])
        self.compare_with_product(small, 729, budget=18)
        self.compare_with_product(large, 729, budget=81)
        self.compare_with_product(small, 729, budget=18)

    def test_threshold_rounding_keeps_simultaneous_packages_joined(self) -> None:
        # Put the maximum-retention group on the 200 mg/L boundary. Precheck
        # uncertainty cannot be used to count a factorized 729 scenarios.
        first = self.profile.spans[0]
        volume = first.volume_l(10)
        grams_a = 70 * volume / (1000 * 0.1 * self.packages["a"].factor)
        grams_b = 130 * volume / (1000 * 0.08 * self.packages["b"].factor)
        rows = (_hop("a", 10, grams_a), _hop("b", 10, grams_b))
        partial = forecast_ibu_range(
            self.profile,
            self.kinetics,
            rows,
            self.packages,
            og=1.05,
            max_evaluations=18,
        )
        self.assertEqual((partial.covered, partial.total), (162, 729))
        self.assertEqual(partial.incomplete, RangeIncomplete.BUDGET)
        self.compare_with_product(rows, 729, budget=81)

    def test_gravity_rejection_uses_whole_batch_even_without_saturation(self) -> None:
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
        first = _hop("a", 0, 4)
        late = _hop("b", 0, 4)
        first_only = forecast_ibu_range(
            profile, kinetics, (first,), self.packages, og=1.116
        )
        second_only = forecast_ibu_range(
            profile, kinetics, (late,), self.packages, og=1.116
        )
        together = forecast_ibu_range(
            profile,
            kinetics,
            (first, late),
            self.packages,
            og=1.116,
            max_evaluations=81,
        )
        oracle = _exhaustive(profile, kinetics, (first, late), self.packages, og=1.116)
        valid = [item for item in oracle if isinstance(item, float)]
        self.assertEqual(together.covered, len(valid))
        self.assertIsInstance(first_only.base, BatchForecast)
        self.assertIsInstance(second_only.base, BatchForecast)
        self.assertEqual(together.base, ForecastUnavailable.AMBIGUOUS_GRAVITY)
        self.assertLess(together.covered, 729)
        self.assertEqual(together.incomplete, ForecastUnavailable.AMBIGUOUS_GRAVITY)

    def test_saturated_group_then_smaller_volume_and_late_threshold(self) -> None:
        first = self.profile.spans[0]
        estimate_a = self.packages["a"]
        early = _hop("a", 0, 80)
        initial = forecast_batch(
            self.profile,
            self.kinetics,
            (
                HopPortion(
                    HopUse.BOIL,
                    0,
                    80,
                    0.1,
                    0.0475,
                    estimate_a.factor,
                    estimate_a.loss.base,
                    HopForm.PELLET,
                ),
            ),
            og=1.05,
        )
        assert isinstance(initial, BatchForecast)
        dissolved = initial.portions[0].dissolved_aa_mg
        self.assertLess(dissolved, 80 * 1000 * 0.1 * estimate_a.factor)
        for interval in self.kinetics.intervals:
            if interval.end <= 45:
                dissolved *= interval.transition.a
        late_volume = first.volume_l(45)
        self.assertLess(late_volume, first.volume_l(0))
        aa_per_gram = 1000 * 0.08 * self.packages["b"].factor
        grams = (200 * late_volume - dissolved) / aa_per_gram
        rows = (early, _hop("b", 45, grams))
        partial = forecast_ibu_range(
            self.profile,
            self.kinetics,
            rows,
            self.packages,
            og=1.05,
            max_evaluations=18,
        )
        self.assertEqual(
            (partial.covered, partial.total, partial.incomplete),
            (162, 729, RangeIncomplete.BUDGET),
        )
        self.compare_with_product(rows, 729, budget=81)

    def test_concentrated_residual_can_exclude_scenarios_at_580(self) -> None:
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=10,
            evaporation_l_hour=25,
            method=CoolingMethod.IMMERSION,
        )
        kinetics = prepare_hot_kinetics(profile)
        rows = (_hop("a", 0, 170), _hop("b", 60, 10))
        packages = {**self.packages, "c": _aging(aa0=0.07)}
        for additions, budget, count in (
            (rows, 81, 648),
            ((*rows, _hop("c", 60, 10)), 1024, 17_496),
        ):
            with self.subTest(budget=budget):
                oracle = _exhaustive(profile, kinetics, additions, packages)
                valid = [item for item in oracle if isinstance(item, float)]
                result = forecast_ibu_range(
                    profile,
                    kinetics,
                    additions,
                    packages,
                    og=1.05,
                    max_evaluations=budget,
                )
                self.assertEqual(len(valid), count)
                self.assertEqual(oracle[0], ForecastUnavailable.OUTSIDE_MODEL)
                self.assertEqual(result.base, oracle[0])
                self.assertEqual((result.covered, result.total), (count, len(oracle)))
                self.assertEqual(result.incomplete, ForecastUnavailable.OUTSIDE_MODEL)
                self.assertAlmostEqual(result.minimum, min(valid), places=11)
                self.assertAlmostEqual(result.maximum, max(valid), places=11)

    def test_mixed_infinities_exclude_only_unavailable_scenarios(self) -> None:
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=0.01,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(60, 100), TemperatureSample(61, 50)),
        )
        kinetics = prepare_hot_kinetics(profile)
        packages = {
            "a": replace(
                _aging(aa0=0.02),
                ba=AcidChoices(0.0, (), None),
                loss=AcidChoices(0.0, (0.25,), None),
                exposures=(Exposure(None, 4000),),
            ),
            "b": replace(
                _aging(aa0=0.0),
                ba=AcidChoices(0.5, (0.0, 1.0), None),
                loss=AcidChoices(0.25, (), None),
                exposures=(Exposure(None, 4000),),
            ),
        }
        rows = (_hop("a", 0, 8e304), _hop("b", 0, 4e304))
        factor = packages["b"].factor
        with self.assertRaisesRegex(ValueError, r"-inf \+ inf in fsum"):
            forecast_batch(
                profile,
                kinetics,
                (
                    HopPortion(
                        HopUse.BOIL, 0, 8e304, 0.02, 0.0, factor, 0.25, HopForm.PELLET
                    ),
                    HopPortion(
                        HopUse.BOIL, 0, 4e304, 0.0, 1.0, factor, 0.25, HopForm.PELLET
                    ),
                ),
                og=3,
                post_boil_ph=14,
            )
        oracle = _exhaustive(profile, kinetics, rows, packages, og=3, post_boil_ph=14)
        valid = [item for item in oracle if isinstance(item, float)]
        result = forecast_ibu_range(
            profile, kinetics, rows, packages, og=3, post_boil_ph=14
        )
        self.assertEqual(len(valid), 2)
        assert isinstance(result.base, BatchForecast)
        self.assertEqual(result.base.ibu_42, oracle[0])
        self.assertEqual((result.covered, result.total), (2, 6))
        self.assertEqual(result.incomplete, ForecastUnavailable.OUTSIDE_MODEL)
        self.assertEqual((result.minimum, result.maximum), (min(valid), max(valid)))

    def test_overflow_falls_back_to_available_whole_scenarios(self) -> None:
        profile = build_hot_profile(
            boil_minutes=1,
            post_boil_l=1,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(1, 100), TemperatureSample(2, 50)),
        )
        kinetics = prepare_hot_kinetics(profile)
        aged = replace(
            _aging(aa0=0),
            ba=AcidChoices(0.5, (0.0, 1.0), None),
            loss=AcidChoices(0.25, (), None),
            exposures=(Exposure(None, 4000),),
        )
        self.assertLess(aged.factor, 0.01)
        packages = {"a": aged, "b": aged}
        for rows, og, count in (
            ((_hop("a", 0, 8e304),), 9.35e306, 2),
            ((_hop("a", 0, 8e304), _hop("b", 1, 8e304)), 9.25e306, 8),
        ):
            with self.subTest(count=count):
                oracle = _exhaustive(
                    profile, kinetics, rows, packages, og=og, post_boil_ph=5.75
                )
                valid = [item for item in oracle if isinstance(item, float)]
                self.assertEqual(len(valid), count)
                self.assertIn(ForecastUnavailable.OUTSIDE_MODEL, oracle)
                result = forecast_ibu_range(
                    profile,
                    kinetics,
                    rows,
                    packages,
                    og=og,
                    post_boil_ph=5.75,
                )
                assert isinstance(result.base, BatchForecast)
                self.assertEqual(result.base.ibu_42, oracle[0])
                self.assertEqual(
                    (result.minimum, result.maximum), (min(valid), max(valid))
                )
                self.assertEqual((result.covered, result.total), (count, len(oracle)))
                self.assertEqual(result.incomplete, ForecastUnavailable.OUTSIDE_MODEL)

        budgeted = forecast_ibu_range(
            profile,
            kinetics,
            (_hop("a", 0, 8e304),),
            packages,
            og=9.35e306,
            post_boil_ph=5.75,
            max_evaluations=1,
        )
        self.assertEqual((budgeted.covered, budgeted.total), (2, 3))
        self.assertEqual(budgeted.incomplete, RangeIncomplete.BUDGET)

    def test_common_outside_model_precedes_zero_budget(self) -> None:
        result = forecast_ibu_range(
            self.profile,
            self.kinetics,
            (_hop("a", 0, 10),),
            self.packages,
            og=0,
            max_evaluations=0,
        )
        self.assertEqual(result.base, ForecastUnavailable.OUTSIDE_MODEL)
        self.assertEqual(result.incomplete, ForecastUnavailable.OUTSIDE_MODEL)
        self.assertEqual((result.covered, result.total), (0, 27))

    def test_as_labeled_fixes_retention_and_still_varies_loss(self) -> None:
        rows = (_hop("a", 60, 6000),)
        oracle = _exhaustive(
            self.profile, self.kinetics, rows, self.packages, as_labeled=True
        )
        result = forecast_ibu_range(
            self.profile,
            self.kinetics,
            rows,
            self.packages,
            og=1.05,
            as_labeled=True,
        )
        aged = forecast_ibu_range(
            self.profile, self.kinetics, rows, self.packages, og=1.05
        )
        self.assertEqual(
            (result.covered, result.total, result.incomplete), (9, 9, None)
        )
        assert isinstance(result.base, BatchForecast)
        assert isinstance(aged.base, BatchForecast)
        self.assertEqual(result.base.portions[0].oba_mg_l, 0)
        self.assertGreater(aged.base.portions[0].oba_mg_l, 0)
        self.assertAlmostEqual(result.base.ibu_42, oracle[0], places=11)
        numeric = [item for item in oracle if isinstance(item, float)]
        self.assertEqual(len(numeric), 9)
        self.assertAlmostEqual(result.minimum, min(numeric), places=11)
        self.assertAlmostEqual(result.maximum, max(numeric), places=11)
        self.assertNotEqual(result.minimum, result.maximum)

    def test_partial_joint_product_reports_covered_ba_combinations(self) -> None:
        rows = (_hop("a", 0, 140), _hop("b", 10, 60), _hop("a", 60, 8))
        oracle = _exhaustive(self.profile, self.kinetics, rows, self.packages)
        result = forecast_ibu_range(
            self.profile, self.kinetics, rows, self.packages, og=1.05, max_evaluations=2
        )
        self.assertEqual((result.covered, result.total), (18, 729))
        self.assertEqual(result.incomplete, RangeIncomplete.BUDGET)
        subset = [oracle[27 * a + b] for a in (0, 9, 18) for b in (0, 1, 9, 10, 18, 19)]
        self.assertAlmostEqual(result.minimum, min(subset), places=11)
        self.assertAlmostEqual(result.maximum, max(subset), places=11)
        assert isinstance(result.base, BatchForecast)
        self.assertAlmostEqual(result.base.ibu_42, oracle[0], places=12)

    def test_partial_independent_product_counts_only_complete_combinations(
        self,
    ) -> None:
        rows = (_hop("a", 0, 10), _hop("b", 45, 10), _hop("a", 60, 12))
        oracle = _exhaustive(self.profile, self.kinetics, rows, self.packages)
        result = forecast_ibu_range(
            self.profile,
            self.kinetics,
            rows,
            self.packages,
            og=1.05,
            max_evaluations=10,
        )
        subset = [oracle[27 * a + b] for a in range(27) for b in (0, 9, 18)]
        self.assertEqual((result.covered, result.total), (len(subset), 729))
        self.assertEqual(result.incomplete, RangeIncomplete.BUDGET)
        self.assertAlmostEqual(result.minimum, min(subset), places=11)
        self.assertAlmostEqual(result.maximum, max(subset), places=11)

    def test_retail_choice_label_and_zero_masses(self) -> None:
        rows = (_hop("a", 0, 0), _hop("a", 60, 0))
        for estimate, as_labeled in (
            (_aging(retail_c=4), False),
            (_aging(repacked=False), False),
            (_aging(), True),
        ):
            with self.subTest(estimate=estimate, as_labeled=as_labeled):
                result = forecast_ibu_range(
                    self.profile,
                    self.kinetics,
                    rows,
                    {"a": estimate},
                    og=1.05,
                    as_labeled=as_labeled,
                )
                assert isinstance(result.base, BatchForecast)
                self.assertEqual(
                    (result.covered, result.total, result.incomplete), (9, 9, None)
                )
                self.assertEqual(result.minimum, result.base.malt_ibu)
                self.assertEqual(result.maximum, result.base.malt_ibu)

    def test_base_without_alternative_budget_and_missing_inputs(self) -> None:
        rows = (_hop("a", 0, 10),)
        base_only = forecast_ibu_range(
            self.profile, self.kinetics, rows, self.packages, og=1.05, max_evaluations=0
        )
        self.assertEqual((base_only.covered, base_only.total), (1, 27))
        self.assertEqual(base_only.incomplete, RangeIncomplete.BUDGET)
        assert isinstance(base_only.base, BatchForecast)
        self.assertEqual(base_only.minimum, base_only.base.ibu_42)
        self.assertEqual(base_only.maximum, base_only.base.ibu_42)
        for packages, total in (({}, None), ({"a": _aging(aa0=None)}, 27)):
            result = forecast_ibu_range(
                self.profile, self.kinetics, rows, packages, og=1.05
            )
            self.assertEqual((result.covered, result.total), (0, total))
            self.assertEqual(result.base, ForecastUnavailable.MISSING_INPUT)
            self.assertEqual(result.incomplete, ForecastUnavailable.MISSING_INPUT)
            self.assertIsNone(result.minimum)
            self.assertIsNone(result.maximum)

    def test_shared_budget_counts_base_alternatives_and_diagnostic(self) -> None:
        budget = WorkBudget(2)
        rows = (_hop("a", 0, 10),)
        first = forecast_ibu_range(
            self.profile, self.kinetics, rows, self.packages, og=0, budget=budget
        )
        self.assertEqual(first.incomplete, ForecastUnavailable.OUTSIDE_MODEL)
        self.assertEqual(budget.remaining, 0)
        second = forecast_ibu_range(
            self.profile, self.kinetics, rows, self.packages, og=1.05, budget=budget
        )
        self.assertEqual((second.covered, second.total), (0, 27))
        self.assertEqual(second.incomplete, RangeIncomplete.BUDGET)
        for og, covered in ((0, 0), (1.05, 1)):
            with self.subTest(og=og):
                result = forecast_ibu_range(
                    self.profile,
                    self.kinetics,
                    rows,
                    self.packages,
                    og=og,
                    budget=WorkBudget(1),
                )
                self.assertEqual((result.covered, result.total), (covered, 27))
                self.assertEqual(result.incomplete, RangeIncomplete.BUDGET)
