import asyncio
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock, patch

from custom_components.brewery import async_setup_entry, async_unload_entry
from custom_components.brewery.adapters.websocket import (
    _read_recipe_result,
    _recipe_list,
)
from custom_components.brewery.backup import async_post_backup, async_pre_backup
from custom_components.brewery.documents.batch_planning import BatchPlanning
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.documents.recipe_catalog import RecipeCatalog
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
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
            verify_event_loop_thread=Mock(),
            loop=loop,
            config=SimpleNamespace(path=self.root.joinpath),
            config_entries=SimpleNamespace(
                async_forward_entry_setups=AsyncMock(),
                async_unload_platforms=AsyncMock(return_value=True),
            ),
            async_add_executor_job=lambda job, *args: loop.run_in_executor(
                None, job, *args
            ),
        )
        self.entry = SimpleNamespace(async_on_unload=Mock(), add_update_listener=Mock())

    async def test_saved_document_survives_reload(self) -> None:
        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        storage = self.entry.runtime_data
        payload = {"name": "Porter"}
        await storage.async_run(
            lambda store: store.insert("recipe", "porter", payload, summary={})
        )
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

    async def test_incompatible_catalog_format_blocks_setup(self) -> None:
        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        path.parent.mkdir(parents=True)
        with open_document_store(path) as store:
            store.insert("recipe", "id", {"name": "Legacy"}, summary={})
        with closing(sqlite3.connect(path, autocommit=True)) as connection:
            connection.execute("PRAGMA user_version = 9")
        before = path.read_bytes()

        with (
            self.assertRaisesRegex(sqlite.StorageFormatError, "version 9"),
        ):
            await async_setup_entry(self.hass, self.entry)
        self.assertFalse(hasattr(self.entry, "runtime_data"))
        self.assertEqual(path.read_bytes(), before)
        self.assertFalse(path.with_suffix(".sqlite3.v9.bak").exists())

    async def test_v11_projection_migration_preserves_rows_and_rolls_back(self) -> None:
        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        path.parent.mkdir(parents=True)
        with open_document_store(path):
            pass
        fixture = Path(__file__).with_name("fixtures") / "apple-schorle.beerjson.json"
        [source] = json.loads(fixture.read_text())["beerjson"]["recipes"]
        [beer_example] = json.loads((SCHEMAS / "recipe.json").read_text())["examples"]
        beer = beer_example["beerjson"]
        legacy = {**beer, "name": "Legacy soda", "type": "soda", "carbonation": 2.5}
        water = {
            **source,
            "name": "Water",
            "ingredients": {"fermentable_additions": []},
        }
        style = {
            "type": "beer",
            "name": "American Light Lager",
            "category": "Standard American Beer",
            "style_guide": "BJCP 2021",
            "category_number": 1,
            "style_letter": "A",
        }
        authored = {
            "beer": {**beer, "style": style},
            "legacy": legacy,
            "legacy-grain": {
                **legacy,
                "ingredients": {
                    "fermentable_additions": beer["ingredients"][
                        "fermentable_additions"
                    ],
                },
            },
            "legacy-hops": {
                **source,
                "ingredients": {
                    **source["ingredients"],
                    "hop_additions": [
                        {
                            "name": "Cascade",
                            "alpha_acid": {"unit": "%", "value": 6},
                            "amount": {"unit": "g", "value": 10},
                            "timing": {
                                "use": "add_to_boil",
                                "time": {"unit": "min", "value": 30},
                            },
                        }
                    ],
                },
            },
            "mead": {
                **beer,
                "type": "mead",
                "style": {
                    **style,
                    "type": "mead",
                    "name": "Dry Mead",
                    "category": "Traditional Mead",
                    "style_guide": "BJCP Mead 2026",
                },
            },
            "mead-beer-style": {**beer, "type": "mead", "style": style},
            "schorle": source,
            "water": water,
        }
        brew = json.loads((SCHEMAS / "brew.json").read_text())["examples"][0]
        self.assertTrue(brew["journal"])
        batch = DocumentLoader().batch_payload({"id": "batch", "brew": brew})
        rows = [
            ("batch", "batch", json.dumps(batch), json.dumps(batch_summary(batch)), 7)
        ]
        for recipe_id, drink in authored.items():
            summary = {"name": drink["name"]}
            if "style" in drink:
                summary["style"] = {
                    key: drink["style"][key]
                    for key in (
                        "name",
                        "style_guide",
                        "category_number",
                        "style_letter",
                    )
                }
            rows.append(
                (
                    "recipe",
                    recipe_id,
                    json.dumps(
                        {"id": recipe_id, "beerjson": drink},
                        indent=2,
                        ensure_ascii=False,
                    ),
                    json.dumps(summary, ensure_ascii=False),
                    4,
                )
            )

        def read_database(file):
            with closing(sqlite3.connect(file)) as connection:
                return (
                    connection.execute("PRAGMA user_version").fetchone()[0],
                    connection.execute(
                        "SELECT * FROM documents ORDER BY document_type, document_id"
                    ).fetchall(),
                )

        # A corrupt batch fails validation after the recipe summary was rewritten.
        invalid = [(*rows[0][:2], "{}", *rows[0][3:]), *rows[1:]]
        with closing(sqlite3.connect(path, autocommit=True)) as connection:
            connection.executemany(
                "INSERT INTO documents VALUES (?, ?, ?, ?, ?)", invalid
            )
            connection.execute("PRAGMA user_version = 11")
        with self.assertRaises(DocumentValidationError):
            await async_setup_entry(self.hass, self.entry)
        self.assertFalse(hasattr(self.entry, "runtime_data"))
        backup = path.with_suffix(".sqlite3.v11.bak")
        self.assertEqual(read_database(path), (11, invalid))
        self.assertEqual(read_database(backup), (11, invalid))

        with closing(sqlite3.connect(path, autocommit=True)) as connection:
            connection.execute(
                "UPDATE documents SET payload = ? WHERE document_type = 'batch'",
                (rows[0][2],),
            )
        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        version, migrated = read_database(path)
        self.assertEqual(version, 13)
        self.assertEqual(migrated[0], rows[0])
        for current, previous in zip(migrated[1:], rows[1:], strict=True):
            self.assertEqual((*current[:3], current[4]), (*previous[:3], previous[4]))
        summaries = {row[1]: json.loads(row[3]) for row in migrated[1:]}
        for recipe_id in ("legacy", "legacy-grain", "legacy-hops"):
            self.assertEqual(summaries[recipe_id]["drink"], {"drink_type": "soda"})
        self.assertEqual(
            summaries["schorle"]["drink"],
            {"drink_type": "soda", "has_juice": True, "authored_carbonated": True},
        )
        self.assertEqual(
            summaries["water"]["drink"],
            {"drink_type": "soda", "has_juice": False, "authored_carbonated": True},
        )
        self.assertEqual(summaries["beer"]["style"]["bjcp_family"], "beer")
        self.assertEqual(summaries["mead"]["style"]["bjcp_family"], "mead")
        self.assertIsNone(summaries["mead-beer-style"]["style"]["bjcp_family"])
        with closing(sqlite3.connect(path, autocommit=True)) as connection:
            connection.set_authorizer(
                lambda action, table, column, *_: (
                    sqlite3.SQLITE_DENY
                    if (action, table, column)
                    == (sqlite3.SQLITE_READ, "documents", "payload")
                    else sqlite3.SQLITE_OK
                )
            )
            listed = _recipe_list(DocumentStore(connection))
        self.assertEqual([row["id"] for row in listed], list(authored))
        self.assertTrue(all(row["revision"] == 4 for row in listed))
        self.assertEqual(
            [row["glass"] for row in listed],
            [
                "pilsner",
                "unknown",
                "unknown",
                "unknown",
                "mead_glass",
                "mead_glass",
                "highball",
                "tumbler",
            ],
        )
        for row in listed[1:4]:
            self.assertNotIn("carbonated", row)

        self.assertEqual(read_database(backup), (11, rows))
        await async_unload_entry(self.hass, self.entry)
        with patch.dict(sqlite._MIGRATIONS, {11: sqlite._initialize}, clear=True):
            with (
                self.assertRaisesRegex(sqlite.StorageFormatError, "version 13"),
                open_document_store(path),
            ):
                self.fail("v11 binary opened v13")
            with open_document_store(backup) as old:
                self.assertEqual(
                    list(old.list_summaries("recipe")),
                    [(row[1], 4, json.loads(row[3])) for row in rows[1:]],
                )
        self.assertEqual(read_database(path), (13, migrated))

        with open_document_store(path) as store:
            loader = DocumentLoader()
            result = _read_recipe_result(store, "legacy")
            self.assertIsNotNone(result)
            self.assertEqual(result["glass"], "unknown")
            self.assertNotIn("carbonated", result)
            catalog = RecipeCatalog(store, loader)
            document = json.dumps({"beerjson": {"version": 3, "recipes": [legacy]}})
            with self.assertRaisesRegex(
                DocumentValidationError, "Soda does not support hops or cultures"
            ):
                catalog.import_new(document, 0)
            planning = BatchPlanning(store, loader)
            planned = planning.create(
                "legacy",
                "2090-01-01T10:00:00Z",
                mash_water_volume=10,
                sparge_water_volume=0,
                sparge_water_reserve_volume=0,
                expected_recipe_revision=4,
            )
            with self.assertRaisesRegex(
                DocumentValidationError, "Soda does not support hops or cultures"
            ):
                planning.start(
                    planned.payload["id"],
                    expected_revision=1,
                    expected_recipe_revision=4,
                )
            self.assertEqual(planning.read(planned.payload["id"]), planned)

    async def test_backup_restores_started_batch_and_its_revision(self) -> None:
        await async_setup_entry(self.hass, self.entry)
        storage = self.entry.runtime_data
        loader = DocumentLoader()
        brew = json.loads((SCHEMAS / "brew.json").read_text(encoding="utf-8"))[
            "examples"
        ][0]
        batch = loader.batch_payload({"id": "batch", "brew": brew})
        initial = loader.batch_payload({"id": "batch", "brew": {**brew, "journal": []}})
        await storage.async_run(
            lambda store: store.insert(
                "batch", "batch", initial, summary=batch_summary(initial)
            )
        )
        loop = asyncio.get_running_loop()
        writing = asyncio.Event()
        release = Event()

        def save_journal(store: DocumentStore) -> None:
            with store.transaction():
                store.update(
                    "batch",
                    "batch",
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=1,
                )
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
                    "batch",
                    "batch",
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=2,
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
        self.assertEqual(
            await restored.async_run(lambda store: list(store.list_summaries("batch"))),
            [("batch", 2, batch_summary(batch))],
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
            store.insert("recipe", "porter", {"name": "Porter"}, summary={})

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
