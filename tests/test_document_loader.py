import json
import math
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier, Event, Lock, Thread
from unittest.mock import patch

from brew_fixtures import completed_brew_batch

from custom_components.brewery.documents import schema_loader
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from scripts.catalog_validation.schemas import DATA, SCHEMAS


class DocumentLoaderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = DocumentLoader()
        cls.brew_example = json.loads((SCHEMAS / "brew.json").read_text())["examples"][
            0
        ]

    def test_reads_bundled_documents(self) -> None:
        brew = self.loader.brew(json.dumps(self.brew_example))
        recipe = self.loader.recipe(json.dumps(self.brew_example["recipe"]))
        self.assertEqual(brew["recipe"], recipe)
        document = {"beerjson": {"version": 2.06, "recipes": [recipe["beerjson"]]}}
        self.assertEqual(self.loader.beerjson(json.dumps(document)), document)
        self.assertEqual(
            self.loader.process(json.dumps(brew["process"])), brew["process"]
        )
        batch = json.loads((SCHEMAS / "batch.json").read_text())["examples"][0]
        self.assertEqual(self.loader.batch(json.dumps(batch)), batch)

    def test_numeric_types_in_beerjson_reference(self) -> None:
        text = """
            {"beerjson":{"version":2.06,"mashes":[{
                "name":"Single infusion",
                "grain_temperature":{"unit":"C","value":9007199254740993.0},
                "mash_steps":[{
                    "name":"Mash",
                    "type":"temperature",
                    "step_temperature":{"unit":"C","value":65.5},
                    "end_temperature":{"unit":"C","value":1.0000000000000001},
                    "step_time":{"unit":"min","value":6e1}
                }]
            }]}}
        """
        [mash] = self.loader.beerjson(text)["beerjson"]["mashes"]
        grain = mash["grain_temperature"]["value"]
        self.assertIs(type(grain), int)
        self.assertEqual(grain, 9007199254740993)
        [step] = mash["mash_steps"]
        self.assertEqual(step["step_temperature"]["value"], 65.5)
        # The fractional token must stay a float even though it rounds to 1.0.
        end = step["end_temperature"]["value"]
        self.assertIs(type(end), float)
        self.assertEqual(end, 1.0)
        duration = step["step_time"]["value"]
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


class PackagedLoaderTest(unittest.TestCase):
    def test_concurrent_cold_access_publishes_once(self) -> None:
        self._check_concurrent_cold_access(fail_first=False)

    def test_concurrent_cold_access_retries_failed_construction(self) -> None:
        self._check_concurrent_cold_access(fail_first=True)

    def _check_concurrent_cold_access(self, *, fail_first: bool) -> None:
        timeout = 5
        constructing = Event()
        contended = Event()
        release = Event()
        lock = Lock()
        constructed: list[DocumentLoader] = []
        attempts = 0
        workers = []

        class ObservedGuard:
            def __enter__(self) -> None:
                if lock.acquire(blocking=False):
                    return
                contended.set()
                if not lock.acquire(timeout=timeout):
                    raise TimeoutError("Packaged loader guard did not release")

            def __exit__(self, *_exc: object) -> None:
                lock.release()

        def construct() -> DocumentLoader:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                constructing.set()
                self.assertTrue(release.wait(2 * timeout), "First construction held")
                if fail_first:
                    raise OSError("packaged schema unavailable")
            loader = DocumentLoader()
            constructed.append(loader)
            return loader

        def submit() -> Future[DocumentLoader]:
            result: Future[DocumentLoader] = Future()

            def consume() -> None:
                try:
                    result.set_result(schema_loader.packaged_loader())
                except BaseException as error:  # noqa: BLE001 - Propagate worker failures.
                    result.set_exception(error)

            # A broken consumer must not prevent the test process from exiting.
            worker = Thread(target=consume, daemon=True)
            workers.append(worker)
            worker.start()
            return result

        with (
            patch.object(schema_loader, "_packaged_loader", None),
            patch.object(schema_loader, "_packaged_lock", ObservedGuard()),
            patch.object(schema_loader, "DocumentLoader", side_effect=construct),
        ):
            try:
                first = submit()
                self.assertTrue(
                    constructing.wait(timeout), "First consumer never started"
                )
                second = submit()
                self.assertTrue(
                    contended.wait(timeout), "Second consumer never contended"
                )
                self.assertIsNone(schema_loader._packaged_loader)
                release.set()

                if fail_first:
                    with self.assertRaisesRegex(OSError, "packaged schema unavailable"):
                        first.result(timeout)
                shared = second.result(2 * timeout)
                if not fail_first:
                    self.assertIs(first.result(timeout), shared)
                self.assertEqual(attempts, 2 if fail_first else 1)
                self.assertEqual(constructed, [shared])
                self.assertIs(schema_loader._packaged_loader, shared)
                self.assertIs(submit().result(timeout), shared)
                self.assertEqual(attempts, 2 if fail_first else 1)
            finally:
                release.set()
                for worker in workers:
                    worker.join(timeout)

    def test_alternate_directory_and_concurrent_batch_diagnostics(self) -> None:
        loader = schema_loader.packaged_loader()
        with TemporaryDirectory() as directory:
            schemas = Path(directory)
            name = json.loads((SCHEMAS / "name.json").read_text(encoding="utf-8"))
            name["pattern"] = "^alternate only$"
            (schemas / "name.json").write_text(json.dumps(name), encoding="utf-8")
            alternate = DocumentLoader(schemas)
            self.assertTrue(alternate.is_document_name("alternate only"))
            self.assertFalse(loader.is_document_name("alternate only"))
            self.assertTrue(loader.is_document_name("transfer"))
            self.assertFalse(alternate.is_document_name("transfer"))

        invalid_id = {**completed_brew_batch(), "id": 42}
        invalid_time = completed_brew_batch()
        invalid_time["brew"]["planned_at"] = "not a timestamp"
        start = Barrier(2)

        def diagnose(batch, path):
            start.wait(5)
            with self.assertRaises(DocumentValidationError) as text_error:
                loader.batch(json.dumps(batch))
            with self.assertRaises(DocumentValidationError) as memory_error:
                loader.batch_payload(batch)
            self.assertEqual(text_error.exception.path, path)
            self.assertEqual(str(memory_error.exception), str(text_error.exception))

        with ThreadPoolExecutor(max_workers=2) as workers:
            for future in (
                workers.submit(diagnose, invalid_id, "$.id"),
                workers.submit(diagnose, invalid_time, "$.brew.planned_at"),
            ):
                future.result(timeout=5)

        damaged = completed_brew_batch()
        density = next(
            row for row in damaged["brew"]["journal"] if row.get("metric") == "density"
        )
        density["instrument"] = "missing_instrument"
        for validate, value in (
            (loader.batch, json.dumps(damaged)),
            (loader.batch_payload, damaged),
        ):
            with self.assertRaisesRegex(
                ValueError, "Missing instrument snapshot 'missing_instrument'"
            ):
                validate(value)

        valid = completed_brew_batch()
        self.assertEqual(loader.batch_payload(valid), loader.batch(json.dumps(valid)))
