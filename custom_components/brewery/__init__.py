"""Brewery integration for Home Assistant."""

from pathlib import Path
from typing import TYPE_CHECKING

from .adapters.storage import BreweryStorage

if TYPE_CHECKING:
    from homeassistant.config_entries import ConfigEntry
    from homeassistant.core import HomeAssistant

DOMAIN = "brewery"

type BreweryConfigEntry = ConfigEntry[BreweryStorage]


async def async_setup_entry(hass: HomeAssistant, entry: BreweryConfigEntry) -> bool:
    """Set up Brewery and check that its database can be opened."""
    storage = BreweryStorage(
        hass, Path(hass.config.path(".storage", DOMAIN, "brewery.sqlite3"))
    )
    await storage.async_initialize()
    entry.runtime_data = storage
    return True


async def async_unload_entry(hass: HomeAssistant, entry: BreweryConfigEntry) -> bool:
    """Wait for storage operations before unloading Brewery."""
    await entry.runtime_data.async_close()
    return True
