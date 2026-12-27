"""Brewery integration for Home Assistant."""

from pathlib import Path
from typing import TYPE_CHECKING

import probatio
from homeassistant.const import Platform
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.service import async_register_platform_entity_service

from .adapters.frontend import async_register_card
from .adapters.spunding import PRESSURE, RECORD_PRESSURE
from .adapters.storage import BreweryStorage
from .adapters.websocket import (
    STORAGE,
    async_notify_active_brews,
    async_register_commands,
)

if TYPE_CHECKING:
    from homeassistant.config_entries import ConfigEntry
    from homeassistant.core import HomeAssistant
    from homeassistant.helpers.typing import ConfigType

DOMAIN = "brewery"
_PLATFORMS = (Platform.NUMBER, Platform.SENSOR)
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

type BreweryConfigEntry = ConfigEntry[BreweryStorage]


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register the card assets and recipe catalog commands."""
    await async_register_card(hass, DOMAIN)
    await async_register_commands(hass)
    async_register_platform_entity_service(
        hass,
        DOMAIN,
        RECORD_PRESSURE,
        entity_domain=Platform.SENSOR,
        func="async_record_pressure",
        schema={probatio.Required(PRESSURE): probatio.Any(int, float)},
    )
    return True


async def async_setup_entry(hass: HomeAssistant, entry: BreweryConfigEntry) -> bool:
    """Set up Brewery and check that its database can be opened."""
    storage = BreweryStorage(
        hass, Path(hass.config.path(".storage", DOMAIN, "brewery.sqlite3"))
    )
    await storage.async_initialize()
    entry.runtime_data = storage
    await hass.config_entries.async_forward_entry_setups(entry, _PLATFORMS)
    hass.data[STORAGE] = storage
    async_notify_active_brews(hass)
    entry.async_on_unload(entry.add_update_listener(_async_reload_entry))
    return True


async def _async_reload_entry(hass: HomeAssistant, entry: BreweryConfigEntry) -> None:
    """Refresh the entity platforms after a subentry change."""
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: BreweryConfigEntry) -> bool:
    """Wait for storage operations before unloading Brewery."""
    if not await hass.config_entries.async_unload_platforms(entry, _PLATFORMS):
        return False
    hass.data.pop(STORAGE)
    async_notify_active_brews(hass)
    await entry.runtime_data.async_close()
    return True
