import json
import math
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from scripts.catalog_validation.schemas import DATA, SCHEMAS


class DocumentLoaderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = DocumentLoader(SCHEMAS)
        cls.brew_example = json.loads((SCHEMAS / "brew.json").read_text())["examples"][
            0
        ]

    def test_reads_beerjson_from_source_checkout(self) -> None:
        recipe = self.brew_example["recipe"]["beerjson"]
        document = {"beerjson": {"version": 2.06, "recipes": [recipe]}}
        self.assertEqual(DocumentLoader().beerjson(json.dumps(document)), document)

    def test_reads_bundled_documents(self) -> None:
        brew = self.loader.brew(json.dumps(self.brew_example))
        recipe = self.loader.recipe(json.dumps(self.brew_example["recipe"]))
        beerjson = self.loader.beerjson(
            json.dumps({"beerjson": {"version": 2.06, "recipes": [recipe["beerjson"]]}})
        )
        self.assertEqual(brew["recipe"], recipe)
        self.assertEqual(beerjson["beerjson"]["recipes"], [recipe["beerjson"]])
        self.assertEqual(
            self.loader.process(json.dumps(brew["process"])), brew["process"]
        )
        batch = json.loads((SCHEMAS / "batch.json").read_text())["examples"][0]
        self.assertEqual(self.loader.batch(json.dumps(batch)), batch)

    def test_numeric_types_in_beerjson_reference(self) -> None:
        text = """
            {"beerjson":{"version":2.06,"mashes":[{
                "name":"Single infusion",
                "grain_temperature":{"unit":"C","value":TEMPERATURE},
                "mash_steps":[{
                    "name":"Mash",
                    "type":"temperature",
                    "step_temperature":{"unit":"C","value":65.0},
                    "step_time":{"unit":"min","value":6e1}
                }]
            }]}}
        """
        for token, expected in (
            ("3", 3),
            ("3.0", 3),
            ("3e0", 3),
            ("-0.0", 0),
            ("9007199254740993.0", 9007199254740993),
            ("3.5", 3.5),
            ("1.0000000000000001", 1.0),
        ):
            with self.subTest(token=token):
                result = self.loader.beerjson(text.replace("TEMPERATURE", token))
                [mash] = result["beerjson"]["mashes"]
                temperature = mash["grain_temperature"]
                self.assertEqual(temperature, {"unit": "C", "value": expected})
                self.assertIs(type(temperature["value"]), type(expected))
                duration = mash["mash_steps"][0]["step_time"]["value"]
                self.assertIs(type(duration), int)
                self.assertEqual(duration, 60)

    def test_in_memory_beerjson_matches_text_normalization_and_error_path(self) -> None:
        step = {
            "name": "Mash \ud83c\udf7a",
            "type": "temperature",
            "step_temperature": {"unit": "C", "value": 65.0},
            "step_time": {"unit": "min", "value": 1.2345678901234568e30},
        }
        mash = {"name": "Mash", "grain_temperature": {"unit": "C", "value": 20.0}}
        document = {
            "beerjson": {"version": 3.0, "mashes": [{**mash, "mash_steps": (step,)}]}
        }
        prepared = self.loader.beerjson_payload(document)
        from_text = self.loader.beerjson(json.dumps(document))
        self.assertEqual(prepared, from_text)
        for version in (prepared, from_text):
            self.assertIs(type(version["beerjson"]["version"]), int)
        [result] = prepared["beerjson"]["mashes"][0]["mash_steps"]
        self.assertEqual(result["step_time"]["value"], 1234567890123456800000000000000)
        self.assertIsInstance(result["step_time"]["value"], int)
        step["step_time"]["value"] = 60.5
        with self.assertRaises(DocumentValidationError) as text_error:
            self.loader.beerjson(json.dumps(document))
        with self.assertRaises(DocumentValidationError) as value_error:
            self.loader.beerjson_payload(document)
        self.assertEqual(value_error.exception.path, text_error.exception.path)

    def test_in_memory_beerjson_rejects_non_json_values_before_schema_validation(
        self,
    ) -> None:
        for value in (math.nan, math.inf, -math.inf):
            with (
                self.subTest(value=value),
                self.assertRaisesRegex(ValueError, "Out of range"),
            ):
                self.loader.beerjson_payload({"beerjson": {"version": value}})
        with self.assertRaisesRegex(TypeError, "keys must be strings"):
            self.loader.beerjson_payload({"beerjson": {1: "not a member"}})
        with self.assertRaisesRegex(ValueError, "non-finite number"):
            self.loader.beerjson('{"beerjson":{"version":1e999}}')
        with self.assertRaisesRegex(ValueError, "duplicate JSON key"):
            self.loader.beerjson('{"beerjson":{"version":3.0,"version":2.06}}')

    def test_exact_integer_in_nested_journal(self) -> None:
        brew = self.brew_example
        index = next(
            i
            for i, entry in enumerate(brew["journal"])
            if "recipe_addition_index" in entry
        )
        journal = [dict(entry) for entry in brew["journal"]]
        journal[index]["recipe_addition_index"] = "NUMBER"
        text = json.dumps({**brew, "journal": journal})

        for token in ("3", "3.0", "3e0"):
            with self.subTest(token=token):
                result = self.loader.brew(text.replace('"NUMBER"', token))
                value = result["journal"][index]["recipe_addition_index"]
                self.assertIs(type(value), int)
                self.assertEqual(value, 3)

        for token in ("1.0000000000000001", '"1"', "true"):
            with (
                self.subTest(token=token),
                self.assertRaisesRegex(
                    DocumentValidationError,
                    rf"\$\.journal\[{index}\]\.recipe_addition_index",
                ),
            ):
                self.loader.brew(text.replace('"NUMBER"', token))

    def test_reports_matching_nested_journal_branch(self) -> None:
        density = {
            "id": "sample",
            "stage": "mash",
            "occurred_at": "2026-12-02T10:00:00+05:00",
            "type": "measurement",
            "metric": "density",
            "value": {"unit": "sg", "value": 1.05},
            "instrument": "hydrometer",
            "temperature": {"unit": "C", "value": 20},
        }
        brew = {**self.brew_example, "journal": [density]}
        with self.assertRaisesRegex(ValueError, "Missing instrument snapshot"):
            self.loader.brew(json.dumps(brew))
        del density["temperature"]
        with self.assertRaisesRegex(
            DocumentValidationError, r"\$\.journal\[0\]\.temperature"
        ):
            self.loader.brew(json.dumps(brew))

        density["metric"] = "densitty"
        with self.assertRaisesRegex(
            DocumentValidationError, r"\$\.journal\[0\]\.metric"
        ):
            self.loader.brew(json.dumps(brew))

    def test_atomic_refractometer_rejects_temperature_on_load(self) -> None:
        catalog = json.loads((DATA / "instruments.json").read_text())
        profile = next(
            item
            for item in catalog["profiles"]
            if item["name"] == "refractometer_brix_atc_32"
        )
        reading = {
            "instrument": profile["name"],
            "value": {"unit": "brix", "value": 12},
        }
        sample = {
            "id": "sample",
            "stage": "boil",
            "occurred_at": self.brew_example["started_at"],
            "type": "sample",
            "refractometer": reading,
        }
        brew = {**self.brew_example, "journal": [sample], "instruments": [profile]}
        self.assertEqual(self.loader.brew(json.dumps(brew))["journal"], [sample])
        temperature = {"unit": "C", "value": 35}
        reading["temperature"] = temperature
        with self.assertRaisesRegex(DocumentValidationError, "temperature"):
            self.loader.brew(json.dumps(brew))

        legacy = {
            "id": sample["id"],
            "stage": sample["stage"],
            "occurred_at": sample["occurred_at"],
            "type": "measurement",
            "metric": "density",
            **reading,
        }
        brew["journal"] = [legacy]
        self.assertEqual(self.loader.brew(json.dumps(brew))["journal"], [legacy])

    def test_reads_water_profiles_without_source_url(self) -> None:
        catalog = json.loads((DATA / "water_profiles.json").read_text())
        self.assertEqual(self.loader.water_profiles(json.dumps(catalog)), catalog)
        catalog["profiles"][0]["source_url"] = "https://example.invalid/"
        with self.assertRaisesRegex(
            DocumentValidationError, r"\$\.profiles\[0\]:.*source_url"
        ):
            self.loader.water_profiles(json.dumps(catalog))

    def test_checks_uri_and_datetime_formats(self) -> None:
        catalog = json.loads((DATA / "bjcp-2021.json").read_text())
        self.loader.bjcp(json.dumps(catalog))
        catalog["source_url"] = "not a URL"
        with self.assertRaisesRegex(DocumentValidationError, r"\$\.source_url"):
            self.loader.bjcp(json.dumps(catalog))
        with self.assertRaisesRegex(DocumentValidationError, r"\$\.planned_at"):
            self.loader.brew(
                '{"recipe_id":"test","journal":[],"planned_at":"2026-12-02T10:00:00"}'
            )

    def test_unresolved_reference_reports_input_path(self) -> None:
        with TemporaryDirectory() as directory:
            schemas = Path(directory)
            (schemas / "recipe.json").write_text(
                json.dumps(
                    {
                        "$schema": "https://json-schema.org/draft/2020-12/schema",
                        "$id": "https://example.invalid/recipe.json",
                        "properties": {"beerjson": {"$ref": "missing.json"}},
                    }
                ),
                encoding="utf-8",
            )
            loader = DocumentLoader(schemas)
            with self.assertRaisesRegex(
                DocumentValidationError,
                r"\$\.beerjson: unresolved schema reference 'missing\.json'",
            ):
                loader.recipe('{"beerjson":{}}')
