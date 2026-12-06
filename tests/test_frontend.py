from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

from homeassistant.components.lovelace.const import LOVELACE_DATA
from homeassistant.components.lovelace.dashboard import LovelaceStorage
from homeassistant.components.lovelace.resources import (
    ResourceStorageCollection,
    create_yaml_resource_col,
)
from homeassistant.core import HomeAssistant

from custom_components.brewery.adapters.frontend import async_register_card


class FrontendRegistrationTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        directory = self.enterContext(TemporaryDirectory())
        self.hass = HomeAssistant(directory)
        self.addAsyncCleanup(self.hass.async_stop, force=True)
        self.hass.http = SimpleNamespace(async_register_static_paths=AsyncMock())
        self.get_integration = self.enterContext(
            patch("custom_components.brewery.adapters.frontend.async_get_integration")
        )
        self.get_integration.return_value = SimpleNamespace(version="0.2.0-rc.1+build")
        self.resources = ResourceStorageCollection(
            self.hass, LovelaceStorage(self.hass, None)
        )
        self.hass.data[LOVELACE_DATA] = SimpleNamespace(resources=self.resources)

    async def test_registers_module_in_storage(self) -> None:
        await async_register_card(self.hass, "brewery")

        (item,) = self.resources.async_items()
        self.get_integration.assert_awaited_once_with(self.hass, "brewery")
        self.assertEqual(
            item["url"], "/brewery/frontend/brewery-card.js?v=0.2.0-rc.1%2Bbuild"
        )
        self.assertEqual(item["type"], "module")

    async def test_updates_existing_resource_in_place(self) -> None:
        another = await self.resources.async_create_item(
            {"url": "/another-card.js?v=1", "res_type": "module"}
        )
        for query in ("", "v=0.1.0&"):
            with self.subTest(query=query):
                url = f"/brewery/frontend/brewery-card.js?{query}other=a%2Bb&other="
                existing = await self.resources.async_create_item(
                    {"url": url, "res_type": "module"}
                )

                await async_register_card(self.hass, "brewery")

                self.assertEqual(
                    self.resources.async_items(),
                    [
                        another,
                        {
                            **existing,
                            "url": "/brewery/frontend/brewery-card.js?"
                            "other=a%2Bb&other=&v=0.2.0-rc.1%2Bbuild",
                        },
                    ],
                )
                await self.resources.async_delete_item(existing["id"])

    async def test_does_not_rewrite_current_resource(self) -> None:
        await async_register_card(self.hass, "brewery")
        with (
            patch.object(self.resources, "async_create_item") as create,
            patch.object(self.resources, "async_update_item") as update,
        ):
            await async_register_card(self.hass, "brewery")

        create.assert_not_called()
        update.assert_not_called()

    def assert_static_route_registered(self) -> None:
        register_paths = self.hass.http.async_register_static_paths
        register_paths.assert_awaited_once()
        (route,) = register_paths.await_args.args[0]
        self.assertEqual(route.url_path, "/brewery/frontend")

    async def test_without_lovelace_still_serves_assets(self) -> None:
        self.hass.data.pop(LOVELACE_DATA)

        await async_register_card(self.hass, "brewery")

        self.assert_static_route_registered()

    async def test_yaml_resources_are_preserved(self) -> None:
        items = [{"url": "/brewery/frontend/brewery-card.js?v=0.1.0", "type": "module"}]
        yaml_resources = await create_yaml_resource_col(self.hass, items)
        self.hass.data[LOVELACE_DATA].resources = yaml_resources

        await async_register_card(self.hass, "brewery")

        self.assert_static_route_registered()
        self.assertEqual(yaml_resources.async_items(), items)
