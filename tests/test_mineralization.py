import json
import unittest
from pathlib import Path
from typing import ClassVar

from custom_components.brewery.domain.calculations.mineralization import (
    calculate_mineralization,
)
from custom_components.brewery.domain.quantities import Mass, Volume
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
        result = calculate_mineralization(
            Volume({"value": 20, "unit": "l"}),
            {_DIHYDRATE: Mass({"value": 2000, "unit": "mg"})},
            self.catalog,
            {"calcium": 30, "chloride": 0},
        )
        assert result is not None
        self.assertEqual(result.masses_g, {_DIHYDRATE: 2})
        self.assertAlmostEqual(result.concentrations_mg_l["calcium"], 27.26)
        self.assertAlmostEqual(result.concentrations_mg_l["chloride"], 48.23)
        self.assertAlmostEqual(result.deviations_mg_l["calcium"], -2.74)
        self.assertAlmostEqual(result.deviations_mg_l["chloride"], 48.23)
        self.assertEqual(set(result.deviations_mg_l), {"calcium", "chloride"})
        self.assertEqual(result.concentrations_mg_l["magnesium"], 0)

    def test_contributions_use_individually_rounded_masses(self) -> None:
        result = calculate_mineralization(
            Volume({"value": 2000, "unit": "ml"}),
            {
                _DIHYDRATE: Mass({"value": 0.205, "unit": "g"}),
                _GYPSUM: Mass({"value": 0.204, "unit": "g"}),
                "sodium_chloride": Mass({"value": 0.004, "unit": "g"}),
            },
            self.catalog,
            {"calcium": 50},
        )
        assert result is not None
        self.assertEqual(result.masses_g, {_DIHYDRATE: 0.21, _GYPSUM: 0.20})
        self.assertAlmostEqual(result.concentrations_mg_l["calcium"], 51.903)
        self.assertAlmostEqual(result.concentrations_mg_l["chloride"], 50.6415)
        self.assertAlmostEqual(result.concentrations_mg_l["sulfate"], 55.79)
        self.assertAlmostEqual(result.deviations_mg_l["calcium"], 1.903)

    def test_zero_volume_has_no_masses_or_profile(self) -> None:
        self.assertIsNone(
            calculate_mineralization(
                Volume({"value": 0, "unit": "l"}),
                {_DIHYDRATE: Mass({"value": 1, "unit": "g"})},
                self.catalog,
                {"calcium": 30},
            )
        )

    def test_empty_doses_produce_an_osmosis_profile(self) -> None:
        result = calculate_mineralization(
            Volume({"value": 2, "unit": "l"}), {}, self.catalog, {"calcium": 30}
        )
        assert result is not None
        self.assertEqual(result.masses_g, {})
        self.assertEqual(set(result.concentrations_mg_l.values()), {0})
        self.assertEqual(result.deviations_mg_l, {"calcium": -30})

    def test_positive_mass_requires_known_ion_contributions(self) -> None:
        for name, message in (
            ("calcium_chloride", "Unknown salt form"),
            ("calcium_carbonate", "Ion contributions are unknown"),
        ):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, message):
                calculate_mineralization(
                    Volume({"value": 2, "unit": "l"}),
                    {name: Mass({"value": 1, "unit": "g"})},
                    self.catalog,
                )
