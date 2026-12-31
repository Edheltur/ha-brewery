import json
from pathlib import Path
from unittest import TestCase

from custom_components.brewery.documents.beerjson_export import export_recipe
from custom_components.brewery.documents.beerjson_import import import_recipe
from custom_components.brewery.documents.process_registry import select_process
from custom_components.brewery.documents.recipe_water import recipe_targets_mg_l
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from custom_components.brewery.domain.calculations.water_reachability import (
    unreachable_ions,
)
from custom_components.brewery.domain.calculations.water_volumes import (
    water_volume_defaults,
)
from custom_components.brewery.domain.quantities import Volume

_FIXTURE = Path(__file__).with_name("fixtures") / "rokada-soda.beerjson.json"


class SodaWaterProfileTest(TestCase):
    def test_rokada_profile_matches_catalog_salts_and_is_reachable(self):
        loader = DocumentLoader()
        recipe = import_recipe(_FIXTURE.read_text(encoding="utf-8"), 0, loader=loader)
        self.assertEqual(recipe["type"], "soda")
        self.assertEqual(recipe["carbonation"], 3)
        ingredients = recipe["ingredients"]
        loaded = loader.recipe_payload({"id": "rokada", "beerjson": recipe})
        self.assertEqual(water_volume_defaults(loaded), (1, 0, 0))
        targets = recipe_targets_mg_l(loaded)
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

    def test_plain_water_preserves_missing_and_zero_carbonation(self):
        loader = DocumentLoader()
        doc = json.loads(_FIXTURE.read_text(encoding="utf-8"))
        (raw,) = doc["beerjson"]["recipes"]
        raw["ingredients"] = {"fermentable_additions": []}
        del raw["carbonation"]
        self.assertNotIn(
            "carbonation", import_recipe(json.dumps(doc), 0, loader=loader)
        )
        raw["carbonation"] = 0
        self.assertEqual(
            import_recipe(json.dumps(doc), 0, loader=loader)["carbonation"], 0
        )

    def test_water_agent_does_not_make_an_unknown_ingredient_a_salt(self):
        loader = DocumentLoader()
        doc = json.loads(_FIXTURE.read_text(encoding="utf-8"))
        (raw,) = doc["beerjson"]["recipes"]
        raw["ingredients"]["miscellaneous_additions"][0]["name"] = "Lactic acid"
        with self.assertRaises(DocumentValidationError) as error:
            import_recipe(json.dumps(doc), 0, loader=loader)
        self.assertTrue(error.exception.path.endswith("miscellaneous_additions[0]"))

    def test_soda_has_one_graph_with_optional_cooling(self):
        loader = DocumentLoader()
        beerjson = import_recipe(_FIXTURE.read_text(encoding="utf-8"), 0, loader=loader)
        recipe = loader.recipe_payload({"id": "rokada", "beerjson": beerjson})
        selected = select_process(loader, recipe, 1, include_preview=True)
        self.assertEqual(selected.selection["mode"], "soda")
        process = selected.process or selected.preview
        self.assertIsNotNone(process)
        stages = {stage["name"]: stage for stage in process["stages"]}
        self.assertEqual(process["initial_stage"], "water_preparation")
        self.assertEqual(
            {
                command["to"]
                for command in stages["water_mineralization"]["commands"]
                if "to" in command
            },
            {"completed", "water_cooling"},
        )
        self.assertIn(
            {"name": "finish_water", "to": "completed"},
            stages["water_cooling"]["commands"],
        )
        self.assertEqual(
            select_process(
                loader,
                recipe,
                1,
                {"mode": "mix", "recipe_id": "rokada", "recipe_revision": 1},
            ).selection,
            {"status": "incompatible_mode", "mode": "mix"},
        )

    def test_rokada_catalog_export_and_reimport(self):
        loader = DocumentLoader()
        beerjson = import_recipe(_FIXTURE.read_text(encoding="utf-8"), 0, loader=loader)
        recipe = loader.recipe_payload({"id": "rokada", "beerjson": beerjson})
        export = export_recipe(recipe, loader=loader)
        self.assertEqual(export.document["beerjson"]["version"], 3.0)
        restored = import_recipe(json.dumps(export.document), 0, loader=loader)
        self.assertEqual(restored["type"], "soda")
        self.assertEqual(restored["batch_size"], beerjson["batch_size"])
        self.assertEqual(restored["carbonation"], beerjson["carbonation"])
        self.assertEqual(restored["ingredients"], beerjson["ingredients"])
        self.assertIn(beerjson["notes"], restored["notes"])
        self.assertNotIn("original_gravity", restored)
        self.assertNotIn("final_gravity", restored)

    def test_schorle_requires_positive_water_and_untimed_juice_by_volume(self):
        loader = DocumentLoader()
        fixture = _FIXTURE.with_name("apple-schorle.beerjson.json")
        for invalid in (
            {"type": "sugar"},
            {"amount": {"unit": "l", "value": 0}},
            {"amount": {"unit": "l", "value": -1}},
            {"amount": {"unit": "kg", "value": 1}},
            {"amount": None},
            {"timing": {"use": "add_to_boil"}},
        ):
            with self.subTest(invalid=invalid):
                doc = json.loads(fixture.read_text(encoding="utf-8"))
                juice = doc["beerjson"]["recipes"][0]["ingredients"][
                    "fermentable_additions"
                ][0]
                juice.update(invalid)
                with self.assertRaises(DocumentValidationError):
                    import_recipe(json.dumps(doc), 0, loader=loader)
        doc = json.loads(fixture.read_text(encoding="utf-8"))
        (source,) = doc["beerjson"]["recipes"]
        source["carbonation"] = 0
        source["ingredients"].pop("water_additions")
        source["ingredients"]["fermentable_additions"][0]["amount"]["value"] = 0.25
        recipe = import_recipe(json.dumps(doc), 0, loader=loader)
        self.assertEqual(recipe["carbonation"], 0)
        self.assertEqual(
            water_volume_defaults(
                loader.recipe_payload({"id": "schorle", "beerjson": recipe})
            ),
            (0.75, 0, 0),
        )
        source["batch_size"]["value"] = 0.25
        with self.assertRaises(DocumentValidationError):
            import_recipe(json.dumps(doc), 0, loader=loader)
