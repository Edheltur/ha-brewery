import json
import unittest

from custom_components.brewery.documents.beerjson_import import import_recipe
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from scripts.catalog_validation.schemas import SCHEMAS


class BeerJsonImportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = DocumentLoader(SCHEMAS)
        cls.recipe = json.loads((SCHEMAS / "recipe.json").read_text())["examples"][0][
            "beerjson"
        ]

    def test_imports_only_selected_recipe(self) -> None:
        selected = {**self.recipe, "name": "Second"}
        raw = json.dumps(
            {"beerjson": {"version": 2.06, "recipes": [self.recipe, selected]}}
        )

        self.assertEqual(import_recipe(raw, 1, loader=self.loader), selected)

    def test_filters_water_agents_and_preserves_catalog_recipe(self) -> None:
        amount = {"value": 2, "unit": "g"}
        salt = {"name": "  CaCl₂ ", "type": "water agent", "amount": amount}
        coriander = {"name": "Coriander", "type": "spice", "amount": amount}
        acid = {
            "name": "Lactic acid 88%",
            "type": "water agent",
            "amount": {"value": 1.5, "unit": "ml"},
            "timing": {"use": "add_to_mash", "time": {"value": 10, "unit": "min"}},
        }
        ambiguous = {
            "name": "Water treatment blend",
            "type": "water agent",
            "amount": amount,
        }
        water = {
            "name": "Author's water",
            **{
                ion: {"value": 10, "unit": "mg/l"}
                for ion in (
                    "calcium",
                    "bicarbonate",
                    "sulfate",
                    "chloride",
                    "sodium",
                    "magnesium",
                )
            },
            "amount": {"value": 18, "unit": "l"},
        }
        ingredients = {
            **self.recipe["ingredients"],
            "miscellaneous_additions": [salt, coriander, ambiguous, acid],
            "water_additions": [water],
        }
        recipe = {**self.recipe, "ingredients": ingredients, "notes": "Original notes"}
        raw = json.dumps({"beerjson": {"version": 2.06, "recipes": [recipe]}})

        imported = import_recipe(raw, 0, loader=self.loader)
        catalog = self.loader.recipe(json.dumps({"id": "test", "beerjson": imported}))
        self.assertEqual(
            catalog,
            {
                "id": "test",
                "beerjson": {
                    **recipe,
                    "ingredients": {
                        **ingredients,
                        "miscellaneous_additions": [coriander, acid],
                    },
                },
            },
        )

        imported = import_recipe(
            raw, 0, loader=self.loader, keep_water_agents=frozenset({2})
        )
        self.assertEqual(
            imported["ingredients"]["miscellaneous_additions"],
            [coriander, ambiguous, acid],
        )
        with self.assertRaisesRegex(DocumentValidationError, "miscellaneous_additions"):
            import_recipe(raw, 0, loader=self.loader, keep_water_agents=frozenset({0}))

    def test_rejects_invalid_recipe_positions(self) -> None:
        raw = json.dumps({"beerjson": {"version": 2.06, "recipes": [self.recipe]}})

        for position in (-1, 1, False, 0.0, "0"):
            with (
                self.subTest(position=position),
                self.assertRaisesRegex(
                    DocumentValidationError, r"\$\.beerjson\.recipes"
                ),
            ):
                import_recipe(raw, position, loader=self.loader)

    def test_rejects_document_without_recipes(self) -> None:
        with self.assertRaisesRegex(DocumentValidationError, r"\$\.beerjson\.recipes"):
            import_recipe('{"beerjson":{"version":2.06}}', 0, loader=self.loader)

    def test_validates_unselected_recipes(self) -> None:
        invalid = {**self.recipe, "batch_size": {"unit": "kg", "value": 20}}
        raw = json.dumps(
            {"beerjson": {"version": 2.06, "recipes": [self.recipe, invalid]}}
        )

        with self.assertRaisesRegex(
            DocumentValidationError, r"\$\.beerjson\.recipes\[1\]\.batch_size\.unit"
        ):
            import_recipe(raw, 0, loader=self.loader)
