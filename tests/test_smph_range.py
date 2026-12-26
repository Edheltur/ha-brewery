"""Cross-check range reductions against full nominal scenario products."""

from dataclasses import replace
from datetime import date
from itertools import product
from math import exp, log
from unittest import TestCase

from custom_components.brewery.domain.calculations.hop_aging import (
    AgingEstimate,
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
) -> list[float]:
    # Explicit acceptance axes and original Garetz power. No production
    # range helpers, BA slope, factorized sums or saturation shortcut.
    beta = (0.0475, 0.02, 0.09)
    losses = (0.25, 0.35, 0.40)
    ids = tuple(dict.fromkeys(row.package_id for row in rows))
    values = []
    for scenarios in product(
        *(tuple(product(beta, losses, packages[key].exposures)) for key in ids)
    ):
        selected = dict(zip(ids, scenarios, strict=True))
        portions = []
        for row in rows:
            ba, loss, exposure = selected[row.package_id]
            portions.append(
                HopPortion(
                    row.use,
                    row.minute,
                    row.grams,
                    packages[row.package_id].aa0,
                    ba,
                    (1 - loss) ** (exposure.days / 180),
                    loss,
                    row.form,
                )
            )
        forecast = forecast_batch(profile, kinetics, portions, og=1.05)
        assert isinstance(forecast, BatchForecast)
        values.append(forecast.ibu_42)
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
            profile, kinetics, (first, late), self.packages, og=1.116
        )
        self.assertIsInstance(first_only.base, BatchForecast)
        self.assertIsInstance(second_only.base, BatchForecast)
        self.assertEqual(together.base, ForecastUnavailable.AMBIGUOUS_GRAVITY)
        self.assertLess(together.covered, 729)
        self.assertEqual(together.incomplete, ForecastUnavailable.AMBIGUOUS_GRAVITY)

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
