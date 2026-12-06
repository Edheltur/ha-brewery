"""Brewery integration for Home Assistant."""

from pathlib import Path
from typing import TYPE_CHECKING

from homeassistant.helpers import config_validation as cv

from .adapters.frontend import async_register_card
from .adapters.storage import BreweryStorage
from .adapters.websocket import STORAGE, async_register_commands

if TYPE_CHECKING:
    from homeassistant.config_entries import ConfigEntry
    from homeassistant.core import HomeAssistant
    from homeassistant.helpers.typing import ConfigType

DOMAIN = "brewery"
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

type BreweryConfigEntry = ConfigEntry[BreweryStorage]


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register the card assets and recipe catalog commands."""
    await async_register_card(hass, DOMAIN)
    await async_register_commands(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: BreweryConfigEntry) -> bool:
    """Set up Brewery and check that its database can be opened."""
    storage = BreweryStorage(
        hass, Path(hass.config.path(".storage", DOMAIN, "brewery.sqlite3"))
    )
    await storage.async_initialize()
    entry.runtime_data = storage
    hass.data[STORAGE] = storage
    return True


async def async_unload_entry(hass: HomeAssistant, entry: BreweryConfigEntry) -> bool:
    """Wait for storage operations before unloading Brewery."""
    hass.data.pop(STORAGE)
    await entry.runtime_data.async_close()
    return True
