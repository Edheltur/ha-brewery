"""Serve the bundled Lovelace card and its locale modules."""

from pathlib import Path

from homeassistant.components.http import StaticPathConfig
from homeassistant.core import HomeAssistant

_ASSETS = Path(__file__).parent.parent / "frontend"


async def async_register_card(hass: HomeAssistant) -> None:
    """Expose the release assets on the Home Assistant origin."""
    await hass.http.async_register_static_paths(
        [StaticPathConfig("/brewery/frontend", str(_ASSETS), cache_headers=False)]
    )
