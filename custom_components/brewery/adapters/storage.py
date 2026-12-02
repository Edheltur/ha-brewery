"""Run SQLite document operations in the Home Assistant executor."""

import asyncio
from typing import TYPE_CHECKING, Any

from ..domain.storage.sqlite import DocumentStore, open_document_store  # noqa: TID252

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from homeassistant.core import HomeAssistant


class BreweryStorage:
    """Own access to the document store for a loaded config entry."""

    def __init__(self, hass: HomeAssistant, path: Path) -> None:
        self._hass = hass
        self._path = path
        self._pending: set[asyncio.Future[Any]] = set()
        self._closed = False

    async def async_initialize(self) -> None:
        """Create the storage directory and check the database format."""
        await self._hass.async_add_executor_job(self._initialize)

    def _initialize(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        with open_document_store(self._path):
            pass

    async def async_run[Result](
        self, operation: Callable[[DocumentStore], Result]
    ) -> Result:
        """Run an entire synchronous operation with a worker-local connection."""
        if self._closed:
            raise RuntimeError("Brewery storage is unloaded")

        job = self._hass.async_add_executor_job(self._run, operation)
        self._pending.add(job)
        job.add_done_callback(self._job_finished)
        # A cancelled caller must leave the running worker visible to unload.
        return await asyncio.shield(job)

    def _job_finished(self, job: asyncio.Future[Any]) -> None:
        self._pending.discard(job)
        if not job.cancelled():
            job.exception()

    def _run[Result](self, operation: Callable[[DocumentStore], Result]) -> Result:
        with open_document_store(self._path) as store:
            return operation(store)

    async def async_close(self) -> None:
        """Stop accepting operations and wait for open connections to close."""
        self._closed = True
        if self._pending:
            await asyncio.wait(self._pending)
