"""Test the brewery document store with temporary SQLite databases."""

import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from custom_components.brewery.domain.storage.sqlite import (
    StorageFormatError,
    StoredDocument,
    open_document_store,
)


class TestDocumentStore(TestCase):
    def setUp(self) -> None:
        directory = self.enterContext(TemporaryDirectory())
        self.path = Path(directory) / "brewery.sqlite3"

    def test_round_trip_after_reopen(self) -> None:
        recipe = {"name": "Пильзнер", "numbers": [9007199254740993, 1.25, "42"]}
        batch = {"brew": None}
        with open_document_store(self.path) as store:
            store.insert("recipe", "shared-id", recipe)
            store.insert("batch", "shared-id", batch)

        with open_document_store(self.path) as store:
            self.assertEqual(
                store.read("recipe", "shared-id"), StoredDocument(recipe, 1)
            )
            self.assertEqual(store.read("batch", "shared-id"), StoredDocument(batch, 1))
            self.assertIsNone(store.read("batch", "missing"))

        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (1,))

    def test_insert_cannot_replace_existing_document(self) -> None:
        with open_document_store(self.path) as store:
            store.insert("recipe", "id", {"name": "Original"})
            with self.assertRaises(sqlite3.IntegrityError):
                store.insert("recipe", "id", {"name": "Replacement"})
            self.assertEqual(
                store.read("recipe", "id"), StoredDocument({"name": "Original"}, 1)
            )

    def test_insert_rejects_nonfinite_numbers(self) -> None:
        with open_document_store(self.path) as store:
            with self.assertRaises(ValueError):
                store.insert("recipe", "id", {"value": float("inf")})
            self.assertIsNone(store.read("recipe", "id"))

    def test_insert_rejects_nonstring_nested_keys(self) -> None:
        with open_document_store(self.path) as store:
            with self.assertRaisesRegex(TypeError, "keys must be strings"):
                store.insert("recipe", "id", {"fields": {1: "A", "1": "B"}})
            self.assertIsNone(store.read("recipe", "id"))

    def test_read_rejects_invalid_stored_json(self) -> None:
        with open_document_store(self.path):
            pass

        with closing(sqlite3.connect(self.path, autocommit=True)) as connection:
            connection.executemany(
                "INSERT INTO documents VALUES ('recipe', ?, ?, 1)",
                [
                    ("overflow", '{"volume":1e400}'),
                    ("duplicate", '{"volume":1,"volume":2}'),
                ],
            )

        with open_document_store(self.path) as store:
            for document_id, error in (
                ("overflow", "non-finite number"),
                ("duplicate", "duplicate JSON key"),
            ):
                with (
                    self.subTest(document_id=document_id),
                    self.assertRaisesRegex(StorageFormatError, error),
                ):
                    store.read("recipe", document_id)

    def test_rejects_newer_format(self) -> None:
        with closing(sqlite3.connect(self.path, autocommit=True)) as connection:
            connection.execute("PRAGMA user_version = 2")

        with (
            self.assertRaisesRegex(StorageFormatError, "version 2"),
            open_document_store(self.path),
        ):
            self.fail("Opened an unsupported format")

        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertIsNone(
                connection.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchone()
            )

    def test_rejects_unversioned_database_with_existing_table(self) -> None:
        with closing(sqlite3.connect(self.path, autocommit=True)) as connection:
            connection.execute("CREATE TABLE unrelated (value TEXT)")

        with (
            self.assertRaisesRegex(StorageFormatError, "Unversioned database"),
            open_document_store(self.path),
        ):
            self.fail("Opened an unrelated database")

        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (0,))
            self.assertEqual(
                connection.execute("SELECT name FROM sqlite_schema").fetchall(),
                [("unrelated",)],
            )
