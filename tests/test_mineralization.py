import json
import unittest
from pathlib import Path
from typing import ClassVar

from custom_components.brewery.domain.calculations.mineralization import (
    calculate_mineralization_plan,
)
from custom_components.brewery.domain.quantities import Volume
from custom_components.brewery.models.generated.salts import SaltCatalog

_DIHYDRATE = "calcium_chloride_dihydrate"
_GYPSUM = "calcium_sulfate_dihydrate"


class MineralizationTest(unittest.TestCase):
    catalog: ClassVar[SaltCatalog]

    @classmethod
    def setUpClass(cls) -> None:
        path = Path("custom_components/brewery/data/salts.json")
        cls.catalog = json.loads(path.read_text(encoding="utf-8"))

    def test_catalog_reference_and_partial_targets(self) -> None:
        result = calculate_mineralization_plan(
            Volume({"value": 20, "unit": "l"}),
            Volume({"value": 0, "unit": "l"}),
            {_DIHYDRATE: 0.1},
            self.catalog,
            {"calcium": 30, "chloride": 0},
        ).mash
        assert result is not None
        self.assertEqual(result.masses_g, {_DIHYDRATE: 2})
        self.assertAlmostEqual(result.concentrations_mg_l["calcium"], 27.26)
        self.assertAlmostEqual(result.concentrations_mg_l["chloride"], 48.23)
        self.assertAlmostEqual(result.deviations_mg_l["calcium"], -2.74)
        self.assertAlmostEqual(result.deviations_mg_l["chloride"], 48.23)
        self.assertEqual(set(result.deviations_mg_l), {"calcium", "chloride"})
        self.assertEqual(result.concentrations_mg_l["magnesium"], 0)
        self.assertEqual(
            set(result.concentrations_mg_l),
            {"calcium", "magnesium", "sodium", "chloride", "sulfate", "bicarbonate"},
        )

    def test_contributions_use_individually_rounded_masses(self) -> None:
        result = calculate_mineralization_plan(
            Volume({"value": 2000, "unit": "ml"}),
            Volume({"value": 0, "unit": "l"}),
            {
                _DIHYDRATE: 0.1025,
                _GYPSUM: 0.102,
                "sodium_chloride": 0.002,
            },
            self.catalog,
            {"calcium": 50},
        ).mash
        assert result is not None
        self.assertEqual(result.masses_g, {_DIHYDRATE: 0.21, _GYPSUM: 0.20})
        self.assertAlmostEqual(result.concentrations_mg_l["calcium"], 51.903)
        self.assertAlmostEqual(result.concentrations_mg_l["chloride"], 50.6415)
        self.assertAlmostEqual(result.concentrations_mg_l["sulfate"], 55.79)
        self.assertAlmostEqual(result.deviations_mg_l["calcium"], 1.903)

    def test_dose_times_volume_rounds_up_at_decimal_tie(self) -> None:
        plan = calculate_mineralization_plan(
            Volume({"value": 10.1, "unit": "l"}),
            Volume({"value": 0, "unit": "l"}),
            {_DIHYDRATE: 0.35},
            self.catalog,
        )
        assert plan.mash is not None
        self.assertEqual(plan.mash.masses_g, {_DIHYDRATE: 3.54})

    def test_equivalent_volumes_round_the_same_at_a_decimal_tie(self) -> None:
        for volume in (
            Volume({"value": 2, "unit": "l"}),
            Volume({"value": 2000, "unit": "ml"}),
        ):
            with self.subTest(volume=volume.to_dict()):
                plan = calculate_mineralization_plan(
                    volume,
                    Volume({"value": 0, "unit": "l"}),
                    {_DIHYDRATE: 0.1925},
                    self.catalog,
                )
                assert plan.mash is not None
                self.assertEqual(plan.mash.masses_g, {_DIHYDRATE: 0.39})

    def test_negative_volume_is_rejected(self) -> None:
        with self.assertRaisesRegex(
            ValueError, "Preparation volume cannot be negative"
        ):
            calculate_mineralization_plan(
                Volume({"value": -1, "unit": "l"}),
                Volume({"value": 0, "unit": "l"}),
                {},
                self.catalog,
            )

    def test_negative_and_nonfinite_doses_are_rejected(self) -> None:
        for dose in (-0.002, float("inf"), float("nan")):
            with (
                self.subTest(dose=dose),
                self.assertRaisesRegex(
                    ValueError, "Expected a finite nonnegative dose"
                ),
            ):
                calculate_mineralization_plan(
                    Volume({"value": 2, "unit": "l"}),
                    Volume({"value": 0, "unit": "l"}),
                    {_DIHYDRATE: dose},
                    self.catalog,
                )

    def test_zero_volume_has_no_masses_or_profile(self) -> None:
        self.assertIsNone(
            calculate_mineralization_plan(
                Volume({"value": 0, "unit": "l"}),
                Volume({"value": 0, "unit": "l"}),
                {_DIHYDRATE: 0.5},
                self.catalog,
                {"calcium": 30},
            ).mash
        )

    def test_empty_doses_produce_an_osmosis_profile(self) -> None:
        result = calculate_mineralization_plan(
            Volume({"value": 2, "unit": "l"}),
            Volume({"value": 0, "unit": "l"}),
            {},
            self.catalog,
            {"calcium": 30},
        ).mash
        assert result is not None
        self.assertEqual(result.masses_g, {})
        self.assertEqual(set(result.concentrations_mg_l.values()), {0})
        self.assertEqual(result.deviations_mg_l, {"calcium": -30})

    def test_dose_requires_known_ion_contributions(self) -> None:
        for name in ("calcium_chloride", "calcium_carbonate"):
            with (
                self.subTest(name=name),
                self.assertRaisesRegex(
                    ValueError, f"No ion contributions for salt form: {name}"
                ),
            ):
                calculate_mineralization_plan(
                    Volume({"value": 2, "unit": "l"}),
                    Volume({"value": 0, "unit": "l"}),
                    {name: 0.5},
                    self.catalog,
                )
