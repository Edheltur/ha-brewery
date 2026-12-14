"""Test the brewery document store with temporary SQLite databases."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest import TestCase
from unittest.mock import patch

from custom_components.brewery.domain.storage import sqlite
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    RevisionConflictError,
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
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (7,))

    def test_only_one_command_can_update_the_same_revision(self) -> None:
        with open_document_store(self.path) as store:
            store.insert("recipe", "id", {"name": "Original"})

        start = Barrier(2, timeout=5)

        def update(name: str) -> tuple[bool, StoredDocument[dict[str, object]] | None]:
            with open_document_store(self.path) as store:
                start.wait()
                try:
                    with store.transaction():
                        updated = store.update(
                            "recipe", "id", {"name": name}, expected_revision=1
                        )
                except RevisionConflictError as err:
                    return False, err.current
                return True, updated

        with ThreadPoolExecutor(max_workers=2) as executor:
            first, second = executor.map(update, ("First", "Second"))

        self.assertNotEqual(first[0], second[0])
        winner = first[1] if first[0] else second[1]
        name = "First" if first[0] else "Second"
        self.assertEqual(winner, StoredDocument({"name": name}, 2))
        self.assertEqual(first[1], second[1])
        with open_document_store(self.path) as store:
            self.assertEqual(store.read("recipe", "id"), winner)

    def test_update_returns_snapshot_of_persisted_payload(self) -> None:
        ingredients = ["Malt"]
        with open_document_store(self.path) as store:
            store.insert("recipe", "id", {})
            with store.transaction():
                updated = store.update(
                    "recipe", "id", {"ingredients": ingredients}, expected_revision=1
                )
            ingredients.append("Hops")

            self.assertEqual(updated, StoredDocument({"ingredients": ["Malt"]}, 2))
            self.assertEqual(updated, store.read("recipe", "id"))

    def test_command_error_rolls_back_payload_and_revision(self) -> None:
        original = StoredDocument({"name": "Original"}, 1)
        with open_document_store(self.path) as store:
            store.insert("recipe", "id", original.payload)
            with (
                self.assertRaisesRegex(ValueError, "command failed"),
                store.transaction(),
            ):
                store.update("recipe", "id", {"name": "Changed"}, expected_revision=1)
                raise ValueError("command failed")

            self.assertEqual(store.read("recipe", "id"), original)
            with store.transaction():
                saved = store.update(
                    "recipe", "id", {"name": "Retried"}, expected_revision=1
                )
            self.assertEqual(saved, StoredDocument({"name": "Retried"}, 2))

    def test_commit_error_rolls_back_and_releases_writer(self) -> None:
        original = StoredDocument({"name": "Original"}, 1)
        with open_document_store(self.path) as store:
            store.insert("recipe", "id", original.payload)

        with (
            closing(sqlite3.connect(self.path, autocommit=True, timeout=0)) as writer,
            closing(sqlite3.connect(self.path, autocommit=True)) as reader,
        ):
            store = DocumentStore(writer)
            reader.execute("BEGIN")
            reader.execute("SELECT payload FROM documents").fetchone()

            with (
                self.assertRaisesRegex(sqlite3.OperationalError, "database is locked"),
                store.transaction(),
            ):
                staged = store.update(
                    "recipe", "id", {"name": "Changed"}, expected_revision=1
                )
                self.assertEqual(store.read("recipe", "id"), staged)
            self.assertEqual(staged, StoredDocument({"name": "Changed"}, 2))
            self.assertFalse(writer.in_transaction)
            reader.execute("ROLLBACK")

            self.assertEqual(store.read("recipe", "id"), original)
            with store.transaction():
                saved = store.update(
                    "recipe", "id", {"name": "Retried"}, expected_revision=1
                )
            self.assertEqual(saved, StoredDocument({"name": "Retried"}, 2))

    def test_update_requires_command_transaction(self) -> None:
        with open_document_store(self.path) as store:
            store.insert("recipe", "id", {})
            with self.assertRaisesRegex(RuntimeError, "requires a write transaction"):
                store.update("recipe", "id", {"name": "Changed"}, expected_revision=1)
            self.assertEqual(store.read("recipe", "id"), StoredDocument({}, 1))

    def test_update_reports_missing_document_as_conflict(self) -> None:
        with open_document_store(self.path) as store:
            with self.assertRaises(RevisionConflictError) as error, store.transaction():
                store.update("recipe", "missing", {}, expected_revision=1)
            self.assertIsNone(error.exception.current)
            self.assertIsNone(store.read("recipe", "missing"))

    def test_replace_checks_stored_revision_before_encoding(self) -> None:
        with open_document_store(self.path) as store:
            store.insert("recipe", "id", {"name": "Original"})
            with store.transaction():
                store.read("recipe", "id")
                self.assertEqual(
                    store.replace(
                        "recipe", "id", {"name": "Changed"}, expected_revision=1
                    ),
                    2,
                )
                for document_id, current in (
                    ("id", StoredDocument({"name": "Changed"}, 2)),
                    ("missing", None),
                ):
                    with self.subTest(document_id=document_id):
                        with self.assertRaises(RevisionConflictError) as error:
                            store.replace(
                                "recipe",
                                document_id,
                                {"invalid": float("nan")},
                                expected_revision=1,
                            )
                        self.assertEqual(error.exception.current, current)

    def test_replace_rejects_normalized_key_collision_before_writing(self) -> None:
        scalar = "\U0001f37a"
        pair = "\ud83c\udf7a"
        invalid = {"items": ({"fields": {scalar: 1, pair: 2}},)}
        original = StoredDocument({"name": "Original"}, 1)
        with open_document_store(self.path) as store:
            store.insert("recipe", "id", original.payload)
            # Catch the rejection inside the transaction so it will commit.
            with store.transaction():
                with self.assertRaisesRegex(ValueError, "duplicate JSON key"):
                    store.replace("recipe", "id", invalid, expected_revision=1)
                for document_id, current in (("id", original), ("missing", None)):
                    with self.subTest(document_id=document_id):
                        with self.assertRaises(RevisionConflictError) as error:
                            store.replace(
                                "recipe", document_id, invalid, expected_revision=2
                            )
                        self.assertEqual(error.exception.current, current)

        with open_document_store(self.path) as store:
            self.assertEqual(store.read("recipe", "id"), original)
            self.assertIsNone(store.read("recipe", "missing"))
            with store.transaction():
                self.assertEqual(
                    store.replace(
                        "recipe",
                        "id",
                        {"fields": {pair: 2, "β": 3}},
                        expected_revision=1,
                    ),
                    2,
                )
        with open_document_store(self.path) as store:
            self.assertEqual(
                store.read("recipe", "id"),
                StoredDocument({"fields": {scalar: 2, "β": 3}}, 2),
            )

    def test_read_transaction_keeps_snapshot_and_allows_writer_to_begin(self) -> None:
        with (
            open_document_store(self.path) as reader,
            open_document_store(self.path) as writer,
        ):
            reader.insert("batch", "id", {"recipe_id": "recipe"})
            reader.insert("recipe", "recipe", {"name": "Old"})
            with ExitStack() as pending_write, reader.read_transaction():
                batch = reader.read("batch", "id")
                assert batch is not None
                recipe_id = batch.payload["recipe_id"]
                assert isinstance(recipe_id, str)
                pending_write.enter_context(writer.transaction())
                writer.replace(
                    "recipe", recipe_id, {"name": "New"}, expected_revision=1
                )
                self.assertEqual(
                    reader.read("recipe", recipe_id),
                    StoredDocument({"name": "Old"}, 1),
                )
            self.assertEqual(
                reader.read("recipe", "recipe"), StoredDocument({"name": "New"}, 2)
            )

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
            connection.execute("PRAGMA user_version = 8")

        with (
            self.assertRaisesRegex(StorageFormatError, "version 8"),
            open_document_store(self.path),
        ):
            self.fail("Opened an unsupported format")

        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (8,))
            self.assertIsNone(
                connection.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchone()
            )

    def test_rejects_previous_format_without_modifying_it(self) -> None:
        with closing(sqlite3.connect(self.path, autocommit=True)) as connection:
            connection.execute("CREATE TABLE documents (payload TEXT)")
            connection.execute("INSERT INTO documents VALUES ('original')")
            connection.execute("PRAGMA user_version = 2")
        with (
            self.assertRaisesRegex(StorageFormatError, "version 2"),
            open_document_store(self.path),
        ):
            self.fail("Opened the previous storage format")
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertEqual(
                connection.execute("SELECT payload FROM documents").fetchone(),
                ("original",),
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


class TestStorageMigrations(TestCase):
    def setUp(self) -> None:
        directory = self.enterContext(TemporaryDirectory())
        self.path = Path(directory) / "brewery.sqlite3"
        self.backup = self.path.with_suffix(".sqlite3.v2.bak")
        writer = self.enterContext(closing(sqlite3.connect(self.path, autocommit=True)))
        writer.execute("PRAGMA journal_mode = WAL")
        writer.execute(
            "CREATE TABLE documents (document_type, document_id, payload, revision)"
        )
        writer.execute(
            """INSERT INTO documents VALUES ('recipe', 'id', '{"name":"Old"}', 7)"""
        )
        writer.execute("PRAGMA user_version = 2")
        self.enterContext(patch.object(sqlite, "_FIRST_SUPPORTED_VERSION", 2))
        self.enterContext(
            patch.dict(
                sqlite._MIGRATIONS,
                {2: sqlite._initialize, 3: self._upgrade_to_v3},
                clear=True,
            )
        )

    @staticmethod
    def _upgrade_to_v3(connection: sqlite3.Connection) -> None:
        connection.execute("ALTER TABLE documents ADD COLUMN migrated INTEGER")
        connection.execute(
            """UPDATE documents SET payload = '{"name":"Updated"}', migrated = 1"""
        )

    def _validate_document(self, document_type: str, payload: str) -> None:
        self.assertEqual(document_type, "recipe")
        self.assertEqual(payload, '{"name":"Updated"}')

    def test_upgrades_once_and_leaves_restorable_backup(self) -> None:
        with open_document_store(
            self.path, validate_document=self._validate_document
        ) as store:
            self.assertEqual(
                store.read("recipe", "id"), StoredDocument({"name": "Updated"}, 7)
            )

        with open_document_store(self.path) as store:
            self.assertEqual(
                store.read("recipe", "id"), StoredDocument({"name": "Updated"}, 7)
            )

        with closing(sqlite3.connect(self.backup)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertEqual(
                connection.execute(
                    "SELECT payload, revision FROM documents"
                ).fetchone(),
                ('{"name":"Old"}', 7),
            )

    def test_error_rolls_back_the_chain_and_allows_retry(self) -> None:
        def fail(connection: sqlite3.Connection) -> None:
            connection.execute("DELETE FROM documents")
            raise RuntimeError("migration failed")

        with (
            patch.dict(sqlite._MIGRATIONS, {4: fail}),
            self.assertRaisesRegex(RuntimeError, "migration failed"),
            open_document_store(self.path, validate_document=self._validate_document),
        ):
            self.fail("Opened after a failed migration")

        self.assertTrue(self.backup.is_file())
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertEqual(
                connection.execute("SELECT * FROM documents").fetchall(),
                [("recipe", "id", '{"name":"Old"}', 7)],
            )

        with open_document_store(
            self.path, validate_document=self._validate_document
        ) as store:
            self.assertEqual(
                store.read("recipe", "id"), StoredDocument({"name": "Updated"}, 7)
            )

    def test_missing_step_leaves_database_intact(self) -> None:
        with (
            patch.dict(
                sqlite._MIGRATIONS,
                {2: sqlite._MIGRATIONS[2], 4: self._upgrade_to_v3},
                clear=True,
            ),
            self.assertRaisesRegex(
                StorageFormatError, "Missing storage migration to version 3"
            ),
            open_document_store(self.path),
        ):
            self.fail("Opened after skipping a migration")
        self.assertFalse(self.backup.exists())

    def test_backup_failure_prevents_migration(self) -> None:
        self.backup.mkdir()
        with self.assertRaises(IsADirectoryError), open_document_store(self.path):
            self.fail("Opened after a failed backup")

        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (2,))
            self.assertEqual(
                connection.execute("SELECT * FROM documents").fetchall(),
                [("recipe", "id", '{"name":"Old"}', 7)],
            )
