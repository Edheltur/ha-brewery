import json
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from custom_components.brewery.adapters.planning import active_brews
from custom_components.brewery.documents.recipe_catalog import RecipeCatalog
from custom_components.brewery.documents.recipe_water import water_addition_mg_l
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from custom_components.brewery.domain.storage.sqlite import (
    RevisionConflictError,
    StorageFormatError,
    open_document_store,
)
from scripts.catalog_validation.schemas import SCHEMAS


class RecipeCatalogTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = DocumentLoader(SCHEMAS)
        cls.example = json.loads((SCHEMAS / "recipe.json").read_text())["examples"][0]

    def setUp(self) -> None:
        directory = self.enterContext(TemporaryDirectory())
        self.path = Path(directory) / "brewery.db"

    def test_author_water_suggestion_skips_only_unrepresentable_ion(self) -> None:
        extreme = 10**400
        water = {
            "name": "Mash water",
            "calcium": {"value": extreme, "unit": "mg/l"},
            "magnesium": {"value": 0, "unit": "ppm"},
            "sodium": {"value": 10, "unit": "mg/l"},
            "chloride": {"value": 50, "unit": "mg/l"},
            "sulfate": {"value": 150_000, "unit": "ppb"},
            "bicarbonate": {"value": 30, "unit": "ppm"},
        }
        beerjson = self.example["beerjson"]
        document = {
            **self.example,
            "beerjson": {
                **beerjson,
                "ingredients": {
                    **beerjson["ingredients"],
                    "water_additions": [water],
                },
            },
        }
        recipe = self.loader.recipe_payload(document)
        addition = recipe["beerjson"]["ingredients"]["water_additions"][0]
        self.assertEqual(
            water_addition_mg_l(addition),
            {
                "magnesium": 0,
                "sodium": 10,
                "chloride": 50,
                "sulfate": 150,
                "bicarbonate": 30,
            },
        )
        self.assertEqual(addition["calcium"], {"value": extreme, "unit": "mg/l"})

    def test_import_and_list_after_reopening(self) -> None:
        first = self.example["beerjson"]
        selected = {**first, "batch_size": {"value": 4.5, "unit": "gal"}}
        with open_document_store(self.path) as store:
            catalog = RecipeCatalog(store, self.loader)
            self.assertEqual(catalog.list(), [])
            created = catalog.import_new(_beerjson(first, selected), 1)
            other = catalog.import_new(_beerjson(first), 0)
            store.insert("batch", "other", {})

        with open_document_store(self.path) as store:
            catalog = RecipeCatalog(store, self.loader)
            self.assertNotEqual(created.payload["id"], other.payload["id"])
            self.assertEqual(created.revision, 1)
            self.assertEqual(created.payload["beerjson"], selected)
            self.assertNotIn("target_ions", created.payload)
            self.assertEqual(catalog.read(str(created.payload["id"])), created)
            self.assertEqual(catalog.read("missing"), None)
            expected = sorted(
                [created, other], key=lambda item: str(item.payload["id"])
            )
            self.assertEqual(catalog.list(), expected)

    def test_reimport_keeps_local_ions_and_rejects_stale_revision(self) -> None:
        original = self.example["beerjson"]
        updated = {**original, "name": "Revised"}
        recipe_id = self.example["id"]
        with open_document_store(self.path) as store:
            store.insert("recipe", recipe_id, self.example)
            catalog = RecipeCatalog(store, self.loader)
            result = catalog.reimport(
                recipe_id, _beerjson(updated), 0, expected_revision=1
            )

            with self.assertRaises(RevisionConflictError) as conflict:
                catalog.reimport(recipe_id, _beerjson(original), 0, expected_revision=1)

            self.assertEqual(conflict.exception.current, result)

        with open_document_store(self.path) as store:
            catalog = RecipeCatalog(store, self.loader)
            self.assertEqual(result.revision, 2)
            self.assertEqual(result.payload, {**self.example, "beerjson": updated})
            self.assertEqual(catalog.read(recipe_id), result)
            self.assertEqual(catalog.list(), [result])

    def test_invalid_import_and_missing_reimport_leave_catalog_unchanged(self) -> None:
        raw = _beerjson(self.example["beerjson"])
        with open_document_store(self.path) as store:
            catalog = RecipeCatalog(store, self.loader)
            with self.assertRaises(DocumentValidationError):
                catalog.import_new(raw, 1)

            with self.assertRaises(RevisionConflictError):
                catalog.reimport("missing", raw, 0, expected_revision=1)

            self.assertEqual(catalog.list(), [])
            created = catalog.import_new(raw, 0)
            recipe_id = str(created.payload["id"])

            with self.assertRaises(DocumentValidationError):
                catalog.reimport(recipe_id, raw, 1, expected_revision=1)

            self.assertEqual(catalog.read(recipe_id), created)

    def test_invalid_stored_fields_abort_reimport_without_changing_revision(
        self,
    ) -> None:
        raw = _beerjson(self.example["beerjson"])
        recipe_id = self.example["id"]
        with open_document_store(self.path) as store:
            store.insert("recipe", recipe_id, {**self.example, "target_ions": {}})
            original = store.read("recipe", recipe_id)
            catalog = RecipeCatalog(store, self.loader)
            with self.assertRaises(StorageFormatError):
                catalog.read(recipe_id)
            with self.assertRaises(StorageFormatError):
                catalog.list()
            with self.assertRaises(StorageFormatError):
                catalog.reimport(recipe_id, raw, 0, expected_revision=1)
            self.assertEqual(store.read("recipe", recipe_id), original)

    def test_archive_reads_report_corrupt_linked_and_unrelated_batches(self) -> None:
        recipe_id = self.example["id"]
        with open_document_store(self.path) as store:
            store.insert("recipe", recipe_id, self.example)
            catalog = RecipeCatalog(store, self.loader)
            for linked_id in (recipe_id, "unrelated"):
                for syntax_error in (False, True):
                    with self.subTest(linked_id=linked_id, syntax_error=syntax_error):
                        payload = json.dumps({"brew": {"recipe_id": linked_id}})
                        if syntax_error:
                            payload = payload[:-1]
                        with closing(
                            sqlite3.connect(self.path, autocommit=True)
                        ) as raw:
                            raw.execute(
                                "INSERT INTO documents VALUES ('batch', 'bad', ?, 1)",
                                (payload,),
                            )
                            error = (
                                StorageFormatError
                                if syntax_error
                                else DocumentValidationError
                            )
                            with self.assertRaises(error):
                                active_brews(store, self.loader)
                            with self.assertRaises(error):
                                catalog.delete(recipe_id, expected_revision=1)
                            self.assertIsNotNone(catalog.read(recipe_id))
                            raw.execute(
                                "DELETE FROM documents WHERE document_id = 'bad'"
                            )

    def _insert_raw_time(self, token: str) -> str:
        recipe_id = self.example["id"]
        recipe = {
            **self.example,
            "beerjson": {
                **self.example["beerjson"],
                "boil": {"boil_time": {"value": "raw_time_token", "unit": "min"}},
            },
        }
        payload = json.dumps(recipe).replace('"raw_time_token"', token)
        with open_document_store(self.path):
            pass
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute(
                "INSERT INTO documents (document_type, document_id, payload, revision) "
                "VALUES (?, ?, ?, 1)",
                ("recipe", recipe_id, payload),
            )
        return recipe_id

    def test_read_and_list_normalize_integral_decimal_tokens(self) -> None:
        recipe_id = self._insert_raw_time("60.0")
        with open_document_store(self.path) as store:
            catalog = RecipeCatalog(store, self.loader)
            for record in (catalog.read(recipe_id), catalog.list()[0]):
                assert record is not None
                value = record.payload["beerjson"]["boil"]["boil_time"]["value"]
                self.assertIs(type(value), int)
                self.assertEqual(value, 60)


def _beerjson(*recipes: dict[str, object]) -> str:
    return json.dumps({"beerjson": {"version": 2.06, "recipes": recipes}})
