import asyncio
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

from custom_components.brewery import async_setup_entry, async_unload_entry
from custom_components.brewery.documents.schema_loader import DocumentValidationError
from custom_components.brewery.domain.storage import sqlite
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    open_document_store,
)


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

    async def test_invalid_migrated_document_blocks_setup(self) -> None:
        path = self.root / ".storage" / "brewery" / "brewery.sqlite3"
        path.parent.mkdir(parents=True)
        with open_document_store(path) as store:
            store.insert("recipe", "id", {"name": "Legacy"})

        def migrate(connection: sqlite3.Connection) -> None:
            connection.execute("UPDATE documents SET payload = '{}'")

        with (
            patch.dict(sqlite._MIGRATIONS, {2: migrate}),
            self.assertRaises(DocumentValidationError),
        ):
            await async_setup_entry(self.hass, self.entry)
        self.assertFalse(hasattr(self.entry, "runtime_data"))

        with closing(sqlite3.connect(path)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone(), (1,))
        with open_document_store(path) as store:
            document = store.read("recipe", "id")
            self.assertIsNotNone(document)
            self.assertEqual(document.payload, {"name": "Legacy"})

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
