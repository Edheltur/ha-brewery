import importlib
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock

from homeassistant.components.lovelace.const import LOVELACE_DATA
from homeassistant.components.lovelace.dashboard import LovelaceStorage
from homeassistant.components.lovelace.resources import (
    ResourceStorageCollection,
    create_yaml_resource_col,
)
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

    def assert_static_route_registered(self) -> None:
        register_paths = self.hass.http.async_register_static_paths
        register_paths.assert_awaited_once()
        (route,) = register_paths.await_args.args[0]
        self.assertEqual(route.url_path, "/brewery/frontend")

    async def test_without_lovelace_still_serves_assets(self) -> None:
        self.hass.data.pop(LOVELACE_DATA)

        await self.register(self.hass)

        self.assert_static_route_registered()

    async def test_yaml_resources_are_preserved(self) -> None:
        items = [{"url": "/another-card.js", "type": "module"}]
        yaml_resources = await create_yaml_resource_col(self.hass, items)
        self.hass.data[LOVELACE_DATA].resources = yaml_resources

        await self.register(self.hass)

        self.assert_static_route_registered()
        self.assertEqual(yaml_resources.async_items(), items)
