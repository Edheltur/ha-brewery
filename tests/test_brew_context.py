"""Exercise preparation calculations and process hint resolution."""

import unittest
from copy import deepcopy
from pathlib import Path

from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.brew_context import (
    build_brew_context,
)
from custom_components.brewery.domain.efsm.hints import resolve_hints
from custom_components.brewery.models.generated.batch import Batch
from scripts.catalog_validation.schemas import load_validators, read_json


class BrewContextTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.validators = load_validators()
        cls.loader = DocumentLoader()

    def setUp(self) -> None:
        self.brew = deepcopy(self.validators["brew.json"].schema["examples"][0])
        self.brew["journal"] = []
        grain = self.brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
        malt = grain[0]
        malt["amount"] = {"value": 4000, "unit": "g"}
        grain[:] = [
            {**malt, "name": "Sugar", "type": "sugar"},
            malt,
            {
                **malt,
                "name": "Flaked oats",
                "grain_group": "flaked",
                "amount": {"value": 0.5, "unit": "kg"},
            },
            {**malt, "name": "Milled Munich", "amount": {"value": 500, "unit": "g"}},
            {**malt, "name": "Volume only", "amount": {"value": 1, "unit": "l"}},
        ]

    def _batch(self, **fields: object) -> Batch:
        return self.loader.batch_payload({"id": "test", "brew": self.brew, **fields})

    def test_selected_grain_uses_full_recipe_indices_and_mixed_units(self) -> None:
        batch = self._batch(
            clarifications={
                "milling_indices": [1],
                "grain_conditioning": {"value": 2, "unit": "%"},
                "chiller_type": "immersion",
            }
        )
        context = build_brew_context(batch)
        self.validators["brew_context.json"].validate(context)
        grain = context["grain"]
        self.assertEqual(grain["total_mass"], {"value": 5, "unit": "kg"})
        self.assertEqual(
            [item["mill"] for item in grain["items"]], [True, False, False]
        )
        self.assertEqual(
            [item["name"] for item in grain["milling_items"]], ["Pale Ale"]
        )
        self.assertEqual(grain["items"][0]["mass"], {"value": 4000, "unit": "g"})
        self.assertEqual(
            grain["conditioning"]["water_mass"], {"value": 80, "unit": "g"}
        )
        self.assertTrue(grain["requires_conditioning"])
        self.assertTrue(context["cooling"]["uses_immersion_chiller"])

    def test_default_and_explicit_empty_selection(self) -> None:
        grain = build_brew_context(self._batch())["grain"]
        self.assertEqual(
            [item["name"] for item in grain["milling_items"]],
            ["Pale Ale", "Milled Munich"],
        )
        self.assertNotIn("conditioning", grain)
        grain = build_brew_context(
            self._batch(
                clarifications={
                    "milling_indices": [],
                    "grain_conditioning": {"value": 2, "unit": "%"},
                }
            )
        )["grain"]
        self.assertFalse(grain["requires_milling"])
        self.assertFalse(grain["requires_conditioning"])

    def test_accepted_water_plan_distinguishes_empty_from_missing(self) -> None:
        self.assertNotIn("salt_additions", build_brew_context(self._batch())["water"])
        water = build_brew_context(
            self._batch(
                water_plan={"salt_additions": {}, "calculated_profiles_mg_l": {}}
            )
        )["water"]
        self.assertEqual(water, {"salt_additions": [], "has_salt_additions": False})

        plan = {
            "sparge_water_volume": {
                "volume": {"value": 8.2, "unit": "l"},
                "temperature": {"value": 20, "unit": "C"},
            },
            "sparge_water_reserve_volume": {
                "volume": {"value": 2.1, "unit": "l"},
                "temperature": {"value": 20, "unit": "C"},
            },
            "calculated_profiles_mg_l": None,
            "salt_additions": {
                "calcium_chloride_anhydrous": {
                    "mash": {"value": 1, "unit": "g"},
                    "sparge": {"value": 520, "unit": "mg"},
                }
            },
        }
        water = build_brew_context(self._batch(water_plan=plan))["water"]
        self.assertNotIn("mash_volume", water)
        self.assertEqual(water["sparge_volume"], plan["sparge_water_volume"])
        self.assertTrue(water["has_salt_additions"])
        self.assertEqual(
            water["salt_additions"],
            [
                {
                    "salt": "calcium_chloride_anhydrous",
                    "vessel": "mash",
                    "mass": {"value": 1, "unit": "g"},
                },
                {
                    "salt": "calcium_chloride_anhydrous",
                    "vessel": "sparge",
                    "mass": {"value": 520, "unit": "mg"},
                },
            ],
        )

    def test_hints_resolve_in_order_and_skip_missing_values(self) -> None:
        context = build_brew_context(self._batch())
        hints = [
            {
                "type": "text",
                "key": "conditioning",
                "args": {"water": "/grain/conditioning/water_mass"},
            },
            {
                "type": "list",
                "source": "/water/salt_additions",
                "item_key": "dose",
                "args": {"mass": "/mass"},
            },
            {
                "type": "list",
                "source": "/grain/milling_items",
                "item_key": "grain",
                "args": {"name": "/name", "mass": "/mass"},
            },
            {
                "type": "text",
                "key": "chiller",
                "args": {"immersion": "/cooling/uses_immersion_chiller"},
            },
        ]
        self.assertEqual(
            resolve_hints(hints, context),
            [
                {
                    "key": "grain",
                    "args": {"name": "Pale Ale", "mass": {"value": 4000, "unit": "g"}},
                },
                {
                    "key": "grain",
                    "args": {
                        "name": "Milled Munich",
                        "mass": {"value": 500, "unit": "g"},
                    },
                },
                {"key": "chiller", "args": {"immersion": False}},
            ],
        )

    def test_legacy_conditioning_hint_uses_the_calculated_mass(self) -> None:
        process = read_json(
            Path(__file__).parent
            / "fixtures"
            / "process-with-separate-measurements.json"
        )
        action = next(
            command
            for stage in process["stages"]
            for command in stage.get("commands", [])
            if command["name"] == "condition_grain"
        )
        context = build_brew_context(
            self._batch(
                clarifications={
                    "milling_indices": [1],
                    "grain_conditioning": {"value": 2, "unit": "%"},
                }
            )
        )
        (hint,) = resolve_hints(action["hints"], context)
        self.assertEqual(hint["key"], "conditioning_instruction")
        self.assertEqual(hint["args"]["water"], {"value": 80, "unit": "g"})
