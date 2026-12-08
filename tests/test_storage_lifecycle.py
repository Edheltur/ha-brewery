import asyncio
import json
import sqlite3
from contextlib import closing
from functools import partial
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

from custom_components.brewery import async_setup_entry, async_unload_entry
from custom_components.brewery.backup import async_post_backup, async_pre_backup
from custom_components.brewery.documents.batch_planning import BatchPlanning
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from custom_components.brewery.domain.density_pairs import wort_correction_factors
from custom_components.brewery.domain.storage import sqlite
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    StoredDocument,
    open_document_store,
)
from scripts.catalog_validation.schemas import SCHEMAS


class StorageLifecycleTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        loop = asyncio.get_running_loop()
        self.hass = SimpleNamespace(
            data={},
            config=SimpleNamespace(path=self.root.joinpath),
            async_add_executor_job=lambda job, *args: loop.run_in_executor(
                None, job, *args
            ),
        )
        self.entry = SimpleNamespace()

    async def test_saved_document_survives_reload(self) -> None:
        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        storage = self.entry.runtime_data
        payload = {"name": "Porter"}
        await storage.async_run(lambda store: store.insert("recipe", "porter", payload))
        self.assertTrue(await async_unload_entry(self.hass, self.entry))

        self.assertTrue(
            (self.root / ".storage" / "brewery" / "brewery.sqlite3").is_file()
        )
        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        document = await self.entry.runtime_data.async_run(
            lambda store: store.read("recipe", "porter")
        )
        self.assertIsNotNone(document)
        self.assertEqual(document.payload, payload)
        self.assertTrue(await async_unload_entry(self.hass, self.entry))

    async def test_open_error_reaches_caller(self) -> None:
        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        path.mkdir(parents=True)
        with self.assertRaises(sqlite3.OperationalError):
            await async_setup_entry(self.hass, self.entry)
        self.assertFalse(hasattr(self.entry, "runtime_data"))

    async def test_migrates_recipe_and_batch_through_config_entry(self) -> None:
        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        path.parent.mkdir(parents=True)
        examples = {
            kind: json.loads((SCHEMAS / f"{kind}.json").read_text(encoding="utf-8"))[
                "examples"
            ][0]
            for kind in ("recipe", "batch")
        }
        examples["batch"]["water_plan"].pop("calculated_profiles_mg_l")
        legacy = {
            kind: StoredDocument(
                {key: value for key, value in examples[kind].items() if key != "id"}
                | {"legacy_id": examples[kind]["id"]},
                revision,
            )
            for kind, revision in (("recipe", 2), ("batch", 3))
        }
        with open_document_store(path):
            pass
        with closing(sqlite3.connect(path, autocommit=False)) as connection, connection:
            connection.execute("PRAGMA user_version = 3")
            connection.executemany(
                "INSERT INTO documents VALUES (?, ?, ?, ?)",
                [
                    (
                        kind,
                        examples[kind]["id"],
                        json.dumps(document.payload),
                        document.revision,
                    )
                    for kind, document in legacy.items()
                ],
            )

        def restore_id(connection: sqlite3.Connection, kind: str) -> None:
            connection.execute(
                """
                UPDATE documents
                SET payload = json_remove(
                    json_set(payload, '$.id', json_extract(payload, '$.legacy_id')),
                    '$.legacy_id'
                )
                WHERE document_type = ?
                """,
                (kind,),
            )

        def read_documents(
            store: DocumentStore,
        ) -> dict[str, StoredDocument[dict[str, object]] | None]:
            return {
                kind: store.read(kind, payload["id"])
                for kind, payload in examples.items()
            }

        examples["batch"]["water_plan"] = {
            **examples["batch"]["water_plan"],
            "calculated_profiles_mg_l": None,
        }
        expected = {
            kind: StoredDocument(payload, legacy[kind].revision)
            for kind, payload in examples.items()
        }

        with patch.dict(
            sqlite._MIGRATIONS,
            {
                5: partial(restore_id, kind="recipe"),
                6: partial(restore_id, kind="batch"),
            },
        ):
            for opening in ("migration", "reopen"):
                with self.subTest(opening=opening):
                    self.assertTrue(await async_setup_entry(self.hass, self.entry))
                    actual = await self.entry.runtime_data.async_run(read_documents)
                    self.assertEqual(actual, expected)
                    self.assertTrue(await async_unload_entry(self.hass, self.entry))

        with closing(sqlite3.connect(path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (6,))

        backup = path.with_suffix(".sqlite3.v3.bak")
        self.assertTrue(backup.is_file())
        with closing(sqlite3.connect(backup)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (3,))
            self.assertEqual(read_documents(DocumentStore(connection)), legacy)

    async def test_format_four_preserves_documents_and_rejects_downgrade(self) -> None:
        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        path.parent.mkdir(parents=True)
        rows = []
        for kind, revision in (("recipe", 2), ("batch", 7)):
            example = json.loads(
                (SCHEMAS / f"{kind}.json").read_text(encoding="utf-8")
            )["examples"][0]
            rows.append((kind, example["id"], json.dumps(example), revision))
        with open_document_store(path):
            pass
        with closing(sqlite3.connect(path, autocommit=False)) as connection, connection:
            connection.execute("PRAGMA user_version = 4")
            connection.executemany("INSERT INTO documents VALUES (?, ?, ?, ?)", rows)

        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        self.assertTrue(await async_unload_entry(self.hass, self.entry))
        for database, version in ((path, 6), (path.with_suffix(".sqlite3.v4.bak"), 4)):
            with closing(sqlite3.connect(database)) as connection:
                self.assertEqual(
                    connection.execute("PRAGMA user_version").fetchone(), (version,)
                )
                self.assertCountEqual(
                    connection.execute("SELECT * FROM documents").fetchall(), rows
                )

        format_four = {
            version: migrate
            for version, migrate in sqlite._MIGRATIONS.items()
            if version <= 4
        }
        with (
            patch.dict(sqlite._MIGRATIONS, format_four, clear=True),
            self.assertRaisesRegex(sqlite.StorageFormatError, "version 6"),
            open_document_store(path),
        ):
            self.fail("Opened a format-six database with the format-four runner")

    async def test_format_five_preserves_unpaired_wort_readings_and_backup(
        self,
    ) -> None:
        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        path.parent.mkdir(parents=True)
        loader = DocumentLoader()
        brew = json.loads((SCHEMAS / "brew.json").read_text(encoding="utf-8"))[
            "examples"
        ][0]
        profiles = loader.instruments(
            (SCHEMAS.parent / "data" / "instruments.json").read_text(encoding="utf-8")
        )
        hydrometer = "as3_0_25"
        refractometer = "refractometer_brix_atc_32"
        brew["instruments"] = [profiles[hydrometer], profiles[refractometer]]
        to_boil = next(
            index
            for index, entry in enumerate(brew["journal"])
            if entry["type"] == "transition" and entry["to"] == "boil"
        )
        brew["journal"] = brew["journal"][: to_boil + 1]
        occurred_at = brew["journal"][-1]["occurred_at"]
        brew["journal"].extend(
            {
                "id": entry_id,
                "type": "measurement",
                "stage": "boil",
                "metric": "density",
                "checkpoint": "start",
                "occurred_at": occurred_at,
                "instrument": instrument,
                "value": {"value": value, "unit": "brix"},
                "temperature": {"value": 20, "unit": "C"},
            }
            for entry_id, instrument, value in (
                ("hydro", hydrometer, 12),
                ("optical", refractometer, 12.6),
            )
        )
        batch = loader.batch_payload({"id": "batch", "brew": brew})
        recipe = json.loads((SCHEMAS / "recipe.json").read_text(encoding="utf-8"))[
            "examples"
        ][0]
        rows = [
            ("recipe", recipe["id"], json.dumps(recipe), 2),
            ("batch", batch["id"], json.dumps(batch), 7),
        ]
        format_five = {
            version: migrate
            for version, migrate in sqlite._MIGRATIONS.items()
            if version <= 5
        }
        with patch.dict(sqlite._MIGRATIONS, format_five, clear=True):
            with open_document_store(path):
                pass
            with (
                closing(sqlite3.connect(path, autocommit=False)) as connection,
                connection,
            ):
                self.assertEqual(
                    connection.execute("PRAGMA user_version").fetchone(), (5,)
                )
                connection.executemany(
                    "INSERT INTO documents VALUES (?, ?, ?, ?)", rows
                )

        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        migrated = await self.entry.runtime_data.async_run(
            lambda store: BatchPlanning(store, loader).read(batch["id"])
        )
        self.assertEqual(migrated, StoredDocument(batch, revision=7))
        assert migrated is not None
        started = migrated.payload["brew"]
        assert "started_at" in started
        self.assertEqual(started["instruments"], brew["instruments"])
        self.assertEqual(wort_correction_factors(started), ())
        self.assertTrue(await async_unload_entry(self.hass, self.entry))

        backup = path.with_suffix(".sqlite3.v5.bak")
        self.assertTrue(backup.is_file())
        for database, version in ((backup, 5), (path, 6)):
            with closing(sqlite3.connect(database)) as connection:
                self.assertEqual(
                    connection.execute("PRAGMA user_version").fetchone(), (version,)
                )
                self.assertCountEqual(
                    connection.execute("SELECT * FROM documents").fetchall(), rows
                )

        with (
            patch.dict(sqlite._MIGRATIONS, format_five, clear=True),
            self.assertRaisesRegex(sqlite.StorageFormatError, "version 6"),
            open_document_store(path),
        ):
            self.fail("Opened a format-six database with the format-five runner")

    async def test_incompatible_volume_format_blocks_setup(self) -> None:
        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        path.parent.mkdir(parents=True)
        with open_document_store(path) as store:
            store.insert("recipe", "id", {"name": "Legacy"})
        with closing(sqlite3.connect(path, autocommit=True)) as connection:
            connection.execute("PRAGMA user_version = 1")
        before = path.read_bytes()

        with (
            patch.dict(sqlite._MIGRATIONS, {1: lambda connection: None}),
            self.assertRaisesRegex(sqlite.StorageFormatError, "version 1"),
        ):
            await async_setup_entry(self.hass, self.entry)
        self.assertFalse(hasattr(self.entry, "runtime_data"))
        self.assertEqual(path.read_bytes(), before)
        self.assertFalse(path.with_suffix(".sqlite3.v1.bak").exists())

    async def test_invalid_migrated_document_blocks_setup(self) -> None:
        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        path.parent.mkdir(parents=True)
        with open_document_store(path) as store:
            store.insert("recipe", "id", {"name": "Legacy"})
        with closing(sqlite3.connect(path, autocommit=True)) as connection:
            connection.execute("PRAGMA user_version = 5")

        def migrate(connection: sqlite3.Connection) -> None:
            connection.execute("UPDATE documents SET payload = '{}'")

        with (
            patch.dict(sqlite._MIGRATIONS, {6: migrate}),
            self.assertRaises(DocumentValidationError),
        ):
            await async_setup_entry(self.hass, self.entry)
        self.assertFalse(hasattr(self.entry, "runtime_data"))

        with closing(sqlite3.connect(path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (5,))
        with closing(sqlite3.connect(path)) as connection:
            document = DocumentStore(connection).read("recipe", "id")
            self.assertIsNotNone(document)
            self.assertEqual(document.payload, {"name": "Legacy"})

    async def test_backup_restores_started_batch_and_its_revision(self) -> None:
        await async_setup_entry(self.hass, self.entry)
        storage = self.entry.runtime_data
        loader = DocumentLoader()
        brew = json.loads((SCHEMAS / "brew.json").read_text(encoding="utf-8"))[
            "examples"
        ][0]
        batch = loader.batch_payload({"id": "batch", "brew": brew})
        initial = loader.batch_payload({"id": "batch", "brew": {**brew, "journal": []}})
        await storage.async_run(lambda store: store.insert("batch", "batch", initial))
        loop = asyncio.get_running_loop()
        writing = asyncio.Event()
        release = Event()

        def save_journal(store: DocumentStore) -> None:
            with store.transaction():
                store.update("batch", "batch", batch, expected_revision=1)
                loop.call_soon_threadsafe(writing.set)
                if not release.wait(timeout=5):
                    raise TimeoutError("Test did not release the storage worker")

        write = asyncio.create_task(storage.async_run(save_journal))
        try:
            await asyncio.wait_for(writing.wait(), timeout=5)
            prepare = asyncio.create_task(async_pre_backup(self.hass))
            await asyncio.sleep(0)
            self.assertFalse(prepare.done())
        finally:
            release.set()

        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        backup = self.root / "backup.sqlite3"
        try:
            await asyncio.wait_for(prepare, timeout=5)
            await write
            await async_unload_entry(self.hass, self.entry)
            reload_entry = asyncio.create_task(async_setup_entry(self.hass, self.entry))
            await asyncio.sleep(0)
            self.assertFalse(reload_entry.done())
            copyfile(path, backup)
        finally:
            await async_post_backup(self.hass)

        self.assertTrue(await asyncio.wait_for(reload_entry, timeout=5))

        def continue_batch(store: DocumentStore) -> int:
            with store.transaction():
                return store.update(
                    "batch", "batch", batch, expected_revision=2
                ).revision

        self.assertEqual(await self.entry.runtime_data.async_run(continue_batch), 3)
        await async_unload_entry(self.hass, self.entry)

        backup.replace(path)
        await async_setup_entry(self.hass, self.entry)
        restored = self.entry.runtime_data
        self.assertEqual(
            await restored.async_run(
                lambda store: BatchPlanning(store, loader).read("batch")
            ),
            StoredDocument(batch, revision=2),
        )
        self.assertEqual(await restored.async_run(continue_batch), 3)
        await async_unload_entry(self.hass, self.entry)

    async def test_backup_timeout_only_resumes_its_own_pause(self) -> None:
        await async_setup_entry(self.hass, self.entry)
        storage = self.entry.runtime_data
        loop = asyncio.get_running_loop()

        with patch.object(loop, "call_later") as schedule:
            await async_pre_backup(self.hass)
            first_timer = schedule.return_value
            delay, first_timeout = schedule.call_args.args
            self.assertEqual(delay, 30 * 60)

        read = asyncio.create_task(
            storage.async_run(lambda store: store.list_documents("batch"))
        )
        await asyncio.sleep(0)
        self.assertFalse(read.done())
        await async_post_backup(self.hass)
        first_timer.cancel.assert_called_once_with()
        self.assertEqual(await asyncio.wait_for(read, timeout=5), [])

        with patch.object(loop, "call_later") as schedule:
            await async_pre_backup(self.hass)
            delay, second_timeout = schedule.call_args.args
            self.assertEqual(delay, 30 * 60)

        read = asyncio.create_task(
            storage.async_run(lambda store: store.list_documents("batch"))
        )
        await asyncio.sleep(0)
        first_timeout()
        await asyncio.sleep(0)
        self.assertFalse(read.done())
        second_timeout()
        self.assertEqual(await asyncio.wait_for(read, timeout=5), [])
        await async_unload_entry(self.hass, self.entry)

    async def test_unload_drains_cancelled_callers_worker(self) -> None:
        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        storage = self.entry.runtime_data
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()

        def write_document(store: DocumentStore) -> None:
            loop.call_soon_threadsafe(started.set)
            if not release.wait(timeout=5):
                raise TimeoutError("Test did not release the storage worker")
            store.insert("recipe", "porter", {"name": "Porter"})

        operation = asyncio.create_task(storage.async_run(write_document))
        try:
            await asyncio.wait_for(started.wait(), timeout=5)
            operation.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await operation

            unload = asyncio.create_task(async_unload_entry(self.hass, self.entry))
            await asyncio.sleep(0)
            self.assertFalse(unload.done())
            with self.assertRaisesRegex(RuntimeError, "unloaded"):
                await storage.async_run(write_document)
        finally:
            release.set()

        self.assertTrue(await asyncio.wait_for(unload, timeout=5))
