"""Serve the bundled Lovelace card and its locale modules."""

from pathlib import Path

from homeassistant.components.http import StaticPathConfig
from homeassistant.components.lovelace.const import CONF_RESOURCE_TYPE_WS, LOVELACE_DATA
from homeassistant.components.lovelace.resources import ResourceStorageCollection
from homeassistant.const import CONF_URL
from homeassistant.core import HomeAssistant

_STATIC_URL = "/brewery/frontend"
_CARD_URL = f"{_STATIC_URL}/brewery-card.js"
_ASSETS = Path(__file__).parent.parent / "frontend"


async def async_register_card(hass: HomeAssistant) -> None:
    """Serve the assets and register the card in Lovelace storage mode."""
    await hass.http.async_register_static_paths(
        [StaticPathConfig(_STATIC_URL, str(_ASSETS), cache_headers=False)]
    )
    lovelace = hass.data.get(LOVELACE_DATA)
    if lovelace is None or not isinstance(
        resources := lovelace.resources, ResourceStorageCollection
    ):
        return

    # Load persisted resources before checking for an existing registration.
    await resources.async_get_info()
    if not any(
        item[CONF_URL].partition("?")[0] == _CARD_URL
        for item in resources.async_items()
    ):
        await resources.async_create_item(
            {CONF_URL: _CARD_URL, CONF_RESOURCE_TYPE_WS: "module"}
        )
