from pathlib import Path
from unittest import TestCase

from custom_components.brewery.documents.beerjson_import import load_recipes
from custom_components.brewery.documents.recipe_water import water_addition_mg_l
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.water_reachability import (
    unreachable_ions,
)
from custom_components.brewery.domain.quantities import Volume


class SodaWaterProfileTest(TestCase):
    def test_rokada_profile_matches_catalog_salts_and_is_reachable(self):
        loader = DocumentLoader()
        fixture = Path(__file__).with_name("fixtures") / "rokada-soda.beerjson.json"
        (recipe,) = load_recipes(fixture.read_text(encoding="utf-8"), loader=loader)
        self.assertEqual(recipe["type"], "soda")
        self.assertEqual(recipe["carbonation"], 3)
        ingredients = recipe["ingredients"]
        (water,) = ingredients["water_additions"]
        targets = water_addition_mg_l(water)
        self.assertIsNotNone(targets)
        salts = loader.salts(
            Path("custom_components/brewery/data/salts.json").read_text(
                encoding="utf-8"
            )
        )
        catalog = {salt["name"]: salt["ions"] for salt in salts["salts"]}
        expected = {}
        for addition in ingredients["miscellaneous_additions"]:
            mass_g = addition["amount"]["value"]
            for ion, coefficient in catalog[addition["name"]]["values"].items():
                expected[ion] = expected.get(ion, 0) + mass_g * coefficient
        self.assertEqual(expected.keys(), targets.keys())
        for ion, value in expected.items():
            self.assertAlmostEqual(targets[ion], value)
        for liters in (1, 5):
            with self.subTest(liters=liters):
                volume = Volume({"value": liters, "unit": "l"})
                self.assertEqual(unreachable_ions(targets, salts, volume), {})
