"""Acceptance checks for dating and Garetz package aging."""

from dataclasses import replace
from datetime import date, timedelta
from unittest import TestCase

from custom_components.brewery.domain.calculations.hop_aging import (
    AgingEstimate,
    CatalogRange,
    DateIssue,
    Hemisphere,
    PackageDates,
    Packaging,
    RetailDate,
    StorageConditions,
    StoragePeriod,
    StorageTimeline,
    equivalent_days,
    estimate_aging,
    resolve_timeline,
)

_PURCHASE = date(2026, 12, 16)
_FACTS = PackageDates(_PURCHASE, purchase=_PURCHASE)


class TestHopAging(TestCase):
    def timeline(self, facts: PackageDates) -> StorageTimeline:
        result = resolve_timeline(facts, _PURCHASE)
        self.assertIsInstance(result, StorageTimeline)
        return result

    def estimate(self, facts: PackageDates, **kwargs) -> AgingEstimate:
        result = estimate_aging(facts, _PURCHASE, **kwargs)
        self.assertIsInstance(result, AgingEstimate)
        return result

    def test_reference_exposure_and_segment_split(self):
        for periods in (
            (StoragePeriod(180, 20, 1),),
            (StoragePeriod(90, 20, 1), StoragePeriod(90, 20, 1)),
        ):
            self.assertEqual(equivalent_days(periods), 180)
        for days in (0, 180):
            with self.subTest(days=days):
                start = _PURCHASE - timedelta(days=days)
                result = self.estimate(
                    replace(_FACTS, purchase=start, industrial=start),
                    aa0=0.1,
                    conditions=StorageConditions(
                        home_c=20, home_packaging=Packaging.AIR
                    ),
                )
                self.assertEqual(result.exposures[0].days, days)
                self.assertAlmostEqual(result.remaining_aa, 0.1 if days == 0 else 0.075)

    def test_season_cutovers(self):
        for hemisphere, month, day, expected in (
            (Hemisphere.NORTH, 10, 31, date(2025, 11, 1)),
            (Hemisphere.NORTH, 11, 1, date(2026, 11, 1)),
            (Hemisphere.SOUTH, 4, 30, date(2025, 5, 1)),
            (Hemisphere.SOUTH, 5, 1, date(2026, 5, 1)),
            (None, 12, 10, date(2026, 11, 1)),
            (None, 10, 20, date(2026, 5, 1)),
        ):
            with self.subTest(hemisphere=hemisphere, month=month, day=day):
                facts = replace(
                    _FACTS, hemisphere=hemisphere, retail=RetailDate(2026, month, day)
                )
                result = self.timeline(facts)
                self.assertEqual(result.start, expected)
                self.assertIs(result.facts, facts)
                self.assertIsNone(result.facts.harvest_year)

    def test_known_year_limited_without_shifting_season(self):
        facts = replace(
            _FACTS,
            purchase=date(2026, 10, 10),
            harvest_year=2026,
            hemisphere=Hemisphere.NORTH,
            retail=RetailDate(2026, 9, from_manufacture_label=True),
        )
        result = self.timeline(facts)
        self.assertEqual(result.retail, date(2026, 9, 30))
        self.assertEqual(result.start, result.retail)
        self.assertEqual(result.start_source, "limited_calendar")
        self.assertEqual(result.durations(), (0, 10, 67))
        self.assertIsNone(result.facts.retail.day)
        self.assertTrue(result.facts.retail.from_manufacture_label)

    def test_month_uses_latest_compatible_day(self):
        for purchase, observed, expected in (
            (date(2026, 1, 20), date(2026, 2, 1), date(2026, 1, 20)),
            (date(2026, 2, 1), date(2026, 2, 1), date(2026, 1, 31)),
            (date(2026, 2, 1), date(2026, 1, 19), date(2026, 1, 19)),
        ):
            with self.subTest(purchase=purchase, observed=observed):
                result = self.timeline(
                    PackageDates(
                        observed, purchase=purchase, retail=RetailDate(2026, 1)
                    )
                )
                self.assertEqual(result.retail, expected)

    def test_missing_and_contradictory_facts(self):
        for facts, issue in (
            (
                replace(_FACTS, purchase=None, harvest_year=2026),
                DateIssue.MISSING_PURCHASE,
            ),
            (_FACTS, DateIssue.MISSING_START),
            (replace(_FACTS, harvest_year=2027), DateIssue.BEFORE_HARVEST_YEAR),
            (replace(_FACTS, retail=RetailDate(2027, 1)), DateIssue.RETAIL_AFTER_LIMIT),
            (
                replace(_FACTS, retail=RetailDate(2026, 12, 17)),
                DateIssue.RETAIL_AFTER_LIMIT,
            ),
            (
                replace(
                    _FACTS, industrial=date(2026, 11, 1), retail=RetailDate(2026, 9)
                ),
                DateIssue.INDUSTRIAL_AFTER_LIMIT,
            ),
            (
                replace(
                    _FACTS, observed=date(2026, 12, 18), purchase=date(2026, 12, 18)
                ),
                DateIssue.BREW_BEFORE_PURCHASE,
            ),
        ):
            with self.subTest(issue=issue, facts=facts):
                self.assertIs(estimate_aging(facts, _PURCHASE), issue)

    def test_industrial_date_wins_and_absent_retail_has_no_exposure_variants(self):
        facts = replace(
            _FACTS,
            industrial=date(2026, 12, 6),
            purchase=date(2026, 12, 15),
            harvest_year=2026,
        )
        result = self.estimate(facts)
        self.assertEqual(result.timeline.start_source, "industrial_date")
        self.assertEqual(result.timeline.durations(), (9, 0, 1))
        self.assertIsNone(result.timeline.retail)
        self.assertEqual(len(result.exposures), 1)
        self.assertIsNone(result.exposures[0].retail_c)
        expected = 9 * 2 ** (-18 / 15) * 0.05 + 2 ** (-38 / 15) * 0.5
        self.assertAlmostEqual(result.exposures[0].days, expected, places=14)
        self.assertIsNone(result.remaining_aa)
        self.assertLess(result.factor, 1)

    def test_retail_temperature_and_barrier(self):
        facts = replace(
            _FACTS, industrial=date(2026, 12, 6), retail=RetailDate(2026, 12, 6)
        )
        unknown = self.estimate(facts)
        explicit = self.estimate(facts, conditions=StorageConditions(retail_c=4))
        air = self.estimate(
            facts,
            conditions=StorageConditions(retail_c=4, retail_packaging=Packaging.AIR),
        )
        self.assertEqual(
            tuple(exposure.retail_c for exposure in unknown.exposures), (4, 12, 20)
        )
        self.assertEqual(explicit.exposures, unknown.exposures[:1])
        self.assertIsNone(unknown.conditions.retail_c)
        self.assertEqual(explicit.conditions.retail_c, 4)
        self.assertEqual(air.exposures[0].days, explicit.exposures[0].days * 2)
        for exposure, temp in zip(unknown.exposures, (4, 12, 20), strict=True):
            self.assertAlmostEqual(exposure.days, 10 * 2 ** ((temp - 20) / 15) * 0.5)

    def test_catalog_point_range_and_missing_axes_are_independent(self):
        facts = replace(_FACTS, industrial=_PURCHASE, retail=RetailDate(2026, 12, 16))
        point = CatalogRange(0, 0, "chosen card", "v1")
        band = CatalogRange(0.125, 0.25, "chosen card", "v1")
        result = self.estimate(facts, aa0=0, catalog_ba=band, catalog_loss=point)
        self.assertEqual(len(result.exposures), 1)
        self.assertIsNone(result.exposures[0].retail_c)
        self.assertEqual(result.remaining_aa, 0)
        self.assertEqual(result.factor, 1)
        self.assertEqual(
            (result.ba.base, result.ba.alternatives), (0.1875, (0.125, 0.25))
        )
        self.assertEqual((result.loss.base, result.loss.alternatives), (0, ()))
        self.assertIs(result.loss.catalog, point)
        self.assertIs(result.ba.catalog, band)
        self.assertTrue(result.loss.reference_conditions_unconfirmed)
        self.assertFalse(result.ba.reference_conditions_unconfirmed)
        result = self.estimate(facts, catalog_loss=band)
        self.assertIsNone(result.aa0)
        self.assertIsNone(result.remaining_aa)
        self.assertEqual((result.loss.base, result.loss.alternatives), (0.125, (0.25,)))
        self.assertEqual(
            (result.ba.base, result.ba.alternatives), (0.0475, (0.02, 0.09))
        )
        result = self.estimate(facts, catalog_ba=point)
        self.assertEqual((result.ba.base, result.ba.alternatives), (0, ()))
        self.assertEqual(
            (result.loss.base, result.loss.alternatives), (0.25, (0.35, 0.40))
        )
