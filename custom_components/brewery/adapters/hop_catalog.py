"""Shared hop passport snapshots for Home Assistant and WebSocket consumers."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from typing import TYPE_CHECKING

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_send

from ..documents.hop_packages import HopPackages  # noqa: TID252
from ..documents.schema_loader import packaged_loader  # noqa: TID252
from ..domain.storage.sqlite import StorageFormatError  # noqa: TID252

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from ..domain.storage.sqlite import DocumentStore, StoredDocument  # noqa: TID252
    from ..models.generated.hop_package import HopPackage  # noqa: TID252
    from ..models.generated.websocket import HopPackageResult  # noqa: TID252

SIGNAL = "brewery_hop_catalog_changed"
_LOGGER = logging.getLogger(__name__)


def package_result(document: StoredDocument[HopPackage]) -> HopPackageResult:
    """Project a stored passport to the catalog wire representation."""
    return {
        "package": document.payload,
        "revision": document.revision,
        "presets": {
            "home_temperature_c": -18,
            "retail_packaging": "vacuum",
            "home_packaging": "vacuum",
        },
    }


def read_packages(store: DocumentStore) -> list[HopPackageResult]:
    """Read the entire catalog using the current passport format."""
    return [package_result(row) for row in HopPackages(store, packaged_loader()).list()]


@dataclass(frozen=True)
class Snapshot:
    """A complete catalog or a typed read failure."""

    packages: list[HopPackageResult] | None
    error: str | None = None


class HopCatalog:
    """Share a validated read per storage generation."""

    def __init__(
        self,
        hass: HomeAssistant,
        read_packages: Callable[[], Awaitable[list[HopPackageResult]]],
    ) -> None:
        self.hass = hass
        self._read_packages = read_packages
        self._task: asyncio.Task[Snapshot] | None = None

    @callback
    def invalidate(self) -> None:
        """Invalidate the snapshot after a confirmed write."""
        self._task = None
        async_dispatcher_send(self.hass, SIGNAL)

    async def snapshot(self, *, refresh: bool = False) -> Snapshot:
        """Read the current generation, discarding overtaken reads."""
        previous = self._task
        if refresh and previous is not None and previous.done():
            self._task = None

        async def read() -> Snapshot:
            try:
                return Snapshot(await self._read_packages())
            except StorageFormatError:
                _LOGGER.exception("Invalid hop passport catalog")
                return Snapshot(None, "invalid_storage")
            except Exception:
                _LOGGER.exception("Could not read hop passport catalog")
                return Snapshot(None, "hop_packages_unavailable")

        while True:
            if self._task is None:
                self._task = self.hass.async_create_task(read(), eager_start=False)
            task = self._task
            result = await asyncio.shield(task)
            if task is self._task:
                if (
                    refresh
                    and previous is not None
                    and previous.done()
                    and previous.result() != result
                ):
                    async_dispatcher_send(self.hass, SIGNAL)
                return result
