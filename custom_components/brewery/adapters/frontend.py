"""Serve the bundled Lovelace card and its locale modules."""

from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit

from homeassistant.components.http import StaticPathConfig
from homeassistant.components.lovelace.const import CONF_RESOURCE_TYPE_WS, LOVELACE_DATA
from homeassistant.components.lovelace.resources import ResourceStorageCollection
from homeassistant.const import CONF_ID, CONF_URL
from homeassistant.core import HomeAssistant
from homeassistant.loader import async_get_integration

_STATIC_URL = "/brewery/frontend"
_CARD_URL = f"{_STATIC_URL}/brewery-card.js"
_ASSETS = Path(__file__).parent.parent / "frontend"


async def async_register_card(hass: HomeAssistant, domain: str) -> None:
    """Serve the assets and register the card in Lovelace storage mode."""
    await hass.http.async_register_static_paths(
        [StaticPathConfig(_STATIC_URL, str(_ASSETS), cache_headers=False)]
    )
    lovelace = hass.data.get(LOVELACE_DATA)
    if lovelace is None or not isinstance(
        resources := lovelace.resources, ResourceStorageCollection
    ):
        return

    integration = await async_get_integration(hass, domain)
    version = str(integration.version)

    # Load persisted resources before checking for an existing registration.
    await resources.async_get_info()
    for item in resources.async_items():
        url = urlsplit(item[CONF_URL])
        if url._replace(query="", fragment="").geturl() != _CARD_URL:
            continue

        params = parse_qsl(url.query, keep_blank_values=True)
        if [value for key, value in params if key == "v"] != [version]:
            params = [(key, value) for key, value in params if key != "v"]
            params.append(("v", version))
            await resources.async_update_item(
                item[CONF_ID],
                {CONF_URL: url._replace(query=urlencode(params)).geturl()},
            )
        return

    await resources.async_create_item(
        {
            CONF_URL: f"{_CARD_URL}?{urlencode({'v': version})}",
            CONF_RESOURCE_TYPE_WS: "module",
        }
    )
