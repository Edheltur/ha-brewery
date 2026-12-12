"""Check the supplied targets with production NNLS and rounded salt masses."""

from pathlib import Path
from unittest import TestCase

from custom_components.brewery.documents.recipe_water import concentrations_mg_l
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.water_reachability import (
    unreachable_ions,
)
from custom_components.brewery.domain.quantities import Volume

_DATA = Path("custom_components/brewery/data")


class WaterReachabilityTest(TestCase):
    def test_catalog_profiles_with_standard_salts(self) -> None:
        loader = DocumentLoader()
        salts = loader.salts((_DATA / "salts.json").read_text(encoding="utf-8"))
        catalog = loader.water_profiles(
            (_DATA / "water_profiles.json").read_text(encoding="utf-8")
        )
        self.assertEqual(len(catalog["profiles"]), 19)
        for profile in catalog["profiles"]:
            ions = profile["ions"]
            targets = concentrations_mg_l(ions["values"], ions["unit"])
            for liters in (10, 25):
                with self.subTest(profile=profile["name"], liters=liters):
                    self.assertEqual(
                        unreachable_ions(
                            targets, salts, Volume({"value": liters, "unit": "l"})
                        ),
                        {},
                    )
