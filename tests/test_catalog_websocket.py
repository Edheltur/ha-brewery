import asyncio
import json
import logging
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock

from homeassistant.auth.models import User
from homeassistant.components.websocket_api import ActiveConnection
from homeassistant.components.websocket_api.http import WebSocketAdapter
from homeassistant.core import HomeAssistant

from custom_components import brewery
from scripts.catalog_validation.schemas import SCHEMAS


class CatalogWebSocketTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.directory = self.enterContext(TemporaryDirectory())
        self.original = json.loads((SCHEMAS / "recipe.json").read_text())["examples"][
            0
        ]["beerjson"]
        await self._start()

    async def _start(self) -> None:
        self.hass = HomeAssistant(self.directory)
        self.addAsyncCleanup(self.hass.async_stop, force=True)
        self.hass.http = SimpleNamespace(async_register_static_paths=AsyncMock())
        self.entry = SimpleNamespace()
        self.assertTrue(await brewery.async_setup(self.hass, {}))
        self.hass.http.async_register_static_paths.assert_awaited_once()
        self.assertTrue(await brewery.async_setup_entry(self.hass, self.entry))
        self.client = self._connect(admin=True)

    def _connect(self, *, admin: bool) -> ActiveConnection:
        self.replies: asyncio.Queue[bytes | str | dict] = asyncio.Queue()
        return ActiveConnection(
            WebSocketAdapter(logging.getLogger(__name__), {"connid": "test"}),
            self.hass,
            self.replies.put_nowait,
            User(name="Brewer", perm_lookup=None, is_owner=admin, is_active=True),
            refresh_token=None,
            remote=None,
        )

    async def _command(self, command: str, **fields: object) -> dict:
        msg_id = self.client.last_id + 1
        self.client.async_handle(
            {"id": msg_id, "type": f"brewery/recipes/{command}", **fields}
        )
        reply = await asyncio.wait_for(self.replies.get(), timeout=5)
        response = reply if isinstance(reply, dict) else json.loads(reply)
        self.assertEqual(response["id"], msg_id)
        return response

    def _document(self, *recipes: dict) -> str:
        return json.dumps({"beerjson": {"version": 2.06, "recipes": recipes}})

    async def test_preview_import_and_read_after_restart(self) -> None:
        selected = {
            **self.original,
            "batch_size": {"value": 4.5, "unit": "gal"},
        }
        document = self._document(self.original, selected)
        preview = await self._command("preview", document=document)
        self.assertEqual(
            preview["result"],
            [
                {"position": 0, "name": self.original["name"]},
                {"position": 1, "name": self.original["name"]},
            ],
        )
        self.assertEqual((await self._command("list"))["result"], [])
        imported = (await self._command("import", document=document, position=1))[
            "result"
        ]
        self.assertEqual(imported["recipe"]["beerjson"], selected)
        self.assertEqual(imported["revision"], 1)

        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        self.assertEqual(
            (await self._command("list"))["error"]["code"], "catalog_unavailable"
        )
        await self.hass.async_stop(force=True)
        await self._start()

        self.client = self._connect(admin=False)
        self.assertEqual((await self._command("list"))["result"], [imported])
        read = await self._command("get", recipe_id=imported["recipe"]["id"])
        self.assertEqual(read["result"]["recipe"], imported["recipe"])
        self.assertEqual(read["result"]["revision"], imported["revision"])
        water = read["result"]["water"]
        self.assertEqual(water["targets"], {})
        self.assertEqual(water["author"], [])
        self.assertTrue(water["catalog"])
        self.assertTrue(
            all("matches_style" not in profile for profile in water["catalog"])
        )
        missing = await self._command("get", recipe_id="missing")
        self.assertEqual(missing["error"]["code"], "recipe_not_found")

    async def test_recipe_details_include_bundled_style_ranges(self) -> None:
        recipe = {
            **self.original,
            "style": {
                "name": "American Light Lager",
                "category": "Standard American Beer",
                "category_number": 1,
                "style_letter": "A",
                "style_guide": "BJCP 2021",
                "type": "beer",
            },
            "color_estimate": {"value": 10, "unit": "EBC"},
        }
        imported = (
            await self._command("import", document=self._document(recipe), position=0)
        )["result"]
        self.assertNotIn("style_ranges", imported)
        read = await self._command("get", recipe_id=imported["recipe"]["id"])
        self.assertEqual(read["result"]["recipe"], imported["recipe"])
        self.assertIn(
            {
                "metric": "color",
                "code": "1A",
                "min": 3.94,
                "max": 5.91,
                "outside": True,
            },
            read["result"]["style_ranges"],
        )

    async def test_water_targets_survive_reimport_and_distinguish_zero_from_clear(
        self,
    ) -> None:
        imported = (
            await self._command(
                "import", document=self._document(self.original), position=0
            )
        )["result"]
        recipe_id = imported["recipe"]["id"]
        fields = {"recipe_id": recipe_id, "expected_revision": 1}
        targets = {"sulfate": 120, "chloride": 0}
        self.client = self._connect(admin=False)
        denied = await self._command("set_water_targets", **fields, values=targets)
        self.assertEqual(denied["error"]["code"], "unauthorized")
        self.client = self._connect(admin=True)
        for values in ({"sulfate": -1}, {"unknown": 2}, {"sulfate": True}):
            with self.subTest(values=values):
                invalid = await self._command(
                    "set_water_targets", **fields, values=values
                )
                self.assertEqual(invalid["error"]["code"], "invalid_water_targets")

        updated = (await self._command("set_water_targets", **fields, values=targets))[
            "result"
        ]
        self.assertEqual(updated["revision"], 2)
        stale = await self._command("set_water_targets", **fields, values={})
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        replacement = {**self.original, "name": "New BeerJSON"}
        reimported = (
            await self._command(
                "reimport",
                recipe_id=recipe_id,
                expected_revision=2,
                position=0,
                document=self._document(replacement),
            )
        )["result"]
        self.assertEqual(reimported["recipe"]["beerjson"], replacement)
        self.assertEqual(
            reimported["recipe"]["target_ions"], {"unit": "mg/l", "values": targets}
        )
        read = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(read["water"]["targets"], targets)

        cleared = (
            await self._command(
                "set_water_targets", recipe_id=recipe_id, expected_revision=3, values={}
            )
        )["result"]
        self.assertNotIn("target_ions", cleared["recipe"])

    async def test_water_sources_include_author_ions_and_mark_style_without_ranges(
        self,
    ) -> None:
        water = {
            "name": "Mash",
            "calcium": {"value": 20, "unit": "ppm"},
            "magnesium": {"value": 0, "unit": "ppm"},
            "sodium": {"value": 10, "unit": "mg/l"},
            "chloride": {"value": 40, "unit": "mg/l"},
            "sulfate": {"value": 150_000, "unit": "ppb"},
            "bicarbonate": {"value": 30, "unit": "ppm"},
            "amount": {"value": 20, "unit": "l"},
        }
        recipe = {
            **self.original,
            "ingredients": {
                **self.original["ingredients"],
                "water_additions": [
                    water,
                    {**water, "name": "Sparge", "sulfate": {"value": 0, "unit": "ppm"}},
                    {
                        **water,
                        "name": "Invalid source",
                        "sulfate": {"value": -1, "unit": "ppm"},
                    },
                ],
            },
            "style": {
                "name": "American IPA",
                "category": "IPA",
                "category_number": 21,
                "style_letter": "A",
                "style_guide": "BJCP 2021",
                "type": "beer",
            },
        }
        imported = (
            await self._command("import", document=self._document(recipe), position=0)
        )["result"]
        read = (await self._command("get", recipe_id=imported["recipe"]["id"]))[
            "result"
        ]
        self.assertNotIn("style_ranges", read)
        sources = read["water"]
        self.assertEqual(sources["targets"], {})
        self.assertEqual(
            sources["author"],
            [
                {
                    "name": name,
                    "values": {
                        "calcium": 20,
                        "magnesium": 0,
                        "sodium": 10,
                        "chloride": 40,
                        "sulfate": sulfate,
                        "bicarbonate": 30,
                    },
                }
                for name, sulfate in (("Mash", 150), ("Sparge", 0))
            ],
        )
        self.assertTrue(
            any(profile.get("matches_style") for profile in sources["catalog"])
        )
        self.assertTrue(
            any(not profile.get("matches_style") for profile in sources["catalog"])
        )

    async def test_invalid_field_does_not_create_document(self) -> None:
        bad = {**self.original, "batch_size": {"value": 4.5, "unit": "invalid"}}
        document = self._document(self.original, bad)
        preview = await self._command("preview", document=document)
        imported = await self._command("import", document=document, position=0)
        self.assertFalse(imported["success"])
        self.assertEqual(imported["error"], preview["error"])
        self.assertEqual(imported["error"]["code"], "invalid_document")
        self.assertEqual(imported["error"]["translation_domain"], "brewery")
        self.assertEqual(
            imported["error"]["translation_placeholders"],
            {"path": "$.beerjson.recipes[1].batch_size.unit"},
        )
        self.assertEqual((await self._command("list"))["result"], [])

    async def test_non_admin_cannot_import(self) -> None:
        self.client = self._connect(admin=False)
        response = await self._command(
            "import", document=self._document(self.original), position=0
        )
        self.assertEqual(response["error"]["code"], "unauthorized")
        self.assertEqual((await self._command("list"))["result"], [])

    async def test_invalid_unicode_does_not_change_catalog(self) -> None:
        original = self._document(self.original)
        imported = (await self._command("import", document=original, position=0))[
            "result"
        ]
        invalid = self._document({**self.original, "author": chr(0xD800)})
        reply = await self._command(
            "reimport",
            document=invalid,
            position=0,
            recipe_id=imported["recipe"]["id"],
            expected_revision=1,
        )
        self.assertEqual(reply["error"]["code"], "invalid_document")
        self.assertEqual(
            reply["error"]["translation_placeholders"],
            {"path": "$.beerjson.recipes[0].author"},
        )
        self.assertEqual((await self._command("list"))["result"], [imported])

    async def test_reimport_checks_revision_and_admin(self) -> None:
        original = self._document(self.original)
        imported = (await self._command("import", document=original, position=0))[
            "result"
        ]
        updated = {**self.original, "name": "Updated recipe"}
        fields = {
            "document": self._document(updated),
            "recipe_id": imported["recipe"]["id"],
            "position": 0,
            "expected_revision": 1,
        }
        self.client = self._connect(admin=False)
        denied = await self._command("reimport", **fields)
        self.assertEqual(denied["error"]["code"], "unauthorized")
        self.client = self._connect(admin=True)
        result = (await self._command("reimport", **fields))["result"]
        self.assertEqual(
            result,
            {"recipe": {"id": fields["recipe_id"], "beerjson": updated}, "revision": 2},
        )
        stale = await self._command("reimport", **fields)
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        self.assertEqual((await self._command("list"))["result"], [result])

    async def test_registered_commands_validate_request_fields(self) -> None:
        document = self._document(self.original)
        cases = (
            ("preview", {}),
            ("import", {"document": document, "position": "0"}),
            (
                "reimport",
                {"document": document, "position": 0, "recipe_id": "stout"},
            ),
            ("get", {"recipe_id": 1}),
            ("get", {"recipe_id": "stout", "unexpected": True}),
        )
        for command, fields in cases:
            with self.subTest(command=command, fields=fields):
                response = await self._command(command, **fields)
                self.assertEqual(response["error"]["code"], "invalid_format")
        self.assertEqual((await self._command("list"))["result"], [])
