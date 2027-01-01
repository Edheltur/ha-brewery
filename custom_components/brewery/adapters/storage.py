"""Run SQLite document operations in the Home Assistant executor."""

import asyncio
from contextlib import contextmanager
from datetime import datetime
from functools import partial
from threading import Lock
from typing import TYPE_CHECKING, Any, cast

from homeassistant.util.hass_dict import HassKey

from ..documents.beerjson_import import validate_soda_recipe  # noqa: TID252
from ..documents.catalog_projection import recipe_summary  # noqa: TID252
from ..documents.schema_loader import packaged_loader  # noqa: TID252
from ..domain.storage.sqlite import (  # noqa: TID252
    DocumentStore,
    StorageFormatError,
    open_document_store,
)
from ..serialization import strict_json  # noqa: TID252
from .catalog_events import prepare_catalog_commit
from .hop_catalog import HopCatalog, read_packages

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Mapping
    from pathlib import Path

    from homeassistant.core import HomeAssistant

    from ..models.generated.batch import Batch  # noqa: TID252


class StorageAccess:
    """Coordinate database access across config entry reloads and backups."""

    def __init__(self) -> None:
        self.ready = asyncio.Event()
        self.ready.set()
        self.pending: set[asyncio.Future[Any]] = set()
        self.assignments = AssignmentVersions()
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


def _open_spunding_assignments(
    payload: str | None,
) -> set[tuple[str, str, str, datetime]]:
    if payload is None:
        return set()
    batch = cast("Batch", strict_json.loads(payload))
    return {
        (
            assignment["source_id"],
            session["id"],
            assignment["id"],
            datetime.fromisoformat(assignment["started_at"]),
        )
        for session in batch.get("carbonations", ())
        if "started_at" in session and "ended_at" not in session
        for assignment in session.get("spunding_assignments", ())
        if "ended_at" not in assignment
    }


class AssignmentVersions:
    """Fence native commands across changes to open assignments, including deletion."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._versions: dict[str, int] = {}
        self._committing: dict[str, int] = {}

    def current(self, source_id: str) -> int | None:
        """Return no admissible version while an assignment is committing."""
        with self._lock:
            if source_id in self._committing:
                return None
            return self._versions.get(source_id, 0)

    @contextmanager
    def observe(
        self, changes: Mapping[str, tuple[str | None, str | None]]
    ) -> Iterator[None]:
        """Invalidate commands overlapping a commit that changes an open assignment."""
        # Called under SQLite's write reservation. Mark before releasing it, so
        # neither the HA loop nor the next writer can see an admissible stale token.
        devices = {
            source_id
            for before, after in changes.values()
            for source_id, *_ in (
                _open_spunding_assignments(before) ^ _open_spunding_assignments(after)
            )
        }
        with self._lock:
            for device in devices:
                self._committing[device] = self._committing.get(device, 0) + 1
        try:
            yield
        finally:
            with self._lock:
                for device in devices:
                    count = self._committing[device] - 1
                    if count:
                        self._committing[device] = count
                    else:
                        del self._committing[device]
                    self._versions[device] = self._versions.get(device, 0) + 1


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
        self.hop_catalog = HopCatalog(hass, lambda: self.async_run(read_packages))
        self._access = storage_access(hass)
        self._closed = False

    @property
    def assignments(self) -> AssignmentVersions:
        """Share assignment versions across runtime reloads."""
        return self._access.assignments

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
            observe_batch_commit=self.assignments.observe,
        ) as store:
            return operation(store)

    async def async_close(self) -> None:
        """Stop accepting operations and wait for open connections to close."""
        self._closed = True
        await self._access.async_drain()


def _validate_document(document_type: str, payload: str) -> str | None:
    """Validate a migrated payload and return the encoded recipe projection."""
    loader = packaged_loader()
    match document_type:
        case "recipe":
            recipe = loader.recipe(payload)
            if recipe["beerjson"]["type"] == "soda":
                validate_soda_recipe(recipe["beerjson"], "recipe.beerjson")
            summary = recipe_summary(recipe)
            if not loader.recipe_summary_validator().is_valid(summary):
                raise StorageFormatError("Invalid generated recipe summary")
            return strict_json.dumps(summary)
        case "batch":
            loader.batch(payload)
        case "hop_package":
            loader.hop_package(payload)
        case _:
            raise StorageFormatError(f"Unknown stored document type {document_type!r}")
    return None
