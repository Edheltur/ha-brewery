"""Pause Brewery's SQLite access while Home Assistant copies its files."""

import asyncio
from typing import TYPE_CHECKING

from .adapters.storage import storage_access

if TYPE_CHECKING:
    from homeassistant.core import HomeAssistant


async def async_pre_backup(hass: HomeAssistant) -> None:
    """Close all in-flight connections before the configuration is archived."""
    access = storage_access(hass)
    access.ready.clear()
    try:
        await access.async_drain()
    except asyncio.CancelledError:
        access.ready.set()
        raise


async def async_post_backup(hass: HomeAssistant) -> None:
    """Resume database operations after the backup attempt."""
    storage_access(hass).ready.set()
