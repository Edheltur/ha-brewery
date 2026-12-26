"""Run SQLite document operations in the Home Assistant executor."""

import asyncio
from functools import cache, partial
from typing import TYPE_CHECKING, Any

from homeassistant.util.hass_dict import HassKey

from ..documents.schema_loader import DocumentLoader  # noqa: TID252
from ..domain.storage.sqlite import (  # noqa: TID252
    DocumentStore,
    StorageFormatError,
    open_document_store,
)
from .catalog_events import prepare_catalog_commit

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from homeassistant.core import HomeAssistant


class StorageAccess:
    """Coordinate database access across config entry reloads and backups."""

    def __init__(self) -> None:
        self.ready = asyncio.Event()
        self.ready.set()
        self.pending: set[asyncio.Future[Any]] = set()
        self._backup_timer: asyncio.TimerHandle | None = None

    async def async_pause_for_backup(self) -> None:
        """Pause new operations and drain workers before the backup starts."""
        if self._backup_timer is not None:
            self._backup_timer.cancel()
        self.ready.clear()

        def resume_current_pause() -> None:
            if self._backup_timer is timer:
                self.resume_after_backup()

        timer = asyncio.get_running_loop().call_later(30 * 60, resume_current_pause)
        self._backup_timer = timer
        try:
            await self.async_drain()
        except asyncio.CancelledError:
            resume_current_pause()
            raise

    def resume_after_backup(self) -> None:
        """Cancel the fallback timer and resume database operations."""
        if self._backup_timer is not None:
            self._backup_timer.cancel()
            self._backup_timer = None
        self.ready.set()

    async def async_drain(self) -> None:
        """Wait for submitted workers to close their SQLite connections."""
        if self.pending:
            await asyncio.wait(self.pending)


_STORAGE_ACCESS = HassKey[StorageAccess]("brewery_storage_access")


def storage_access(hass: HomeAssistant) -> StorageAccess:
    """Return the shared access state, even when the config entry is unloaded."""
    if (access := hass.data.get(_STORAGE_ACCESS)) is None:
        access = hass.data[_STORAGE_ACCESS] = StorageAccess()
    return access


class BreweryStorage:
    """Own access to the document store for a loaded config entry."""

    def __init__(self, hass: HomeAssistant, path: Path) -> None:
        self._hass = hass
        self._path = path
        self._access = storage_access(hass)
        self._closed = False

    async def async_initialize(self) -> None:
        """Create the storage directory and check the database format."""
        await self._async_run_job(self._initialize)

    def _initialize(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        with open_document_store(self._path, validate_document=_validate_document):
            pass

    async def async_run[Result](
        self, operation: Callable[[DocumentStore], Result]
    ) -> Result:
        """Run an entire synchronous operation with a worker-local connection."""
        return await self._async_run_job(partial(self._run, operation))

    async def _async_run_job[Result](self, operation: Callable[[], Result]) -> Result:
        # A resumed task can be overtaken by the next backup before it runs.
        while not self._access.ready.is_set():
            await self._access.ready.wait()
        if self._closed:
            raise RuntimeError("Brewery storage is unloaded")

        job = self._hass.async_add_executor_job(operation)
        self._access.pending.add(job)
        job.add_done_callback(self._job_finished)
        # A cancelled caller must leave the running worker visible to unload.
        return await asyncio.shield(job)

    def _job_finished(self, job: asyncio.Future[Any]) -> None:
        self._access.pending.discard(job)
        if not job.cancelled():
            job.exception()

    def _run[Result](self, operation: Callable[[DocumentStore], Result]) -> Result:
        with open_document_store(
            self._path,
            validate_document=_validate_document,
            prepare_summary_commit=partial(prepare_catalog_commit, self._hass),
        ) as store:
            return operation(store)

    async def async_close(self) -> None:
        """Stop accepting operations and wait for open connections to close."""
        self._closed = True
        await self._access.async_drain()


@cache
def _migration_loader() -> DocumentLoader:
    return DocumentLoader()


def _validate_document(document_type: str, payload: str) -> None:
    loader = _migration_loader()
    match document_type:
        case "recipe":
            loader.recipe(payload)
        case "batch":
            loader.batch(payload)
        case "hop_package":
            loader.hop_package(payload)
        case _:
            raise StorageFormatError(f"Unknown stored document type {document_type!r}")
