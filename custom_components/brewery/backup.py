"""Pause Brewery's SQLite access while Home Assistant copies its files."""

from typing import TYPE_CHECKING

from .adapters.storage import storage_access

if TYPE_CHECKING:
    from homeassistant.core import HomeAssistant


async def async_pre_backup(hass: HomeAssistant) -> None:
    """Close all in-flight connections before the configuration is archived."""
    await storage_access(hass).async_pause_for_backup()


async def async_post_backup(hass: HomeAssistant) -> None:
    """Resume database operations after the backup attempt."""
    storage_access(hass).resume_after_backup()
