import importlib
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock

from homeassistant.components.lovelace.const import LOVELACE_DATA
from homeassistant.components.lovelace.dashboard import LovelaceStorage
from homeassistant.components.lovelace.resources import ResourceStorageCollection
from homeassistant.core import HomeAssistant


class FrontendRegistrationTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        directory = self.enterContext(TemporaryDirectory())
        self.hass = HomeAssistant(directory)
        self.addAsyncCleanup(self.hass.async_stop, force=True)
        self.hass.http = SimpleNamespace(async_register_static_paths=AsyncMock())
        self.register = importlib.import_module(
            "dist.brewery.adapters.frontend"
        ).async_register_card
        self.resources = ResourceStorageCollection(
            self.hass, LovelaceStorage(self.hass, None)
        )
        self.hass.data[LOVELACE_DATA] = SimpleNamespace(resources=self.resources)

    async def test_registers_module_in_storage(self) -> None:
        await self.register(self.hass)

        (item,) = self.resources.async_items()
        self.assertEqual(item["url"], "/brewery/frontend/brewery-card.js")
        self.assertEqual(item["type"], "module")

    async def test_preserves_existing_versioned_url(self) -> None:
        url = "/brewery/frontend/brewery-card.js?v=1"
        await self.resources.async_create_item({"url": url, "res_type": "module"})

        await self.register(self.hass)

        (item,) = self.resources.async_items()
        self.assertEqual(item["url"], url)
