import asyncio
import json
import logging
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from sqlite3 import OperationalError
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock, patch

from homeassistant.auth.models import User
from homeassistant.components.websocket_api import (
    ActiveConnection,
    async_register_command,
)
from homeassistant.components.websocket_api.commands import handle_unsubscribe_events
from homeassistant.components.websocket_api.http import WebSocketAdapter
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, Unauthorized
from homeassistant.util import slugify

from custom_components import brewery
from custom_components.brewery.adapters.planning import active_brews
from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.batch_planning import (
    BatchPlanning,
    DirectWaterCalculation,
)
from custom_components.brewery.documents.catalog_projection import (
    batch_summary,
    recipe_summary,
)
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.brew_context import (
    build_brew_context,
)
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    StoredDocument,
)
from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l
from scripts.catalog_validation.schemas import SCHEMAS, load_validators

_RECIPE_NOTES = SCHEMAS.parents[2] / "frontend/tests/fixtures/recipe-notes.json"

_START_MASH = (
    "prepare_grain",
    "prepare_brewery",
    "prepare_instruments",
    "start_mash_water_heating",
    "start_mashing",
)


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

    async def _command(
        self, command: str, *, namespace: str = "recipes", **fields: object
    ) -> dict:
        msg_id = self.client.last_id + 1
        self.client.async_handle(
            {"id": msg_id, "type": f"brewery/{namespace}/{command}", **fields}
        )
        reply = await asyncio.wait_for(self.replies.get(), timeout=5)
        response = reply if isinstance(reply, dict) else json.loads(reply)
        self.assertEqual(response["id"], msg_id)
        return response

    def _document(self, *recipes: dict) -> str:
        return json.dumps({"beerjson": {"version": 2.06, "recipes": recipes}})

    @staticmethod
    def _recipe_entry(result: dict, glass: str = "pint") -> dict:
        recipe = result["recipe"]
        beerjson = recipe["beerjson"]
        entry = {
            "id": recipe["id"],
            "revision": result["revision"],
            "name": beerjson["name"],
            "glass": glass,
        }
        if "style" in beerjson:
            entry["style"] = beerjson["style"]["name"]
        for key in ("alcohol_by_volume", "color_estimate"):
            if key in beerjson:
                entry[key] = beerjson[key]
        if "ibu_estimate" in beerjson:
            entry["ibu"] = beerjson["ibu_estimate"]["value"]
        return entry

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
        self.assertEqual(
            (await self._command("list"))["result"], [self._recipe_entry(imported)]
        )
        read = await self._command("get", recipe_id=imported["recipe"]["id"])
        self.assertEqual(read["result"]["recipe"], imported["recipe"])
        self.assertEqual(read["result"]["revision"], imported["revision"])
        self.assertNotIn("bjcp_style", read["result"])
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

        (bjcp,) = [
            group for group in read["result"]["diagnostics"] if group["code"] == "bjcp"
        ]
        self.assertIn(
            {"metric": "color", "min": 3.94, "max": 5.91, "value": 10, "unit": "EBC"},
            bjcp["ranges"],
        )

    async def test_recipe_diagnostics_belong_to_read_revision(self) -> None:
        recipe = {
            **self.original,
            "mash": {
                "name": "Infusion and zero sparge",
                "grain_temperature": {"value": 20, "unit": "C"},
                "mash_steps": [
                    {
                        "name": name,
                        "type": kind,
                        "amount": {"value": value, "unit": "l"},
                        "step_temperature": {"value": 67, "unit": "C"},
                        "step_time": {"value": 60, "unit": "min"},
                    }
                    for name, kind, value in [
                        ("Mash", "infusion", 20),
                        ("Sparge", "sparge", 0),
                    ]
                ],
            },
            "boil": {"boil_time": {"value": 60, "unit": "min"}},
            "original_gravity": {"value": 1.048, "unit": "sg"},
        }
        original_grain = self.original["ingredients"]["fermentable_additions"][0]
        incompatible = {
            **recipe,
            "type": "partial mash",
            "mash": {
                **recipe["mash"],
                "mash_steps": [
                    {**recipe["mash"]["mash_steps"][0], "type": "decoction"}
                ],
            },
            "ingredients": {
                **recipe["ingredients"],
                "fermentable_additions": [
                    {**original_grain, "amount": {"value": 5, "unit": "kg"}},
                    {
                        **original_grain,
                        "name": "Other grain",
                        "amount": {"value": 1, "unit": "l"},
                    },
                ],
            },
        }
        imported = await self._command(
            "import", document=self._document(incompatible), position=0
        )
        self.assertTrue(imported["success"], imported)
        write = imported["result"]
        self.assertNotIn("diagnostics", write)
        self.assertNotIn("normalized_ingredients", write)
        recipe_id = write["recipe"]["id"]
        result = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(result["revision"], write["revision"])
        diagnostics = {group["code"]: group for group in result["diagnostics"]}
        self.assertEqual(
            set(diagnostics), {"unsupported_mash", "grain_volume", "recipe_type"}
        )
        self.assertEqual(diagnostics["unsupported_mash"]["actions"], ["plan"])
        self.assertEqual(
            diagnostics["grain_volume"]["positions"],
            [
                {
                    "array": "fermentable_additions",
                    "index": 1,
                    "name": "Other grain",
                    "amount": {"value": 1, "unit": "l"},
                }
            ],
        )
        self.assertEqual(
            diagnostics["grain_volume"]["extract_points"], ["mash", "boil", "transfer"]
        )
        self.assertTrue(diagnostics["grain_volume"]["grain_shares_unavailable"])
        recipe["ingredients"] = {
            **recipe["ingredients"],
            "fermentable_additions": [
                original_grain,
                {
                    **original_grain,
                    "name": "Zero grain",
                    "amount": {"value": 0, "unit": "l"},
                },
            ],
        }
        reimported = await self._command(
            "reimport",
            recipe_id=recipe_id,
            expected_revision=write["revision"],
            document=self._document(recipe),
            position=0,
        )
        self.assertTrue(reimported["success"], reimported)
        self.assertNotIn("diagnostics", reimported["result"])
        current = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(current["revision"], reimported["result"]["revision"])
        self.assertEqual(current["recipe"]["beerjson"], recipe)
        self.assertEqual(
            [group["code"] for group in current["diagnostics"]], ["grain_total"]
        )
        self.assertFalse(
            any(dose["unit"] == "%" for dose in current["normalized_ingredients"])
        )

        invalid_targets = {
            **recipe,
            "efficiency": {"brewhouse": {"value": -1, "unit": "%"}},
            "batch_size": {"value": -1, "unit": "l"},
        }
        changed = await self._command(
            "reimport",
            recipe_id=recipe_id,
            expected_revision=current["revision"],
            document=self._document(invalid_targets),
            position=0,
        )
        self.assertTrue(changed["success"], changed)
        diagnostics = (await self._command("get", recipe_id=recipe_id))["result"][
            "diagnostics"
        ]
        self.assertEqual(
            {group["code"] for group in diagnostics},
            {"efficiency", "batch_size", "grain_total"},
        )

    async def test_recipe_diagnostics_distinguish_operations_timing_and_report_scope(
        self,
    ) -> None:
        timing = {"use": "add_to_boil", "time": {"value": 10, "unit": "min"}}
        grain = self.original["ingredients"]["fermentable_additions"][0]
        recipe = {
            **self.original,
            "ingredients": {
                **self.original["ingredients"],
                "fermentable_additions": [
                    {
                        "name": "Lactose",
                        "type": "sugar",
                        "color": {"value": 0, "unit": "EBC"},
                        "amount": {"value": 700, "unit": "g"},
                        "yield": {"fine_coarse_difference": {"value": 2, "unit": "%"}},
                        "timing": timing,
                    },
                    {
                        **self.original["ingredients"]["fermentable_additions"][0],
                        "amount": {"value": -1, "unit": "kg"},
                    },
                    {
                        **grain,
                        "name": "Late grain",
                        "amount": {"value": 1, "unit": "l"},
                        "timing": timing,
                    },
                    {
                        **grain,
                        "name": "Untimed grain",
                        "amount": {"value": 1, "unit": "l"},
                        "timing": {"use": "add_to_mash"},
                    },
                    {
                        "name": "Liquid extract",
                        "type": "extract",
                        "color": {"value": 0, "unit": "EBC"},
                        "amount": {"value": 1, "unit": "l"},
                        "yield": {"fine_grind": {"value": 75, "unit": "%"}},
                        "timing": timing,
                    },
                ],
                "hop_additions": [
                    {
                        "name": "Cascade",
                        "alpha_acid": {"value": 6, "unit": "%"},
                        "amount": {"value": 10, "unit": "g"},
                        "timing": step_timing,
                    }
                    for step_timing in (
                        timing,
                        {**timing, "specific_gravity": {"value": 1.05, "unit": "sg"}},
                        {**timing, "use": "add_to_fermentation"},
                    )
                ],
                "miscellaneous_additions": [
                    {
                        "name": "Cocoa",
                        "type": "flavor",
                        "amount": {"value": 30, "unit": "g"},
                        "timing": timing,
                    },
                ],
            },
            "batch_size": {"value": 0, "unit": "l"},
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        self.assertTrue(imported["success"], imported)
        recipe_id = imported["result"]["recipe"]["id"]
        result = (await self._command("get", recipe_id=recipe_id))["result"]
        groups = result["diagnostics"]
        diagnostics = {group["code"]: group for group in groups}
        positions = [
            (position["array"], position["index"])
            for group in groups
            for position in group.get("positions", [])
        ]
        self.assertEqual(len(positions), len(set(positions)))
        by_name = {
            position["name"]: group
            for group in groups
            for position in group.get("positions", [])
        }
        for name, code, manual, points in (
            ("Late grain", "grain_volume", "manual_operation", ["boil", "transfer"]),
            (
                "Untimed grain",
                "grain_volume",
                "manual_timing",
                ["mash", "boil", "transfer"],
            ),
            ("Liquid extract", "manual_operation", None, ["boil", "transfer"]),
        ):
            group = by_name[name]
            self.assertEqual(group["code"], code)
            self.assertEqual(group["severity"], "warning")
            self.assertEqual(group.get("manual_addition"), manual)
            self.assertEqual(group["extract_points"], points)
            self.assertNotIn("actions", group)
        self.assertEqual(
            set(diagnostics),
            {
                "invalid_grain",
                "grain_volume",
                "water_volumes",
                "boil_time",
                "original_gravity",
                "batch_size",
                "extract_potential",
                "manual_operation",
                "manual_timing",
            },
        )
        self.assertEqual(diagnostics["invalid_grain"]["actions"], ["start"])
        self.assertTrue(diagnostics["batch_size"]["per_liter_unavailable"])
        self.assertFalse(diagnostics["batch_size"]["planned_volume_unavailable"])
        self.assertTrue(diagnostics["invalid_grain"]["dose_scaling_limited"])
        self.assertEqual(
            diagnostics["water_volumes"]["missing_volumes"], ["mash", "sparge"]
        )
        self.assertTrue(diagnostics["water_volumes"]["scaling_unavailable"])
        self.assertEqual([x["name"] for x in by_name["Cocoa"]["positions"]], ["Cocoa"])
        self.assertEqual(
            [x["index"] for x in diagnostics["manual_timing"]["positions"]], [1]
        )
        self.assertEqual(
            diagnostics["extract_potential"]["extract_points"], ["boil", "transfer"]
        )
        self.assertTrue(
            (
                await self._command(
                    "create_form", namespace="batches", recipe_id=recipe_id
                )
            )["success"]
        )

    async def test_confirmed_style_does_not_depend_on_ranges(self) -> None:
        targets = {
            "original_gravity",
            "final_gravity",
            "ibu_estimate",
            "color_estimate",
            "alcohol_by_volume",
        }
        base = {
            key: value for key, value in self.original.items() if key not in targets
        }
        for name, category, letter, guide, expected_url in (
            (
                "Specialty IPA: Black IPA",
                21,
                "B",
                "BJCP 2021",
                "21/21B/specialty-ipa-black-ipa/",
            ),
            (
                "Specialty IPA: Belgian IPA",
                21,
                "B",
                "BJCP 2021",
                "21/21B/specialty-ipa-belgian-ipa/",
            ),
            ("Italian Grape Ale", 0, "", "BJCP 2021", ""),
            ("Unlisted variant", 21, "B", "BJCP 2021", None),
            ("Blonde Ale", 18, "A", "BJCP 2015", None),
        ):
            with self.subTest(name=name, guide=guide):
                recipe = {
                    **base,
                    "name": name,
                    "style": {
                        "name": name,
                        "category": "Beer",
                        **(
                            {"category_number": category, "style_letter": letter}
                            if letter
                            else {}
                        ),
                        "style_guide": guide,
                        "type": "beer",
                    },
                }
                imported = (
                    await self._command(
                        "import", document=self._document(recipe), position=0
                    )
                )["result"]
                self.assertNotIn("bjcp_style", imported)
                read = (await self._command("get", recipe_id=imported["recipe"]["id"]))[
                    "result"
                ]
                self.assertNotIn("style_ranges", read)
                if expected_url is None:
                    self.assertNotIn("bjcp_style", read)
                elif not expected_url:
                    self.assertEqual(
                        read["bjcp_style"],
                        {
                            "name": name,
                            "edition": 2021,
                            "code": "X3",
                        },
                    )
                else:
                    self.assertEqual(
                        read["bjcp_style"],
                        {
                            "name": name,
                            "edition": 2021,
                            "code": f"{category}{letter}",
                            "official_url": f"https://www.bjcp.org/style/2021/{expected_url}",
                        },
                    )

    async def test_water_matches_bjcp_code_without_confirming_an_ambiguous_style(
        self,
    ) -> None:
        profiles = json.loads(
            (SCHEMAS.parent / "data" / "water_profiles.json").read_text(
                encoding="utf-8"
            )
        )["profiles"]
        for name, category, letter, guide, water_code, confirmed in (
            ("Rye IPA", 21, "B", "BJCP 2021", "21B", False),
            ("Kellerbier", 27, "A", "BJCP 2021", "27A", False),
            ("Rye IPA", 21, "B", "BJCP 2015", None, False),
            ("Rye IPA", 21, "B", "Other 2021", None, False),
            ("Rye IPA", 21, "Z", "BJCP 2021", None, False),
            ("Rye IPA", 21, "", "BJCP 2021", None, False),
            ("Specialty IPA: Rye IPA", 21, "B", "BJCP 2021", "21B", True),
        ):
            with self.subTest(name=name, letter=letter, guide=guide):
                recipe = {
                    **self.original,
                    "style": {
                        "name": name,
                        "category": "Beer",
                        "category_number": category,
                        **({"style_letter": letter} if letter else {}),
                        "style_guide": guide,
                        "type": "beer",
                    },
                    "ibu_estimate": {"value": {"value": 55, "unit": "IBUs"}},
                }
                imported = (
                    await self._command(
                        "import", document=self._document(recipe), position=0
                    )
                )["result"]
                read = (await self._command("get", recipe_id=imported["recipe"]["id"]))[
                    "result"
                ]
                matching_profiles = {
                    profile["name"]
                    for profile in read["water"]["catalog"]
                    if profile.get("matches_style")
                }
                if water_code is None:
                    self.assertEqual(matching_profiles, set())
                else:
                    self.assertTrue(matching_profiles)
                    self.assertEqual(
                        matching_profiles,
                        {
                            profile["name"]
                            for profile in profiles
                            if water_code in profile["bjcp_styles"]
                        },
                    )
                if confirmed:
                    self.assertEqual(read["bjcp_style"]["name"], name)
                    self.assertIn(
                        {
                            "metric": "ibu",
                            "code": "21B",
                            "min": 50,
                            "max": 75,
                            "outside": False,
                        },
                        read["style_ranges"],
                    )
                else:
                    self.assertNotIn("bjcp_style", read)
                    self.assertNotIn("style_ranges", read)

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
            [
                (source["name"], source["values"]["sulfate"])
                for source in sources["author"]
            ],
            [("Mash", 150), ("Sparge", 0)],
        )
        self.assertEqual(sources["author"][0]["values"]["magnesium"], 0)
        self.assertIn("diagnostics", sources["author"][0])
        by_name = {profile["name"]: profile for profile in sources["catalog"]}
        self.assertEqual(by_name["pale_hoppy"]["kind"], "functional")
        self.assertEqual(by_name["pilsen"]["kind"], "historical")

    async def test_invalid_unselected_recipe_prevents_import(self) -> None:
        bad = {**self.original, "batch_size": {"value": 20, "unit": "kg"}}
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

    async def test_non_admin_can_import(self) -> None:
        self.client = self._connect(admin=False)
        response = await self._command(
            "import", document=self._document(self.original), position=0
        )
        self.assertTrue(response["success"], response)
        [recipe] = (await self._command("list"))["result"]
        self.assertEqual(recipe["id"], response["result"]["recipe"]["id"])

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
        self.assertEqual(
            (await self._command("list"))["result"], [self._recipe_entry(imported)]
        )

    async def test_non_admin_reimport_checks_revision(self) -> None:
        original = self._document(self.original)
        imported = (await self._command("import", document=original, position=0))[
            "result"
        ]
        updated = {
            **self.original,
            "name": "Updated recipe",
            "style": {
                "name": "Author's style",
                "category": "Standard American Beer",
                "category_number": 1,
                "style_letter": "A",
                "style_guide": "BJCP 2021",
                "type": "beer",
            },
        }
        fields = {
            "document": self._document(updated),
            "recipe_id": imported["recipe"]["id"],
            "position": 0,
            "expected_revision": 1,
        }
        self.client = self._connect(admin=False)
        reply = await self._command("reimport", **fields)
        self.assertTrue(reply["success"], reply)
        result = reply["result"]
        self.assertEqual(
            result,
            {"recipe": {"id": fields["recipe_id"], "beerjson": updated}, "revision": 2},
        )
        stale = await self._command("reimport", **fields)
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        self.assertEqual(
            (await self._command("list"))["result"],
            [self._recipe_entry(result, "pilsner")],
        )

    async def test_registered_commands_validate_request_fields(self) -> None:
        document = self._document(self.original)
        cases = (
            ("import", {"document": document, "position": "0"}),
            (
                "reimport",
                {"document": document, "position": 0, "recipe_id": "stout"},
            ),
            ("get", {"recipe_id": "stout", "unexpected": True}),
        )
        for command, fields in cases:
            with self.subTest(command=command, fields=fields):
                response = await self._command(command, **fields)
                self.assertEqual(response["error"]["code"], "invalid_format")
        self.assertEqual((await self._command("list"))["result"], [])

    async def test_recipe_water_diagnosis_only_reports_outside_targets(self) -> None:
        for values in ({}, {"chloride": -1}, {"chloride": True}, {"unknown": 10}):
            with self.subTest(values=values):
                response = await self._command("diagnose_water_targets", values=values)
                self.assertEqual(response["error"]["code"], "invalid_format")

        achievable = await self._command(
            "diagnose_water_targets", values={"calcium": 80}
        )
        self.assertEqual(achievable["result"], {})
        impossible = await self._command(
            "diagnose_water_targets",
            values={"calcium": 80, "chloride": 0, "sulfate": 0},
        )
        self.assertEqual(set(impossible["result"]), {"calcium"})
        self.assertLess(impossible["result"]["calcium"], 75)
        self.assertEqual((await self._command("list"))["result"], [])

    async def _batch_command(self, command: str, **fields: object) -> dict:
        return await self._command(command, namespace="batches", **fields)

    async def _import_plannable_recipe(self) -> str:
        recipe = {
            name: value for name, value in self.original.items() if name != "mash"
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        return imported["result"]["recipe"]["id"]

    async def test_preparation_send_is_lazy_and_reports_each_service_call(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        created = (
            await self._batch_command(
                "create",
                recipe_id=recipe_id,
                expected_recipe_revision=1,
                planned_at="2026-12-07T10:00:00+05:00",
                mash_water_volume=20,
                sparge_water_volume=5,
                sparge_water_reserve_volume=1.125,
                use_prechiller=True,
            )
        )["result"]
        batch_id = created["batch"]["id"]
        request = {
            "batch_id": batch_id,
            "expected_revision": created["revision"],
            "expected_recipe_revision": 1,
        }
        flow = AsyncMock()
        entries = []
        self.hass.config_entries = SimpleNamespace(
            flow=SimpleNamespace(async_init=flow), async_entries=lambda domain: entries
        )
        self.hass.config.language = "ru"
        entity_id = "todo.preparation"
        entry = SimpleNamespace(
            entry_id="local-entry", data={"storage_key": slugify("Пивоварение")}
        )

        async def create_list(*args: object, **kwargs: object) -> None:
            entries.append(entry)

        flow.side_effect = create_list
        registry = Mock()
        registry.async_get_entity_id.return_value = entity_id
        self.hass.states.async_set(entity_id, "0")
        ice, water = "freeze_prechiller_ice", "collect_ro_water"
        with (
            patch(
                "custom_components.brewery.adapters.preparation.er.async_get",
                return_value=registry,
            ),
            patch.object(
                type(self.hass.services), "async_call", new_callable=AsyncMock
            ) as add,
        ):
            plan = (await self._batch_command("get", batch_id=batch_id))["result"]
            name = self.original["name"]
            self.assertEqual(
                plan["preparation_tasks"],
                [
                    {"kind": ice, "recipe_name": name, "due_date": "2026-12-03"},
                    {"kind": water, "recipe_name": name, "water_l": 26.125},
                ],
            )
            empty = await self._batch_command(
                "send_preparation", **request, selected=[]
            )
            self.assertEqual(
                empty["result"], {"added": [], "failed": [], "uncertain": []}
            )
            flow.assert_not_awaited()
            add.assert_not_awaited()

            admin, admin_replies = self.client, self.replies
            self.client = self._connect(admin=False)
            absent = await self._batch_command(
                "send_preparation", **request, selected=[water]
            )
            self.assertEqual(
                absent["result"], {"added": [], "failed": [water], "uncertain": []}
            )
            flow.assert_not_awaited()
            add.assert_not_awaited()
            self.client, self.replies = admin, admin_replies

            calendar: list[str] = []
            persisted: list[str] = []

            async def add_item(
                domain: str, service: str, data: dict, **kwargs: object
            ) -> None:
                calendar.append(data["item"])
                if len(calendar) == 1:
                    raise HomeAssistantError(
                        "Simulated save failure after calendar mutation"
                    )
                persisted[:] = calendar

            add.side_effect = add_item
            with self.assertLogs(
                "custom_components.brewery.adapters.preparation", "WARNING"
            ):
                sent = await self._batch_command(
                    "send_preparation", **request, selected=[ice, water]
                )
            self.assertEqual(
                sent["result"],
                {
                    "entity_id": entity_id,
                    "added": [water],
                    "failed": [],
                    "uncertain": [ice],
                },
            )
            flow.assert_awaited_once_with(
                "local_todo",
                context={"source": "user"},
                data={"todo_list_name": "Пивоварение"},
            )
            self.assertEqual(
                [call.args for call in add.await_args_list],
                [
                    (
                        "todo",
                        "add_item",
                        {
                            "entity_id": entity_id,
                            "item": f"Заморозить лёд для предохладителя · {name}",
                            "due_date": "2026-12-03",
                        },
                    ),
                    (
                        "todo",
                        "add_item",
                        {
                            "entity_id": entity_id,
                            "item": f"Набрать осмотическую воду · {name}",
                            "description": "26,13 л",
                        },
                    ),
                ],
            )
            self.assertTrue(
                all(call.kwargs["blocking"] for call in add.await_args_list)
            )
            self.assertEqual(
                persisted,
                [
                    f"Заморозить лёд для предохладителя · {name}",
                    f"Набрать осмотическую воду · {name}",
                ],
            )
            add.reset_mock()
            add.side_effect = None
            self.client = self._connect(admin=False)
            denied = await self._batch_command(
                "send_preparation", **request, selected=[water]
            )
            self.assertEqual(
                denied["result"], {"added": [], "failed": [water], "uncertain": []}
            )
            add.assert_not_awaited()
            permission = Mock()
            self.client.user.__dict__["permissions"] = permission
            allowed = await self._batch_command(
                "send_preparation", **request, selected=[water]
            )
            self.assertEqual(allowed["result"]["added"], [water])
            permission.check_entity.assert_called_once_with(entity_id, "control")
            self.assertEqual(
                add.await_args.kwargs["context"].user_id, self.client.user.id
            )
            # HA can refuse at service dispatch after Brewery checked the entity.
            add.reset_mock()
            add.side_effect = Unauthorized()
            refused = await self._batch_command(
                "send_preparation", **request, selected=[water]
            )
            self.assertEqual(
                refused["result"],
                {
                    "entity_id": entity_id,
                    "added": [],
                    "failed": [water],
                    "uncertain": [],
                },
            )
            add.assert_awaited_once()
            add.side_effect = None
            flow.assert_awaited_once()
            add.reset_mock()
            self.client, self.replies = admin, admin_replies
            self.hass.states.async_set(entity_id, "unavailable")
            rejected = await self._batch_command(
                "send_preparation", **request, selected=[water]
            )
            self.assertEqual(
                rejected["result"],
                {
                    "entity_id": entity_id,
                    "added": [],
                    "failed": [water],
                    "uncertain": [],
                },
            )
            add.assert_not_awaited()
            renamed = "todo.renamed_preparation"
            registry.async_get_entity_id.return_value = renamed
            self.hass.states.async_remove(entity_id)
            self.hass.states.async_set(renamed, "1")
            retry = await self._batch_command(
                "send_preparation", **request, selected=[water]
            )
            self.assertEqual(
                retry["result"],
                {"entity_id": renamed, "added": [water], "failed": [], "uncertain": []},
            )
            registry.async_get_entity_id.assert_called_with(
                "todo", "local_todo", entry.entry_id
            )
            self.assertEqual(add.await_args.args[2]["entity_id"], renamed)
            self.assertEqual(
                persisted.count(f"Заморозить лёд для предохладителя · {name}"), 1
            )

            moved = await self._batch_command(
                "reschedule",
                batch_id=batch_id,
                expected_revision=created["revision"],
                planned_at="2026-12-10T10:00:00+05:00",
            )
            self.assertTrue(moved["success"])
            stale = await self._batch_command(
                "send_preparation", **request, selected=[ice]
            )
            self.assertEqual(stale["error"]["code"], "planning_conflict")
            read = (await self._batch_command("get", batch_id=batch_id))["result"]
            self.assertEqual(read["preparation_tasks"][0]["due_date"], "2026-12-06")
            recipe = {
                key: value for key, value in self.original.items() if key != "mash"
            }
            new_name = "Porter {A}"
            reimported = await self._command(
                "reimport",
                recipe_id=recipe_id,
                expected_revision=1,
                position=0,
                document=self._document({**recipe, "name": new_name}),
            )
            self.assertTrue(reimported["success"])
            stale_recipe = await self._batch_command(
                "send_preparation",
                batch_id=batch_id,
                expected_revision=read["revision"],
                expected_recipe_revision=1,
                selected=[ice],
            )
            self.assertEqual(stale_recipe["error"]["code"], "planning_conflict")
            read = (await self._batch_command("get", batch_id=batch_id))["result"]
            self.assertEqual(read["preparation_tasks"][0]["recipe_name"], new_name)
            flow.assert_awaited_once()
            add.assert_awaited_once()

    async def test_created_conditioning_is_used_in_brew_preparation(self) -> None:
        malt = self.original["ingredients"]["fermentable_additions"][0]
        recipe = {
            **{key: value for key, value in self.original.items() if key != "mash"},
            "ingredients": {
                **self.original["ingredients"],
                "fermentable_additions": [
                    {**malt, "name": name, "amount": {"value": mass, "unit": "kg"}}
                    for name, mass in (("Vienna", 5), ("Pale ale", 3))
                ],
            },
        }
        imported = (
            await self._command("import", document=self._document(recipe), position=0)
        )["result"]
        fields = {
            "recipe_id": imported["recipe"]["id"],
            "expected_recipe_revision": imported["revision"],
        }
        for selection, water in (({}, 160), ({"milling_indices": [0]}, 100)):
            with self.subTest(water=water):
                preview = (
                    await self._batch_command(
                        "preview_grain", **fields, **selection, grain_conditioning=2
                    )
                )["result"]
                expected = {
                    "percentage": {"value": 2, "unit": "%"},
                    "water_mass": {"value": water, "unit": "g"},
                }
                self.assertEqual(preview["grain"]["conditioning"], expected)
                created = (
                    await self._batch_command(
                        "create",
                        **fields,
                        **selection,
                        grain_conditioning=2,
                        planned_at="2026-12-10T12:15:00Z",
                        mash_water_volume=20,
                        sparge_water_volume=0,
                        sparge_water_reserve_volume=2,
                    )
                )["result"]
                batch_id = created["batch"]["id"]
                saved = (await self._batch_command("get", batch_id=batch_id))["result"]
                self.assertEqual(
                    saved["batch"]["clarifications"]["grain_conditioning"],
                    expected["percentage"],
                )
                started = await self._batch_command(
                    "start",
                    batch_id=batch_id,
                    expected_revision=saved["revision"],
                    expected_recipe_revision=fields["expected_recipe_revision"],
                    instruments=["hydrometer_sg_20c"],
                )
                self.assertTrue(started["success"], started)
                state = (
                    await self._command("get", namespace="brews", batch_id=batch_id)
                )["result"]
                self.assertEqual(state["stage"], "preparation")
                self.assertEqual(
                    state["stage_program"]["grain"]["conditioning"], expected
                )

    async def test_grain_preview_uses_selected_effective_mass(self) -> None:
        recipe = {
            **{key: value for key, value in self.original.items() if key != "mash"},
            "ingredients": {
                **self.original["ingredients"],
                "fermentable_additions": [
                    {
                        **self.original["ingredients"]["fermentable_additions"][0],
                        "name": name,
                        "color": {"value": color, "unit": "Lovi"},
                        "type": "grain",
                        "grain_group": group,
                        "amount": {"value": mass, "unit": unit},
                    }
                    for name, group, mass, unit, color in (
                        ("Malt", "base", 4, "kg", 2),
                        ("Flaked oats", "flaked", 0.5, "kg", 3),
                        ("Malt", "base", 0.5, "kg", 80),
                        ("Volume-based grain", "base", 1, "l", 5),
                    )
                ],
            },
        }
        imported = (
            await self._command("import", document=self._document(recipe), position=0)
        )["result"]
        fields = {
            "recipe_id": imported["recipe"]["id"],
            "expected_recipe_revision": imported["revision"],
            "recipe_scale": 0.5,
            "grain_conditioning": 2,
        }
        result = (
            await self._batch_command("preview_grain", **fields, milling_indices=[0])
        )["result"]
        self.assertEqual([option["index"] for option in result["options"]], [0, 2])
        self.assertEqual(
            [option["color"]["value"] for option in result["options"]], [2, 80]
        )
        grain = result["grain"]
        self.assertEqual(
            [item["color"]["value"] for item in grain["items"]], [2, 3, 80]
        )
        self.assertEqual(grain["total_mass"], {"value": 2.5, "unit": "kg"})
        self.assertEqual(grain["milling_mass"], {"value": 2, "unit": "kg"})
        self.assertEqual(
            grain["conditioning"]["water_mass"], {"value": 40, "unit": "g"}
        )

        create_fields = {
            "recipe_id": fields["recipe_id"],
            "expected_recipe_revision": fields["expected_recipe_revision"],
            "planned_at": "2026-12-10T12:15:00Z",
            "mash_water_volume": 20,
            "sparge_water_volume": 0,
            "sparge_water_reserve_volume": 2,
        }
        created = (await self._batch_command("create", **create_fields))["result"]
        batch_id = created["batch"]["id"]
        self.assertNotIn("milling_indices", created["batch"]["clarifications"])
        self.assertNotIn("grain_conditioning", created["batch"]["clarifications"])

        for index in (1, 3):
            with self.subTest(index=index):
                invalid = {"milling_indices": [index]}
                preview = await self._batch_command(
                    "preview_grain", **fields, **invalid
                )
                new = await self._batch_command("create", **create_fields, **invalid)

                def store_legacy_selection(
                    store: DocumentStore, selection: int = index
                ) -> int:
                    current = store.read("batch", batch_id)
                    assert current is not None
                    payload = current.payload
                    payload["clarifications"] = {"milling_indices": [selection]}
                    with store.transaction():
                        return store.update(
                            "batch",
                            batch_id,
                            payload,
                            summary=batch_summary(payload),
                            expected_revision=current.revision,
                        ).revision

                revision = await self.hass.data[STORAGE].async_run(
                    store_legacy_selection
                )
                basis = {
                    "batch_id": batch_id,
                    "expected_revision": revision,
                    "expected_recipe_revision": fields["expected_recipe_revision"],
                }
                read = (await self._batch_command("get", batch_id=batch_id))["result"]
                self.assertEqual(read["batch"]["clarifications"], invalid)
                saved = await self._batch_command("set_grain", **basis, **invalid)
                started = await self._batch_command("start", **basis)
                for reply in (preview, new, saved, started):
                    self.assertEqual(
                        reply["error"]["code"], "milling_selection_outdated"
                    )
                self.assertEqual(
                    (await self._batch_command("get", batch_id=batch_id))["result"],
                    read,
                )

        corrected = (
            await self._batch_command("set_grain", **basis, milling_indices=[])
        )["result"]
        self.assertEqual(corrected["batch"]["clarifications"]["milling_indices"], [])
        started = await self._batch_command(
            "start", **(basis | {"expected_revision": corrected["revision"]})
        )
        self.assertIn("started_at", started["result"]["batch"]["brew"])
        state = (await self._command("get", namespace="brews", batch_id=batch_id))[
            "result"
        ]
        self.assertEqual(
            [
                item["color"]["value"]
                for item in state["stage_program"]["grain"]["items"]
            ],
            [2, 3, 80],
        )

    async def test_creation_form_projects_one_recipe_revision_with_raw_water_proposals(
        self,
    ) -> None:
        temperature = {"value": 67, "unit": "C"}
        for infusion, sparge in ((-1, 15), (0, 15), (20, 15), (20, -1), (20, 0)):
            with self.subTest(infusion=infusion, sparge=sparge):
                recipe = {
                    **self.original,
                    "name": f"Proposal {infusion}/{sparge}",
                    "mash": {
                        "name": "Mash",
                        "grain_temperature": temperature,
                        "mash_steps": [
                            {
                                "name": kind,
                                "type": kind,
                                "step_temperature": temperature,
                                "step_time": {"value": 10, "unit": "min"},
                                "amount": {"value": amount, "unit": "l"},
                            }
                            for kind, amount in (
                                ("infusion", infusion),
                                ("sparge", sparge),
                            )
                        ],
                    },
                }
                imported = (
                    await self._command(
                        "import", document=self._document(recipe), position=0
                    )
                )["result"]
                recipe_id = imported["recipe"]["id"]
                form = (await self._batch_command("create_form", recipe_id=recipe_id))[
                    "result"
                ]
                rows = (await self._command("list"))["result"]
                heading = next(row for row in rows if row["id"] == recipe_id)
                self.assertEqual(form["recipe_heading"], heading)
                self.assertEqual(form["batch_size"], recipe["batch_size"])
                self.assertEqual(form["recipe_revision"], heading["revision"])
                proposal = form["form"]["data"]
                self.assertEqual(
                    tuple(
                        proposal[key]
                        for key in (
                            "mash_water_volume",
                            "sparge_water_volume",
                            "sparge_water_reserve_volume",
                        )
                    ),
                    (infusion, sparge, 2),
                )
                prepared = {
                    "mash_water_volume": infusion if infusion >= 0 else 21,
                    "sparge_water_volume": sparge if sparge >= 0 else 15,
                    "sparge_water_reserve_volume": proposal[
                        "sparge_water_reserve_volume"
                    ],
                }
                created = (
                    await self._batch_command(
                        "create",
                        recipe_id=recipe_id,
                        expected_recipe_revision=form["recipe_revision"],
                        planned_at="2026-12-19T10:00:00Z",
                        grain_conditioning=2,
                        use_prechiller=False,
                        **prepared,
                    )
                )["result"]["batch"]
                for key, amount in prepared.items():
                    self.assertEqual(
                        created["water_plan"][key]["volume"]["value"], amount
                    )
                self.assertEqual(
                    created["clarifications"]["mash_ph_target"],
                    {"lower": 5.2, "upper": 5.6},
                )
                self.assertEqual(
                    created["clarifications"]["grain_conditioning"]["value"], 2
                )
                self.assertNotIn("milling_indices", created["clarifications"])
                self.assertNotIn("chiller_type", created["clarifications"])
                self.assertFalse(created["clarifications"]["use_prechiller"])

    async def test_scaling_preview_is_read_only_and_mutations_recheck_basis(
        self,
    ) -> None:
        temperature = {"value": 67, "unit": "C"}
        original = {
            **self.original,
            "batch_size": {"value": 28, "unit": "l"},
            "style": {
                "name": "Blonde Ale",
                "category": "Beer",
                "type": "beer",
                "style_guide": "BJCP 2021",
            },
            "mash": {
                "name": "Mash",
                "grain_temperature": temperature,
                "mash_steps": [
                    {
                        "name": kind,
                        "type": kind,
                        "step_temperature": temperature,
                        "step_time": {"value": 10, "unit": "min"},
                        "amount": {"value": value, "unit": "l"},
                    }
                    for kind, value in (("infusion", 19), ("sparge", 15))
                ],
            },
        }
        recipe = (
            await self._command("import", document=self._document(original), position=0)
        )["result"]
        recipe_id = recipe["recipe"]["id"]
        self.client = self._connect(admin=False)
        compact = (
            await self._batch_command(
                "preview_scaling",
                recipe_id=recipe_id,
                enabled=True,
                anchor="mash",
                volume=15.2,
                reserve=2,
            )
        )["result"]
        self.assertAlmostEqual(compact["volumes"]["sparge"], 12)
        self.assertAlmostEqual(compact["recipe_scale"], 0.8)
        response = await self._batch_command(
            "preview_scaling",
            recipe_id=recipe_id,
            enabled=True,
            anchor="mash",
            volume=16,
            reserve=2,
        )
        preview = response["result"]
        scale = 16 / 19
        sparge = 15 * scale
        self.assertEqual(preview["volumes"], {"mash": 16, "sparge": sparge})
        self.assertEqual(preview["recipe_scale"], scale)
        self.assertEqual(preview["preparation_l"], 16 + sparge + 2)
        original_malt = original["ingredients"]["fermentable_additions"][0]["amount"]
        preview_malt = preview["effective"]["beerjson"]["ingredients"][
            "fermentable_additions"
        ][0]["amount"]
        self.assertEqual(preview_malt["value"], original_malt["value"] * scale)
        self.assertEqual((await self._batch_command("list"))["result"], [])
        fields = {
            "recipe_id": recipe_id,
            "planned_at": "2026-12-10T12:15:00Z",
            "mash_water_volume": 16,
            "sparge_water_volume": sparge,
            "sparge_water_reserve_volume": 2,
            "expected_recipe_revision": preview["recipe_revision"],
            "recipe_scale": scale,
        }
        invalid = await self._batch_command("create", **{**fields, "recipe_scale": 1})
        self.assertEqual(invalid["error"]["code"], "invalid_planning")
        self.assertEqual((await self._batch_command("list"))["result"], [])

        created = (await self._batch_command("create", **fields))["result"]
        batch_id = created["batch"]["id"]
        current = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(current["effective_recipe"], preview["effective"])
        self.assertEqual(current["edit_form"]["data"]["sparge_water_volume"], sparge)
        self.assertTrue(current["edit_form"]["data"]["scale_recipe"])
        self.assertFalse(current["scaling_outdated"])
        style = {"edition": 2021, "code": "18A", "name": "Blonde Ale"}
        self.assertEqual(current["bjcp_style"], style)
        exported = (await self._batch_command("export", batch_id=batch_id))["result"]
        [beerjson] = json.loads(exported["document"])["beerjson"]["recipes"]
        self.assertEqual(beerjson["batch_size"], {"value": 28 * scale, "unit": "l"})

        manual = {
            "mash_water_volume": 19,
            "sparge_water_volume": 15,
            "sparge_water_reserve_volume": 2,
        }

        restored = (
            await self._batch_command(
                "preview_scaling",
                recipe_id=recipe_id,
                batch_id=batch_id,
                expected_revision=current["revision"],
                enabled=False,
                anchor="restore",
                reserve=2,
            )
        )["result"]
        self.assertEqual(restored["volumes"], {"mash": 19, "sparge": 15})
        reset = (
            await self._batch_command(
                "set_water_volumes",
                batch_id=batch_id,
                expected_revision=current["revision"],
                expected_recipe_revision=restored["recipe_revision"],
                **manual,
            )
        )["result"]
        after_reset = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertNotIn("recipe_scale", reset["batch"])
        self.assertEqual(after_reset["effective_recipe"], recipe["recipe"])

        another_scaled = (await self._batch_command("create", **fields))["result"]
        original["mash"]["mash_steps"][0]["amount"]["value"] = 24
        original["mash"]["mash_steps"][1]["amount"]["value"] = 16
        updated_recipe = await self._command(
            "reimport",
            recipe_id=recipe_id,
            document=self._document(original),
            position=0,
            expected_revision=restored["recipe_revision"],
        )
        self.assertTrue(updated_recipe["success"], updated_recipe)
        outdated = (
            await self._batch_command("get", batch_id=another_scaled["batch"]["id"])
        )["result"]
        self.assertTrue(outdated["scaling_outdated"])
        self.assertNotIn("effective_recipe", outdated)
        self.assertNotIn("diagnostics", outdated)
        self.assertEqual(outdated["bjcp_style"], style)
        blocked_export = await self._batch_command(
            "export", batch_id=another_scaled["batch"]["id"]
        )
        self.assertEqual(blocked_export["error"]["code"], "recipe_scale_outdated")
        self.assertNotIn("result", blocked_export)
        stale = {
            **manual,
            "expected_recipe_revision": restored["recipe_revision"],
        }
        stale_create = await self._batch_command(
            "create", recipe_id=recipe_id, planned_at=fields["planned_at"], **stale
        )
        stale_update = await self._batch_command(
            "set_water_volumes",
            batch_id=batch_id,
            expected_revision=reset["revision"],
            recipe_scale=1,
            **stale,
        )
        self.assertEqual(stale_create["error"]["code"], "planning_conflict")
        self.assertEqual(stale_update["error"]["code"], "planning_conflict")
        unchanged = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(unchanged["revision"], reset["revision"])
        self.assertEqual(unchanged["batch"], reset["batch"])
        unknown_recipe = {
            **original,
            "style": {**original["style"], "name": "Unlisted ale"},
        }
        reimported = await self._command(
            "reimport",
            recipe_id=recipe_id,
            document=self._document(unknown_recipe),
            position=0,
            expected_revision=outdated["recipe_revision"],
        )
        self.assertTrue(reimported["success"], reimported)
        unresolved = (
            await self._batch_command("get", batch_id=another_scaled["batch"]["id"])
        )["result"]
        self.assertTrue(unresolved["scaling_outdated"])
        self.assertNotIn("effective_recipe", unresolved)
        self.assertNotIn("bjcp_style", unresolved)

    async def _create_batch_id(self, recipe_id: str, planned_at: str) -> str:
        result = await self._batch_command(
            "create",
            recipe_id=recipe_id,
            planned_at=planned_at,
            mash_water_volume=10,
            sparge_water_volume=0,
            sparge_water_reserve_volume=2,
        )
        self.assertTrue(result["success"], result)
        return result["result"]["batch"]["id"]

    async def test_batch_style_resolves_only_pinned_bjcp_identity(self) -> None:
        recognized = {
            "name": "American Light Lager",
            "category": "Standard American Beer",
            "category_number": 1,
            "style_letter": "A",
            "style_guide": "BJCP 2021",
            "type": "beer",
        }
        original = {key: value for key, value in self.original.items() if key != "mash"}
        cases = (
            (recognized, {"edition": 2021, "code": "1A", "name": recognized["name"]}),
            ({**recognized, "name": "Author's light lager"}, None),
            (
                {
                    **recognized,
                    "name": "Unspecified Specialty IPA",
                    "category_number": 21,
                    "style_letter": "B",
                },
                None,
            ),
            ({**recognized, "style_guide": "BJCP 2015"}, None),
        )
        for day, (pinned, expected) in enumerate(cases, start=1):
            with self.subTest(pinned=pinned):
                imported = await self._command(
                    "import",
                    document=self._document({**original, "style": pinned}),
                    position=0,
                )
                recipe_id = imported["result"]["recipe"]["id"]
                batch_id = await self._create_batch_id(
                    recipe_id, f"2090-02-{day:02d}T10:00:00Z"
                )
                started = await self._batch_command(
                    "start",
                    batch_id=batch_id,
                    expected_revision=1,
                    expected_recipe_revision=1,
                )
                self.assertTrue(started["success"], started)
                current = {**recognized, "name": "American Lager", "style_letter": "B"}
                reimported = await self._command(
                    "reimport",
                    recipe_id=recipe_id,
                    expected_revision=1,
                    position=0,
                    document=self._document({**original, "style": current}),
                )
                self.assertTrue(reimported["success"], reimported)
                read_recipe = await self._command("get", recipe_id=recipe_id)
                self.assertEqual(read_recipe["result"]["bjcp_style"]["code"], "1B")
                result = (await self._batch_command("get", batch_id=batch_id))["result"]
                self.assertEqual(result["batch"], started["result"]["batch"])
                self.assertEqual(result["revision"], started["result"]["revision"])
                self.assertEqual(
                    result["batch"]["brew"]["recipe"]["beerjson"]["style"], pinned
                )
                if expected is None:
                    self.assertNotIn("bjcp_style", result)
                else:
                    self.assertEqual(result["bjcp_style"], expected)

    async def test_batch_catalog_after_restart(self) -> None:
        self.assertEqual((await self._batch_command("list"))["result"], [])
        invalid = await self._batch_command("list", batch_id="unexpected")
        self.assertEqual(invalid["error"]["code"], "invalid_format")
        recipe_id = await self._import_plannable_recipe()

        future = await self._create_batch_id(recipe_id, "2090-01-01T10:00:00+05:00")
        tied = await self._create_batch_id(recipe_id, "2090-01-01T05:00:00z")
        moved = await self._create_batch_id(recipe_id, "2000-01-02T03:00:00Z")
        overdue = await self._create_batch_id(recipe_id, "2000-01-01T03:00:00Z")
        started = await self._create_batch_id(recipe_id, "2090-01-01T00:00:00Z")
        self.assertTrue(
            (
                await self._batch_command(
                    "start",
                    batch_id=started,
                    expected_revision=1,
                    expected_recipe_revision=1,
                )
            )["success"]
        )
        self.assertTrue(
            (
                await self._command(
                    "reimport",
                    recipe_id=recipe_id,
                    expected_revision=1,
                    position=0,
                    document=self._document(
                        {
                            **{
                                key: value
                                for key, value in self.original.items()
                                if key != "mash"
                            },
                            "name": "Revised name",
                        }
                    ),
                )
            )["success"]
        )
        before = (await self._batch_command("list"))["result"]
        self.assertEqual(
            [entry["batch_id"] for entry in before],
            [*sorted((future, tied)), moved, overdue, started],
        )

        new_date = "2089-12-31T23:00:00-03:00"
        self.assertTrue(
            (
                await self._batch_command(
                    "reschedule",
                    batch_id=moved,
                    planned_at=new_date,
                    expected_revision=1,
                )
            )["success"]
        )
        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        unavailable = await self._batch_command("list")
        self.assertEqual(unavailable["error"]["code"], "planning_unavailable")
        await self.hass.async_stop(force=True)
        await self._start()

        self.client = self._connect(admin=False)
        entries = (await self._batch_command("list"))["result"]
        self.assertEqual(
            entries,
            [
                {
                    "batch_id": moved,
                    "recipe_id": recipe_id,
                    "recipe_name": "Revised name",
                    "planned_at": new_date,
                    "status": "planned",
                    "revision": 2,
                },
                *[entry for entry in before if entry["batch_id"] != moved],
            ],
        )
        self.assertEqual(
            [entry["recipe_name"] for entry in entries],
            ["Revised name"] * 4 + [self.original["name"]],
        )
        self.assertEqual(
            [entry["status"] for entry in entries], ["planned"] * 4 + ["active"]
        )
        read = await self._batch_command("get", batch_id=future)
        self.assertEqual(read["result"]["batch"]["id"], future)
        stale = await self._batch_command(
            "reschedule", batch_id=moved, planned_at=new_date, expected_revision=1
        )
        self.assertEqual(stale["error"]["code"], "planning_conflict")

    async def test_catalog_projections_diagnose_corruption_without_reading_payload(
        self,
    ) -> None:
        recipe_id = await self._import_plannable_recipe()
        planned_id = await self._create_batch_id(recipe_id, "2090-01-01T10:00:00Z")
        started = await self._start_brew_for_ws(recipe_id=recipe_id)
        started_id = started["batch"]["id"]
        path = Path(self.directory) / ".storage" / "brewery" / "brewery.sqlite3"
        connect = sqlite3.connect

        def without_payload(*args, **kwargs):
            connection = connect(*args, **kwargs)
            connection.set_authorizer(
                lambda action, table, column, *_: (
                    sqlite3.SQLITE_DENY
                    if (action, table, column)
                    == (sqlite3.SQLITE_READ, "documents", "payload")
                    else sqlite3.SQLITE_OK
                )
            )
            return connection

        with closing(connect(path, autocommit=True)) as raw:

            def overwrite(document_id, column, value):
                assert column in {"payload", "summary"}
                raw.execute(
                    f"UPDATE documents SET {column} = ? WHERE document_id = ?",  # noqa: S608
                    (value, document_id),
                )

            def projection(document_id):
                return raw.execute(
                    "SELECT summary FROM documents WHERE document_id = ?",
                    (document_id,),
                ).fetchone()[0]

            recipe_json = projection(recipe_id)
            planned_json = projection(planned_id)
            started_json = projection(started_id)
            original_name = json.loads(recipe_json)["name"]
            overwrite(recipe_id, "summary", json.dumps({"name": "External label"}))
            with patch.object(sqlite3, "connect", without_payload):
                [entry] = (await self._command("list"))["result"]
                self.assertEqual(entry["name"], "External label")
                rows = (await self._batch_command("list"))["result"]
                self.assertEqual(
                    [row["recipe_name"] for row in rows],
                    ["External label", original_name],
                )
                self.assertEqual(
                    await self.hass.data[STORAGE].async_run(active_brews),
                    [
                        {
                            "batch_id": started_id,
                            "recipe_id": recipe_id,
                            "recipe_name": original_name,
                            "started_at": started["batch"]["brew"]["started_at"],
                        }
                    ],
                )
            detail = (await self._command("get", recipe_id=recipe_id))["result"]
            self.assertEqual(detail["recipe"]["beerjson"]["name"], original_name)
            overwrite(recipe_id, "summary", recipe_json)

            planned = json.loads(planned_json)
            active = json.loads(started_json)
            ended = "2026-12-19T20:17:42.123456789+00:00"
            cancelled = {**active, "status": "cancelled", "stage": "cancelled"}
            no_name = {
                key: value for key, value in active.items() if key != "recipe_name"
            }
            for document_id, malformed in (
                (planned_id, "null"),
                (planned_id, "{"),
                (
                    planned_id,
                    json.dumps({**planned, "started_at": active["started_at"]}),
                ),
                (planned_id, json.dumps({**planned, "recipe_id": "missing"})),
                (started_id, json.dumps({**active, "stage": "completed"})),
                (
                    started_id,
                    json.dumps({**active, "status": "cancelled", "stage": "completed"}),
                ),
                (planned_id, json.dumps({**planned, "ended_at": ended})),
                (started_id, json.dumps({**active, "ended_at": ended})),
                (started_id, json.dumps(cancelled)),
                (started_id, json.dumps({**cancelled, "ended_at": ended[:-6]})),
                (started_id, json.dumps(no_name)),
                (started_id, json.dumps({**active, "stage": "not a stage"})),
            ):
                with self.subTest(malformed=malformed):
                    overwrite(document_id, "summary", malformed)
                    with patch.object(sqlite3, "connect", without_payload):
                        reply = await self._batch_command("list")
                        self.assertEqual(reply["error"]["code"], "invalid_storage")
                        self.assertIn(document_id, reply["error"]["message"])
                    overwrite(
                        document_id,
                        "summary",
                        planned_json if document_id == planned_id else started_json,
                    )

            historical_stage = "legacy_stage_42"
            self.assertNotIn(
                historical_stage,
                {
                    stage["name"]
                    for stage in started["batch"]["brew"]["process"]["stages"]
                },
            )
            overwrite(
                started_id, "summary", json.dumps({**active, "stage": historical_stage})
            )
            with patch.object(sqlite3, "connect", without_payload):
                rows = (await self._batch_command("list"))["result"]
                row = next(row for row in rows if row["batch_id"] == started_id)
                self.assertEqual(
                    (row["stage"], row["status"]), (historical_stage, "active")
                )
                [member] = await self.hass.data[STORAGE].async_run(active_brews)
                self.assertEqual(member["batch_id"], started_id)
            overwrite(started_id, "summary", started_json)

            for invalid in (
                {"name": False},
                {
                    "name": "Invalid color",
                    "color_estimate": {"value": 0, "unit": "Lux"},
                },
                {"name": "Invalid IBU", "ibu": None},
                {
                    "name": "Invalid ABV",
                    "alcohol_by_volume": {"value": True, "unit": "%"},
                },
                {"name": "Invalid style", "style": {"name": "Porter"}},
            ):
                with self.subTest(invalid=invalid):
                    overwrite(recipe_id, "summary", json.dumps(invalid))
                    with patch.object(sqlite3, "connect", without_payload):
                        reply = await self._command("list")
                        self.assertEqual(reply["error"]["code"], "invalid_storage")
            overwrite(recipe_id, "summary", recipe_json)

            overwrite(started_id, "payload", "{}")
            with patch.object(sqlite3, "connect", without_payload):
                self.assertTrue((await self._batch_command("list"))["success"])
                self.assertTrue(await self.hass.data[STORAGE].async_run(active_brews))
            self.assertFalse(
                (await self._batch_command("get", batch_id=started_id))["success"]
            )
            self.assertTrue(
                (await self._batch_command("get", batch_id=planned_id))["success"]
            )

    async def test_delete_planned_batch_and_recipe_preserves_started_batch(
        self,
    ) -> None:
        recipe_id = await self._import_plannable_recipe()
        recipe = {"recipe_id": recipe_id, "expected_revision": 1}

        batch_id = await self._create_batch_id(recipe_id, "2090-01-01T10:00:00Z")
        planned = {"batch_id": batch_id, "expected_revision": 1}
        started_id = await self._create_batch_id(recipe_id, "2090-01-02T10:00:00Z")
        started = await self._batch_command(
            "start",
            batch_id=started_id,
            expected_revision=1,
            expected_recipe_revision=1,
        )
        self.assertTrue(started["success"])

        self.client = self._connect(admin=False)
        self.assertEqual(
            (await self._command("delete", **recipe))["error"]["code"], "unauthorized"
        )
        self.assertEqual(
            (await self._batch_command("delete", **planned))["error"]["code"],
            "unauthorized",
        )
        self.client = self._connect(admin=True)

        self.assertEqual(
            (await self._command("delete", **recipe))["error"]["code"], "recipe_in_use"
        )
        self.assertEqual(
            (
                await self._batch_command(
                    "delete", batch_id=batch_id, expected_revision=2
                )
            )["error"]["code"],
            "planning_conflict",
        )
        self.assertEqual(
            (
                await self._batch_command(
                    "delete", batch_id=started_id, expected_revision=2
                )
            )["error"]["code"],
            "batch_started",
        )
        self.assertTrue((await self._batch_command("delete", **planned))["success"])
        self.assertEqual(
            (await self._batch_command("delete", **planned))["error"]["code"],
            "batch_not_found",
        )
        self.assertEqual(
            (await self._command("delete", recipe_id=recipe_id, expected_revision=2))[
                "error"
            ]["code"],
            "revision_conflict",
        )
        self.assertTrue((await self._command("delete", **recipe))["success"])
        self.assertEqual(
            (await self._command("delete", **recipe))["error"]["code"],
            "recipe_not_found",
        )
        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        await self.hass.async_stop(force=True)
        await self._start()

        self.assertEqual((await self._command("list"))["result"], [])
        entries = (await self._batch_command("list"))["result"]
        self.assertEqual([entry["batch_id"] for entry in entries], [started_id])
        preserved = await self._batch_command("get", batch_id=started_id)
        self.assertEqual(preserved["result"]["batch"], started["result"]["batch"])

    async def _terminal_batch_with_fermentation(
        self, *, confirmed: bool, completed: bool = False
    ) -> tuple[dict, list]:
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]
        revision = started["revision"]
        for action in (
            *_START_MASH,
            "finish_mashing",
            "measure_start_volume",
            "finish_lautering",
            "start_boil",
            "finish_boil",
            "prepare_fermenter",
            "finish_cooling",
            "record_transfer",
        ):
            values = (
                {"name": "Synthetic", "yeast_index": "0"}
                if action == "record_transfer"
                else {"value": 20, "temperature": 20}
                if action == "measure_start_volume"
                else {}
            )
            reply = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], reply)
            revision = reply["result"]["state"]["revision"]

        def link_synthetic_entry(store: DocumentStore) -> int:
            current = store.read("batch", batch_id)
            assert current is not None
            batch = current.payload
            transfer = next(
                row for row in batch["brew"]["journal"] if row["type"] == "transfer"
            )
            if confirmed:
                transfer["fermentation_entry_id"] = "synthetic-entry"
            transfer["fermentation_batch_id"] = "4644432a-d3f5-4db4-b4b2-6dc9a29515f6"
            with store.transaction():
                return store.replace(
                    "batch",
                    batch_id,
                    batch,
                    expected_revision=current.revision,
                    summary=batch_summary(batch),
                )

        linked_revision = await self.hass.data[STORAGE].async_run(link_synthetic_entry)
        terminal = await self._command(
            "execute",
            namespace="brews",
            batch_id=batch_id,
            action="finish_brew" if completed else "cancel_brew",
            confirm_skips=True,
            expected_revision=linked_revision,
        )
        self.assertTrue(terminal["success"], terminal)
        target = {
            "batch_id": batch_id,
            "expected_revision": terminal["result"]["state"]["revision"],
        }
        catalog = (await self._batch_command("list"))["result"]
        [transfer] = catalog[0]["transfers"]
        self.assertEqual(
            transfer["fermentation_batch_id"], "4644432a-d3f5-4db4-b4b2-6dc9a29515f6"
        )
        self.assertEqual(
            transfer.get("fermentation_entry_id"),
            "synthetic-entry" if confirmed else None,
        )
        self.assertEqual(
            catalog[0]["status"], "completed" if completed else "cancelled"
        )
        return target, catalog

    async def _delete_terminal_batch(self, target: dict, *, remaining: list) -> None:
        config_entries = Mock()
        with (
            patch.object(self.hass, "config_entries", config_entries),
            patch.object(
                type(self.hass.services), "async_call", new_callable=AsyncMock
            ) as call,
        ):
            deleted = await self._batch_command("delete", **target)
        call.assert_not_called()
        self.assertEqual(config_entries.mock_calls, [])
        self.assertTrue(deleted["success"], deleted)
        self.assertEqual((await self._batch_command("list"))["result"], remaining)
        missing = await self._batch_command("get", batch_id=target["batch_id"])
        self.assertEqual(missing["error"]["code"], "batch_not_found")

    async def test_delete_cancelled_batch_with_prepared_fermentation(self) -> None:
        target, _ = await self._terminal_batch_with_fermentation(confirmed=False)
        await self._delete_terminal_batch(target, remaining=[])

    async def test_delete_completed_batch_with_prepared_fermentation(self) -> None:
        target, _ = await self._terminal_batch_with_fermentation(
            confirmed=False, completed=True
        )
        await self._delete_terminal_batch(target, remaining=[])

    async def test_delete_cancelled_batch_rolls_back_then_removes_payload_and_summary(
        self,
    ) -> None:
        await self._check_terminal_batch_deletion(completed=False)

    async def test_delete_completed_batch_rolls_back_then_removes_payload_and_summary(
        self,
    ) -> None:
        await self._check_terminal_batch_deletion(completed=True)

    async def _check_terminal_batch_deletion(self, *, completed: bool) -> None:
        target, _ = await self._terminal_batch_with_fermentation(
            confirmed=True, completed=completed
        )
        batch_id = target["batch_id"]
        original = (await self._batch_command("get", batch_id=batch_id))["result"]
        recipes = (await self._command("list"))["result"]
        other_id = await self._create_batch_id(recipes[0]["id"], "2090-02-01T10:00:00Z")
        other = (await self._batch_command("get", batch_id=other_id))["result"]
        catalog = (await self._batch_command("list"))["result"]

        self.client = self._connect(admin=False)
        denied = await self._batch_command("delete", **target)
        self.assertEqual(denied["error"]["code"], "unauthorized")
        self.client = self._connect(admin=True)
        stale = await self._batch_command(
            "delete",
            batch_id=batch_id,
            expected_revision=target["expected_revision"] - 1,
        )
        self.assertEqual(stale["error"]["code"], "planning_conflict")
        admin, admin_replies = self.client, self.replies
        reader = self._connect(admin=False)
        reader_replies = self.replies
        reader.async_handle({"id": 1, "type": "brewery/catalog/subscribe"})

        async def receive():
            reply = await asyncio.wait_for(reader_replies.get(), 5)
            return reply if isinstance(reply, dict) else json.loads(reply)

        self.assertTrue((await receive())["success"])
        self.client, self.replies = admin, admin_replies
        with self._denied_sqlite_commit(), self.assertLogs(__name__, level="ERROR"):
            failed = await self._batch_command("delete", **target)
        self.assertEqual(failed["error"]["code"], "unknown_error")
        self.assertEqual(
            (await self._batch_command("get", batch_id=batch_id))["result"], original
        )
        self.assertEqual((await self._batch_command("list"))["result"], catalog)

        await self.hass.async_block_till_done()
        self.assertTrue(reader_replies.empty())

        await self._delete_terminal_batch(
            target, remaining=[row for row in catalog if row["batch_id"] == other_id]
        )
        self.assertEqual(
            (await self._batch_command("get", batch_id=other_id))["result"], other
        )
        event = await receive()
        self.assertEqual(
            (event["type"], event["event"]), ("event", {"catalogs": ["batches"]})
        )
        self.assertEqual(
            (await self._batch_command("delete", **target))["error"]["code"],
            "batch_not_found",
        )
        self.assertEqual((await self._command("list"))["result"], recipes)
        await self.hass.async_block_till_done()
        self.assertTrue(reader_replies.empty())
        reader.async_handle_close()

    async def test_delete_storage_failure_rolls_back(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        delete = DocumentStore.delete

        def fail_before_commit(store: DocumentStore, *args: Any, **kwargs: Any) -> None:
            delete(store, *args, **kwargs)
            raise OperationalError("write interrupted")

        with (
            patch.object(DocumentStore, "delete", fail_before_commit),
            self.assertLogs(__name__, level="ERROR"),
        ):
            failed = await self._command(
                "delete", recipe_id=recipe_id, expected_revision=1
            )
        self.assertEqual(failed["error"]["code"], "unknown_error")
        self.assertTrue((await self._command("get", recipe_id=recipe_id))["success"])

    async def test_batch_forms_edits_and_concurrent_start(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        volumes = {
            "mash_water_volume": 10.1,
            "sparge_water_volume": 0,
            "sparge_water_reserve_volume": 2,
        }
        creation = {
            "recipe_id": recipe_id,
            "planned_at": "2026-12-07T10:00:00z",
            **volumes,
        }
        self.client = self._connect(admin=False)
        creation_form = (await self._batch_command("create_form", recipe_id=recipe_id))[
            "result"
        ]
        self.assertEqual(creation_form["recipe_revision"], 1)
        self.assertEqual(creation_form["water_targets"], {})
        form = creation_form["form"]
        self.assertEqual(
            form["data"],
            {
                "sparge_water_reserve_volume": 2,
                "chiller_type": "unspecified",
                "mash_ph_lower": 5.2,
                "mash_ph_upper": 5.6,
                "mash_ph_lower_default": 5.2,
                "mash_ph_upper_default": 5.6,
                "use_prechiller": False,
            },
        )
        self.assertEqual(
            {field["name"] for field in form["schema"]},
            {
                *volumes,
                "planned_at",
                "chiller_type",
                "use_prechiller",
                "mash_ph_lower",
                "mash_ph_upper",
            },
        )
        incomplete = {
            field: value
            for field, value in creation.items()
            if field != "sparge_water_volume"
        }
        invalid = await self._batch_command("create", **incomplete)
        self.assertEqual(invalid["error"]["code"], "invalid_format")
        created = (await self._batch_command("create", **creation))["result"]
        batch_id = created["batch"]["id"]
        initial = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(
            initial["edit_form"]["data"]["planned_at"], "2026-12-07T10:00:00"
        )
        self.assertEqual(initial["batch"]["brew"]["planned_at"], creation["planned_at"])
        moved = (
            await self._batch_command(
                "reschedule",
                batch_id=batch_id,
                expected_revision=created["revision"],
                planned_at="2026-12-08T10:00:00Z",
            )
        )["result"]
        edited = (
            await self._batch_command(
                "set_water_volumes",
                batch_id=batch_id,
                expected_revision=moved["revision"],
                **{**volumes, "mash_water_volume": 14.5},
            )
        )["result"]
        current = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(current["batch"], edited["batch"])
        self.assertEqual(
            current["edit_form"]["data"],
            {
                **volumes,
                "mash_water_volume": 14.5,
                "planned_at": "2026-12-08T10:00:00",
                "chiller_type": "unspecified",
                "mash_ph_lower": 5.2,
                "mash_ph_upper": 5.6,
                "mash_ph_lower_default": 5.2,
                "mash_ph_upper_default": 5.6,
                "use_prechiller": False,
            },
        )

        [field] = current["start_form"]["schema"]
        self.assertEqual(field["name"], "instruments")
        self.assertTrue(field["selector"]["select"]["multiple"])
        self.assertFalse(field["required"])
        self.assertIn(
            {"value": "ph818", "label_key": "instruments.ph818.title"},
            field["selector"]["select"]["options"],
        )
        request = {
            "id": 1,
            "type": "brewery/batches/start",
            "batch_id": batch_id,
            "instruments": ["refractometer_brix_atc_32", "ph818"],
            "expected_revision": current["revision"],
            "expected_recipe_revision": current["recipe_revision"],
        }
        first = self._connect(admin=True)
        first_replies = self.replies
        second = self.client = self._connect(admin=True)
        second_replies = self.replies
        first.async_handle(dict(request))
        second.async_handle(dict(request))
        replies = await asyncio.wait_for(
            asyncio.gather(first_replies.get(), second_replies.get()), timeout=5
        )
        responses = [
            reply if isinstance(reply, dict) else json.loads(reply) for reply in replies
        ]
        [success] = [reply["result"] for reply in responses if reply["success"]]
        [failure] = [reply["error"] for reply in responses if not reply["success"]]
        self.assertEqual(failure["code"], "planning_conflict")
        self.assertEqual(failure["translation_key"], "planning_conflict")
        self.assertEqual(success["revision"], current["revision"] + 1)
        self.assertEqual(success["batch"]["brew"]["journal"], [])
        self.assertIn("started_at", success["batch"]["brew"])
        self.assertEqual(
            [profile["name"] for profile in success["batch"]["brew"]["instruments"]],
            ["refractometer_brix_atc_32", "ph818"],
        )
        ph_profile = success["batch"]["brew"]["instruments"][1]
        self.assertEqual(ph_profile["metric"], "ph")
        self.assertEqual(ph_profile["reading"], {"minimum": 0, "maximum": 14})
        self.assertEqual(ph_profile["recommended_c"], {"minimum": 20, "maximum": 25})
        self.assertEqual(ph_profile["maximum_sample_c"], 60)
        started_read = (await self._batch_command("get", batch_id=batch_id))["result"]
        grain_snapshot = started_read.pop("grain_snapshot")
        self.assertEqual(started_read.pop("diagnostics"), [])
        self.assertTrue(grain_snapshot["grain"]["has_grain"])
        self.assertEqual(started_read, success)

    async def test_mash_ph_plan_is_revisioned_and_pinned(self) -> None:
        recipe = {
            **self.original,
            "mash": {
                "name": "Mash",
                "grain_temperature": {"value": 20, "unit": "C"},
                "mash_steps": [
                    {
                        "name": "Rest",
                        "type": "temperature",
                        "step_temperature": {"value": 67, "unit": "C"},
                        "step_time": {"value": 60, "unit": "min"},
                        "start_ph": {"value": 5.1, "unit": "pH"},
                        "end_ph": {"value": 5.8, "unit": "pH"},
                    }
                ],
            },
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        recipe_id = imported["result"]["recipe"]["id"]
        default = {"lower": 5.2, "upper": 5.6}
        custom = {"lower": 5.35, "upper": 5.55}
        form = (await self._batch_command("create_form", recipe_id=recipe_id))["result"]
        self.assertEqual(form["form"]["data"]["mash_ph_lower"], default["lower"])
        self.assertEqual(form["form"]["data"]["mash_ph_upper"], default["upper"])
        self.assertEqual(
            form["author_mash_ph"],
            [
                {"step": "Rest", "at": "start", "value": 5.1},
                {"step": "Rest", "at": "end", "value": 5.8},
            ],
        )

        async def create(**fields: object) -> dict:
            return await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-12-07T10:00:00Z",
                mash_water_volume=20,
                sparge_water_volume=5,
                sparge_water_reserve_volume=0,
                use_prechiller=True,
                **fields,
            )

        invalid = await create(mash_ph_target={"lower": 5.8, "upper": 5.1})
        self.assertEqual(invalid["error"]["code"], "invalid_planning")
        self.assertEqual((await self._batch_command("list"))["result"], [])
        created = (await create(mash_ph_target=custom))["result"]
        sibling = (await create())["result"]
        batch_id = created["batch"]["id"]
        self.assertEqual(sibling["batch"]["clarifications"]["mash_ph_target"], default)
        self.assertEqual(created["batch"]["clarifications"]["mash_ph_target"], custom)
        desired = {"lower": 5.25, "upper": 5.45}

        async def save(target: dict[str, float], revision: int) -> dict:
            return await self._batch_command(
                "set_mash_ph_target",
                batch_id=batch_id,
                expected_revision=revision,
                mash_ph_target=target,
            )

        self.assertEqual(
            (await save({"lower": 5.4, "upper": 5.4}, 1))["error"]["code"],
            "invalid_planning",
        )
        pending = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(pending["revision"], 1)
        self.assertEqual(pending["batch"], created["batch"])
        self.assertEqual(pending["author_mash_ph"], form["author_mash_ph"])
        self.assertTrue((await save(desired, 1))["success"])
        self.assertEqual((await save(default, 1))["error"]["code"], "planning_conflict")
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=2,
            expected_recipe_revision=1,
            instruments=["ph818"],
        )
        self.assertTrue(started["success"], started)
        brewed = started["result"]["batch"]
        self.assertEqual(brewed["clarifications"]["mash_ph_target"], desired)
        self.assertTrue(brewed["clarifications"]["use_prechiller"])
        self.assertEqual(brewed["water_plan"], created["batch"]["water_plan"])
        self.assertEqual(brewed["brew"]["recipe"]["beerjson"]["mash"], recipe["mash"])
        self.assertEqual((await save(default, 3))["error"]["code"], "batch_started")
        state = (await self._command("get", namespace="brews", batch_id=batch_id))[
            "result"
        ]
        self.assertEqual(state["revision"], started["result"]["revision"])
        for action, values in [
            *((action, {}) for action in _START_MASH),
            ("measure_sample", {"ph": 5.9}),
            ("finish_mashing", {}),
        ]:
            reply = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=action,
                expected_revision=state["revision"],
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], reply)
            self.assertEqual(reply["result"]["outcome"], "applied")
            revision = state["revision"]
            state = reply["result"]["state"]
            self.assertEqual(state["revision"], revision + 1)
        self.assertEqual(state["stage"], "lautering")
        self.assertEqual(
            [stage["stage"] for stage in state["journal"]],
            ["preparation", "mash_water_heating", "mashing", "lautering"],
        )
        [sample] = [
            row["entry"]
            for row in state["journal"][2]["entries"]
            if row["entry"]["type"] == "sample"
        ]
        self.assertEqual(sample["ph"]["value"], {"value": 5.9, "unit": "pH"})
        self.assertEqual(state["mash_ph_target"], desired)

    async def test_legacy_mash_ph_plan_and_started_snapshot(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        created = (
            await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-12-07T10:00:00Z",
                mash_water_volume=20,
                sparge_water_volume=5,
                sparge_water_reserve_volume=0,
            )
        )["result"]
        batch_id = created["batch"]["id"]
        storage = self.hass.data[STORAGE]

        def without_goal(store: DocumentStore) -> StoredDocument[dict]:
            with store.transaction():
                current = store.read("batch", batch_id)
                assert current is not None
                del current.payload["clarifications"]["mash_ph_target"]
                return store.update(
                    "batch",
                    batch_id,
                    current.payload,
                    summary=batch_summary(current.payload),
                    expected_revision=current.revision,
                )

        planned = await storage.async_run(without_goal)
        read = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(read["revision"], planned.revision)
        self.assertEqual(read["batch"], planned.payload)
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)),
            planned,
        )
        form = read["edit_form"]["data"]
        result = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=planned.revision,
            expected_recipe_revision=1,
        )
        self.assertTrue(result["success"], result)
        self.assertEqual(
            result["result"]["batch"]["clarifications"]["mash_ph_target"],
            {
                "lower": form["mash_ph_lower"],
                "upper": form["mash_ph_upper"],
            },
        )

        async def mash_without_sample(
            state: dict, goal: dict | None, actions: tuple[str, ...]
        ) -> dict:
            for action in (*actions, "finish_mashing"):
                changed = await self._command(
                    "execute",
                    namespace="brews",
                    batch_id=batch_id,
                    action=action,
                    expected_revision=state["revision"],
                    confirm_skips=True,
                    values={},
                )
                self.assertTrue(changed["success"], changed)
                self.assertEqual(changed["result"]["outcome"], "applied")
                revision = state["revision"]
                state = changed["result"]["state"]
                self.assertEqual(state["revision"], revision + 1)
                self.assertEqual(state.get("mash_ph_target"), goal)
            self.assertEqual(state["stage"], "lautering")
            return state

        modern = (await self._command("get", namespace="brews", batch_id=batch_id))[
            "result"
        ]
        self.assertEqual(modern["revision"], result["result"]["revision"])
        modern = await mash_without_sample(
            modern,
            result["result"]["batch"]["clarifications"]["mash_ph_target"],
            _START_MASH,
        )
        self.assertEqual(
            [stage["stage"] for stage in modern["journal"]],
            ["preparation", "mash_water_heating", "mashing", "lautering"],
        )
        legacy_process = json.loads(
            (
                Path(__file__).parent
                / "fixtures"
                / "process-with-separate-measurements.json"
            ).read_text()
        )

        def store_historical(store: DocumentStore) -> StoredDocument[dict]:
            with store.transaction():
                current = store.read("batch", batch_id)
                assert current is not None
                legacy = result["result"]["batch"]
                del legacy["clarifications"]["mash_ph_target"]
                legacy["brew"]["process"] = legacy_process
                return store.update(
                    "batch",
                    batch_id,
                    legacy,
                    summary=batch_summary(legacy),
                    expected_revision=current.revision,
                )

        historical = await storage.async_run(store_historical)
        state = (await self._command("get", namespace="brews", batch_id=batch_id))[
            "result"
        ]
        self.assertNotIn("mash_ph_target", state)
        self.assertEqual(state["revision"], historical.revision)
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)),
            historical,
        )
        self.assertNotIn(
            "start_mash_water_heating",
            {command["name"] for command in state["commands"]},
        )
        state = await mash_without_sample(state, None, ("start_mashing",))
        self.assertNotIn("mash_ph_target", state)
        persisted = await storage.async_run(lambda store: store.read("batch", batch_id))
        assert persisted is not None
        self.assertEqual(persisted.revision, historical.revision + 2)
        original = historical.payload
        after = persisted.payload
        self.assertEqual(after["brew"]["process"], legacy_process)
        self.assertEqual(
            [(entry["stage"], entry["to"]) for entry in after["brew"]["journal"]],
            [("preparation", "mashing"), ("mashing", "lautering")],
        )
        self.assertEqual({**after, "brew": {**after["brew"], "journal": []}}, original)
        self.assertEqual(
            [entry["type"] for entry in after["brew"]["journal"]],
            ["transition", "transition"],
        )

    async def test_partial_technology_commands_preserve_other_choices(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2090-02-01T10:00:00Z")

        async def patch(group: str, changes: dict, revision: int, **basis: int) -> dict:
            return await self._batch_command(
                f"patch_{group}",
                batch_id=batch_id,
                expected_revision=revision,
                changes=changes,
                **basis,
            )

        async def read() -> dict:
            return (await self._batch_command("get", batch_id=batch_id))["result"]

        self.client = self._connect(admin=False)

        self.assertTrue(
            (
                await patch(
                    "cooling", {"chiller_type": "plate", "use_prechiller": True}, 1
                )
            )["success"]
        )
        self.assertTrue(
            (await patch("cooling", {"use_prechiller": False}, 2))["success"]
        )
        current = await read()
        self.assertEqual(current["batch"]["clarifications"]["chiller_type"], "plate")
        self.assertIs(current["batch"]["clarifications"]["use_prechiller"], False)
        for changes in (
            {},
            {"extra": True},
            {"use_prechiller": 1},
            {"chiller_type": "invalid"},
        ):
            with self.subTest(changes=changes):
                self.assertFalse((await patch("cooling", changes, 3))["success"])
        stale = await patch("cooling", {"chiller_type": None}, 2)
        self.assertEqual(stale["error"]["code"], "planning_conflict")
        self.assertEqual(await read(), current)

        self.assertTrue((await patch("cooling", {"chiller_type": None}, 3))["success"])
        current = await read()
        self.assertNotIn("chiller_type", current["batch"]["clarifications"])
        self.assertIs(current["batch"]["clarifications"]["use_prechiller"], False)
        self.assertTrue(
            (await patch("cooling", {"use_prechiller": None}, 4))["success"]
        )

        basis = {"expected_recipe_revision": 1}
        self.assertTrue(
            (
                await patch(
                    "grain",
                    {"grain_conditioning": 0},
                    5,
                    **basis,
                )
            )["success"]
        )
        conditioned = await read()
        self.assertNotIn("milling_indices", conditioned["batch"]["clarifications"])
        self.assertTrue(
            (await patch("grain", {"milling_indices": []}, 6, **basis))["success"]
        )
        current = await read()
        self.assertEqual(current["batch"]["clarifications"]["milling_indices"], [])
        self.assertEqual(
            current["batch"]["clarifications"]["grain_conditioning"]["value"], 0
        )
        self.assertNotIn("use_prechiller", current["batch"]["clarifications"])
        for changes in (
            {"milling_indices": None},
            {"milling_indices": [999]},
            {"grain_conditioning": -1},
        ):
            with self.subTest(changes=changes):
                self.assertFalse((await patch("grain", changes, 7, **basis))["success"])
        for revision, recipe_revision in ((6, 1), (7, 2)):
            with self.subTest(revision=revision, recipe_revision=recipe_revision):
                stale = await patch(
                    "grain",
                    {"grain_conditioning": None},
                    revision,
                    expected_recipe_revision=recipe_revision,
                )
                self.assertEqual(stale["error"]["code"], "planning_conflict")
        self.assertEqual(await read(), current)
        self.assertTrue(
            (await patch("grain", {"grain_conditioning": None}, 7, **basis))["success"]
        )
        cleared = await read()
        self.assertNotIn("grain_conditioning", cleared["batch"]["clarifications"])
        self.assertEqual(cleared["batch"]["clarifications"]["milling_indices"], [])
        self.assertEqual(cleared["batch"]["water_plan"], current["batch"]["water_plan"])

    async def test_batch_cooling_replaces_choices_without_touching_accepted_water(
        self,
    ) -> None:
        recipe_id = await self._import_plannable_recipe()
        targets = await self._command(
            "set_water_targets",
            recipe_id=recipe_id,
            expected_revision=1,
            values={"chloride": 50},
        )
        recipe = {
            "recipe_id": recipe_id,
            "expected_recipe_revision": targets["result"]["revision"],
        }
        volumes = {
            "mash_water_volume": 20,
            "sparge_water_volume": 5,
            "sparge_water_reserve_volume": 0,
        }
        calculation = {"preferred_forms": ["calcium_chloride_dihydrate"]}
        preview = (
            await self._batch_command(
                "preview_draft_water_plan", **recipe, **volumes, calculation=calculation
            )
        )["result"]
        created = (
            await self._batch_command(
                "create",
                **recipe,
                **volumes,
                planned_at="2026-12-07T10:00:00Z",
                mineralization={
                    "calculation": calculation,
                    "confirmation": preview["confirmation"],
                },
                milling_indices=[],
                use_prechiller=True,
            )
        )["result"]
        batch_id = created["batch"]["id"]
        plan = created["batch"]["water_plan"]
        self.assertTrue(plan["salt_additions"])

        async def read() -> dict:
            return (await self._batch_command("get", batch_id=batch_id))["result"]

        loaded = await read()
        self.assertEqual(
            loaded["batch"]["clarifications"],
            {
                "milling_indices": [],
                "use_prechiller": True,
                "mash_ph_target": {"lower": 5.2, "upper": 5.6},
            },
        )
        self.assertTrue(loaded["suggest_ice"])

        async def save(revision: int, **fields: object) -> dict:
            return await self._batch_command(
                "set_cooling", batch_id=batch_id, expected_revision=revision, **fields
            )

        invalid = await save(1, chiller_type="invalid")
        self.assertFalse(invalid["success"])
        self.assertEqual(await read(), loaded)

        self.assertTrue(
            (await save(1, chiller_type="none", use_prechiller=True))["success"]
        )
        no_chiller = await read()
        self.assertEqual(
            no_chiller["batch"]["clarifications"],
            {
                "chiller_type": "none",
                "milling_indices": [],
                "mash_ph_target": {"lower": 5.2, "upper": 5.6},
            },
        )
        self.assertFalse(no_chiller["suggest_ice"])
        stale = await save(1, chiller_type="plate", use_prechiller=True)
        self.assertEqual(stale["error"]["code"], "planning_conflict")
        self.assertEqual(await read(), no_chiller)

        self.assertTrue((await save(2, use_prechiller=False))["success"])
        unspecified = await read()
        self.assertEqual(
            unspecified["batch"]["clarifications"],
            {
                "use_prechiller": False,
                "milling_indices": [],
                "mash_ph_target": {"lower": 5.2, "upper": 5.6},
            },
        )
        self.assertFalse(unspecified["suggest_ice"])

        self.assertTrue(
            (await save(3, chiller_type="immersion", use_prechiller=True))["success"]
        )
        before_start = await read()
        self.assertTrue(before_start["suggest_ice"])
        self.assertEqual(before_start["water_plan_status"], "accepted")
        self.assertEqual(before_start["batch"]["water_plan"], plan)
        started = (
            await self._batch_command(
                "start",
                batch_id=batch_id,
                expected_revision=4,
                expected_recipe_revision=recipe["expected_recipe_revision"],
            )
        )["result"]
        self.assertEqual(started["batch"]["water_plan"], plan)
        self.assertEqual(
            started["batch"]["clarifications"], before_start["batch"]["clarifications"]
        )
        self.assertTrue(
            build_brew_context(started["batch"])["cooling"]["uses_immersion_chiller"]
        )
        self.assertFalse(
            (await save(started["revision"], chiller_type="none"))["success"]
        )
        self.assertEqual((await read())["batch"], started["batch"])

    async def test_batch_water_plan_saves_with_creation_and_volume_edits(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        targets = await self._command(
            "set_water_targets",
            recipe_id=recipe_id,
            expected_revision=1,
            values={"sulfate": 50, "chloride": 34},
        )
        recipe_fields = {
            "recipe_id": recipe_id,
            "expected_recipe_revision": targets["result"]["revision"],
        }
        date = {"planned_at": "2026-12-07T10:00:00Z"}
        volumes = {
            "mash_water_volume": 10.1,
            "sparge_water_volume": 0,
            "sparge_water_reserve_volume": 2.1,
        }
        salt = "calcium_chloride_dihydrate"
        removed = await self._batch_command(
            "preview_draft_water_plan",
            **recipe_fields,
            **volumes,
            calculation={"doses_g_l": {salt: 0.05}},
        )
        self.assertEqual(removed["error"]["code"], "invalid_format")
        initial = {"preferred_forms": [salt]}
        preview = (
            await self._batch_command(
                "preview_draft_water_plan",
                **recipe_fields,
                **volumes,
                calculation=initial,
            )
        )["result"]
        for vessel in ("mash", "sparge"):
            self.assertEqual(preview[vessel]["concentrations_mg_l"]["sulfate"], 0)
            self.assertEqual(preview[vessel]["deviations_mg_l"]["sulfate"], -50)
        accepted = {"calculation": initial, "confirmation": preview["confirmation"]}
        stale = await self._batch_command(
            "create",
            **recipe_fields,
            **date,
            **(volumes | {"sparge_water_reserve_volume": 3}),
            mineralization=accepted,
        )
        self.assertEqual(stale["error"]["code"], "water_plan_outdated")
        self.assertEqual((await self._batch_command("list"))["result"], [])
        created = (
            await self._batch_command(
                "create", **recipe_fields, **date, **volumes, mineralization=accepted
            )
        )["result"]
        plan = created["batch"]["water_plan"]
        self.assertEqual(
            plan["salt_additions"][salt]["mash"]["value"],
            preview["mash"]["masses_g"][salt],
        )
        self.assertEqual(
            plan["calculated_profiles_mg_l"]["sparge"],
            preview["sparge"]["concentrations_mg_l"],
        )

        batch_id = created["batch"]["id"]
        fields = {"batch_id": batch_id, "expected_revision": created["revision"]}
        volumes["sparge_water_reserve_volume"] = 0
        inverse = {"preferred_forms": []}
        replacement = (
            await self._batch_command(
                "preview_draft_water_plan",
                **recipe_fields,
                **fields,
                **volumes,
                calculation=inverse,
            )
        )["result"]
        self.assertIsNone(replacement["sparge"])
        self.assertEqual(
            replacement["mash"]["deviations_mg_l"], {"sulfate": -50, "chloride": -34}
        )
        edit = (
            fields
            | volumes
            | {"expected_recipe_revision": recipe_fields["expected_recipe_revision"]}
        )
        refused = await self._batch_command(
            "set_water_volumes", **edit, mineralization=accepted
        )
        self.assertEqual(refused["error"]["code"], "water_plan_outdated")
        unchanged = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(unchanged["revision"], created["revision"])
        self.assertEqual(unchanged["batch"]["water_plan"], plan)
        saved = (
            await self._batch_command(
                "set_water_volumes",
                **edit,
                mineralization={
                    "calculation": inverse,
                    "confirmation": replacement["confirmation"],
                },
            )
        )["result"]
        self.assertEqual(saved["revision"], created["revision"] + 1)
        final_plan = saved["batch"]["water_plan"]
        self.assertEqual(final_plan["salt_additions"], {})
        self.assertEqual(
            final_plan["calculated_profiles_mg_l"],
            {"mash": replacement["mash"]["concentrations_mg_l"]},
        )
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=saved["revision"],
            expected_recipe_revision=recipe_fields["expected_recipe_revision"],
        )
        self.assertEqual(started["result"]["batch"]["water_plan"], final_plan)

    async def test_legacy_water_plan_without_targets_preserves_salts_until_cleared(
        self,
    ) -> None:
        recipe_id = await self._import_plannable_recipe()
        volumes = {
            "mash_water_volume": 23,
            "sparge_water_volume": 0,
            "sparge_water_reserve_volume": 2,
        }
        salt = "calcium_chloride_dihydrate"
        storage = self.hass.data[STORAGE]

        async def seed_legacy_plan() -> dict:
            created = (
                await self._batch_command(
                    "create",
                    recipe_id=recipe_id,
                    planned_at="2026-12-07T10:00:00Z",
                    **volumes,
                )
            )["result"]
            batch_id = created["batch"]["id"]

            def seed(store: DocumentStore) -> None:
                planning = BatchPlanning(store, DocumentLoader())
                calculation = DirectWaterCalculation({salt: 0.05})
                preview = planning.preview_water_plan(
                    batch_id, calculation, expected_revision=created["revision"]
                )
                planning.accept_water_plan(
                    batch_id,
                    calculation,
                    confirmation=preview.confirmation,
                    expected_revision=created["revision"],
                )

            await storage.async_run(seed)
            return (await self._batch_command("get", batch_id=batch_id))["result"]

        kept = await seed_legacy_plan()
        batch_id = kept["batch"]["id"]
        self.assertEqual(kept["water_plan_status"], "accepted")
        plan = kept["batch"]["water_plan"]
        self.assertEqual(plan["salt_additions"][salt]["mash"]["value"], 1.15)
        saved = (
            await self._batch_command(
                "set_water_volumes",
                batch_id=batch_id,
                expected_revision=kept["revision"],
                expected_recipe_revision=1,
                **volumes,
            )
        )["result"]
        self.assertEqual(saved["batch"]["water_plan"], plan)

        async def export_notes(export_id: str) -> str:
            result = (
                await self._command("export", namespace="batches", batch_id=export_id)
            )["result"]
            return json.loads(result["document"])["beerjson"]["recipes"][0]["notes"]

        self.assertIn(f"{salt}, 1.15 g", await export_notes(batch_id))
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=saved["revision"],
            expected_recipe_revision=1,
        )
        self.assertEqual(started["result"]["batch"]["water_plan"], plan)
        state = (await self._command("get", namespace="brews", batch_id=batch_id))[
            "result"
        ]
        self.assertIn(
            {"salt": salt, "vessel": "mash", "mass": {"value": 1.15, "unit": "g"}},
            state["stage_program"]["salts"],
        )

        legacy = await seed_legacy_plan()
        other_id = legacy["batch"]["id"]
        cleared = (
            await self._batch_command(
                "set_water_volumes",
                batch_id=other_id,
                expected_revision=legacy["revision"],
                expected_recipe_revision=1,
                mineralization=None,
                **volumes,
            )
        )["result"]
        self.assertEqual(cleared["revision"], legacy["revision"] + 1)
        for field in (
            "salt_additions",
            "salt_additions_basis",
            "calculated_profiles_mg_l",
        ):
            self.assertNotIn(field, cleared["batch"]["water_plan"])
        self.assertNotIn(salt, await export_notes(other_id))
        self.assertIn(f"{salt}, 1.15 g", await export_notes(batch_id))

    async def _start_brew_for_ws(
        self,
        *,
        sparge: float = 0,
        mash: float = 10.1,
        recipe_id: str | None = None,
        instruments: tuple[str, ...] = ("hydrometer_sg_20c",),
    ) -> dict[str, Any]:
        if recipe_id is None:
            recipe_id = await self._import_plannable_recipe()
        created = (
            await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-12-07T10:00:00Z",
                mash_water_volume=mash,
                sparge_water_volume=sparge,
                sparge_water_reserve_volume=2,
            )
        )["result"]
        return (
            await self._batch_command(
                "start",
                batch_id=created["batch"]["id"],
                expected_revision=created["revision"],
                expected_recipe_revision=1,
                instruments=list(instruments),
            )
        )["result"]

    async def test_beerjson_export_and_recipe_creation_use_committed_brew(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        original = (
            await self._command(
                "set_water_targets",
                recipe_id=recipe_id,
                expected_revision=1,
                values={"chloride": 50},
            )
        )["result"]
        planned = (
            await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-12-07T10:00:00Z",
                mash_water_volume=10.1,
                sparge_water_volume=0,
                sparge_water_reserve_volume=2,
            )
        )["result"]
        batch_id = planned["batch"]["id"]

        async def batch_command(command: str, **fields: object) -> dict:
            return await self._batch_command(command, batch_id=batch_id, **fields)

        async def export(namespace: str, **fields: object) -> dict:
            result = (await self._command("export", namespace=namespace, **fields))[
                "result"
            ]
            document = result["document"]
            preview = await self._command("preview", document=document)
            self.assertEqual(
                preview["result"], [{"position": 0, "name": result["name"]}]
            )
            envelope = json.loads(document)["beerjson"]
            tokens = json.loads(document, parse_float=lambda token: ("float", token))
            self.assertEqual(tokens["beerjson"]["version"], ("float", "3.0"))
            [recipe] = envelope["recipes"]
            return recipe

        self.client = self._connect(admin=False)
        catalog_export = await export("recipes", recipe_id=recipe_id)
        self.assertIn("chloride", catalog_export["notes"].lower())
        planned_export = await export("batches", batch_id=batch_id)
        self.assertIn("HA Brewery — batch plan", planned_export["notes"])
        missing = await self._command("export", recipe_id="missing")
        self.assertEqual(missing["error"]["code"], "recipe_not_found")
        self.assertNotIn("result", missing)

        refused = await batch_command("create_recipe", name="Refined")
        self.assertEqual(refused["error"]["code"], "brew_not_completed")
        calculation = {"preferred_forms": ["calcium_chloride_dihydrate"]}
        volumes = {
            "mash_water_volume": 10.1,
            "sparge_water_volume": 0,
            "sparge_water_reserve_volume": 2,
        }
        preview = (
            await batch_command(
                "preview_draft_water_plan",
                recipe_id=recipe_id,
                expected_recipe_revision=2,
                expected_revision=1,
                calculation=calculation,
                **volumes,
            )
        )["result"]
        accepted = (
            await batch_command(
                "set_water_volumes",
                expected_revision=1,
                expected_recipe_revision=2,
                mineralization={
                    "calculation": calculation,
                    "confirmation": preview["confirmation"],
                },
                **volumes,
            )
        )["result"]
        accepted_export = await export("batches", batch_id=batch_id)
        [water] = accepted_export["ingredients"]["water_additions"]
        self.assertIn("chloride", water)
        started = (
            await batch_command(
                "start",
                expected_revision=accepted["revision"],
                expected_recipe_revision=2,
                instruments=["hydrometer_sg_20c"],
            )
        )["result"]
        revision = started["revision"]

        async def execute(action: str, **values: object) -> None:
            nonlocal revision
            reply = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], reply)
            revision = reply["result"]["state"]["revision"]

        for action in ("mineralize_water", *_START_MASH, "finish_mashing"):
            await execute(action)
        await execute(
            "measure_pre_boil_sample", hydrometer=1.052, hydrometer_temperature=20
        )
        await execute("measure_start_volume", value=25, temperature=20)
        await execute("finish_lautering")
        await execute("start_boil")
        await execute("measure_end_volume", value=22, temperature=20)
        await execute("measure_end_sample", hydrometer=1.054, hydrometer_temperature=20)
        for action in ("finish_boil", "prepare_fermenter", "finish_cooling"):
            await execute(action)
        await execute(
            "record_transfer", name="Main", volume=3, temperature=20, yeast_index="0"
        )

        def store_decimal_yeast_index(store: DocumentStore) -> int:
            current = store.read("batch", batch_id)
            assert current is not None
            for entry in current.payload["brew"]["journal"]:
                if entry["type"] == "transfer":
                    entry["yeast_index"] = 0.0
            with store.transaction():
                return store.replace(
                    "batch",
                    batch_id,
                    current.payload,
                    expected_revision=current.revision,
                    summary=batch_summary(current.payload),
                )

        revision = await self.hass.data[STORAGE].async_run(store_decimal_yeast_index)
        await execute("measure_og_sample", hydrometer=1.057, hydrometer_temperature=20)
        await execute(
            "record_transfer", name="Main", volume=4, temperature=20, yeast_index="0"
        )
        active = await export("batches", batch_id=batch_id)
        self.assertIn("HA Brewery — batch plan", active["notes"])
        self.assertEqual(active["batch_size"], planned_export["batch_size"])
        refused = await batch_command("create_recipe", name="Refined")
        self.assertEqual(refused["error"]["code"], "brew_not_completed")

        await execute("finish_brew")
        snapshot = (await batch_command("get"))["result"]
        self.assertTrue(snapshot["completed_brew"])
        entries = snapshot["batch"]["brew"]["journal"]
        [first_transfer, _] = [
            entry for entry in entries if entry["type"] == "transfer"
        ]
        self.assertIs(type(first_transfer["yeast_index"]), int)
        self.assertEqual(first_transfer["yeast_index"], 0)

        report = (await self._command("report", namespace="brews", batch_id=batch_id))[
            "result"
        ]
        self.assertEqual(report["volumes"]["evaporation_balance_l"], 3)
        kettle = report["extract"]["boil_end"]
        fermenters = report["extract"]["fermenters_estimate"]
        self.assertEqual(kettle["density"]["sg"], 1.054)
        self.assertEqual(fermenters["density"]["sg"], 1.057)
        self.assertGreater(kettle["mass_kg"], fermenters["mass_kg"])
        completed = await export("batches", batch_id=batch_id)
        self.assertIn("HA Brewery — completed brew", completed["notes"])
        self.assertIn("Evaporation balance: 3 L.", completed["notes"])
        self.assertIn(
            "Recorded pre-boil gravity before heating: 1.052 SG.", completed["notes"]
        )
        self.assertEqual(completed["boil"]["pre_boil_size"], {"value": 25, "unit": "l"})
        self.assertEqual(completed["batch_size"], {"value": 7, "unit": "l"})
        self.assertEqual(
            completed["original_gravity"],
            {"value": fermenters["density"]["sg"], "unit": "sg"},
        )
        invalid = await batch_command("create_recipe", name="   ")
        self.assertEqual(invalid["error"]["code"], "invalid_recipe_name")
        self.assertEqual(
            (await self._command("list"))["result"], [self._recipe_entry(original)]
        )

        with self._failed_commit():
            failed = await batch_command("create_recipe", name="Should roll back")
        self.assertFalse(failed["success"])
        self.assertEqual(
            (await self._command("list"))["result"], [self._recipe_entry(original)]
        )

        result = (await batch_command("create_recipe", name="  Уточнённый  "))["result"]
        new_recipe = result["recipe"]
        self.assertNotEqual(new_recipe["id"], recipe_id)
        self.assertEqual(result["revision"], 1)
        self.assertEqual(new_recipe["beerjson"], {**completed, "name": "Уточнённый"})
        [water] = completed["ingredients"]["water_additions"]
        self.assertEqual(
            new_recipe["target_ions"]["values"]["chloride"], water["chloride"]["value"]
        )
        self.assertEqual((await batch_command("get"))["result"], snapshot)
        read = (await self._command("get", recipe_id=new_recipe["id"]))["result"]
        self.assertEqual(read["recipe"], new_recipe)
        self.assertEqual(read["revision"], 1)
        origin = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(origin["recipe"], original["recipe"])
        self.assertEqual(origin["revision"], original["revision"])

    async def test_export_preserves_corrupt_document_diagnostics(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2090-01-01T10:00:00Z")
        storage = self.hass.data[STORAGE]

        def damage(store: DocumentStore, kind: str, document_id: str) -> None:
            current = store.read(kind, document_id)
            assert current is not None
            field = "beerjson" if kind == "recipe" else "brew"
            with store.transaction():
                store.replace(
                    kind,
                    document_id,
                    {**current.payload, field: None},
                    summary={},
                    expected_revision=current.revision,
                )

        await storage.async_run(lambda store: damage(store, "recipe", recipe_id))
        for namespace, fields in (
            ("recipes", {"recipe_id": recipe_id}),
            ("batches", {"batch_id": batch_id}),
        ):
            with self.subTest(namespace=namespace):
                reply = await self._command("export", namespace=namespace, **fields)
                self.assertEqual(reply["error"]["code"], "export_failed")

        await storage.async_run(lambda store: damage(store, "batch", batch_id))
        for command, fields in (("export", {}), ("create_recipe", {"name": "Copy"})):
            with self.subTest(command=command):
                reply = await self._batch_command(command, batch_id=batch_id, **fields)
                self.assertEqual(reply["error"]["code"], "invalid_document")
                self.assertEqual(
                    reply["error"]["translation_placeholders"]["path"], "$.brew"
                )

    async def test_brew_notes_distinguish_new_unit_scale_and_legacy_snapshot(
        self,
    ) -> None:
        source = json.loads(await asyncio.to_thread(_RECIPE_NOTES.read_text))
        recipe_id = (
            await self._command(
                "import",
                document=self._document(source),
                position=0,
            )
        )["result"]["recipe"]["id"]

        async def start(recipe_id: str, **scale: float) -> dict:
            created = await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-12-10T12:15:00Z",
                mash_water_volume=20,
                sparge_water_volume=10,
                sparge_water_reserve_volume=2,
                expected_recipe_revision=1,
                **scale,
            )
            self.assertTrue(created["success"], created)
            batch = created["result"]["batch"]
            self.assertEqual(batch.get("recipe_scale"), scale.get("recipe_scale"))
            started = await self._batch_command(
                "start",
                batch_id=batch["id"],
                expected_revision=created["result"]["revision"],
                expected_recipe_revision=1,
            )
            self.assertTrue(started["success"], started)
            return started["result"]["batch"]

        async def read(batch_id: str) -> dict:
            return (await self._command("get", namespace="brews", batch_id=batch_id))[
                "result"
            ]

        ordinary = await start(recipe_id)
        explicit = await start(recipe_id, recipe_scale=1)
        for batch in (ordinary, explicit):
            self.assertEqual(batch["recipe_scale"], 1)
            self.assertEqual(
                (await read(batch["id"]))["recipe_notes"]["scale"], "original"
            )

        def legacy_snapshot(store: DocumentStore) -> None:
            with store.transaction():
                current = store.read("batch", ordinary["id"])
                assert current is not None
                del current.payload["recipe_scale"]
                store.update(
                    "batch",
                    ordinary["id"],
                    current.payload,
                    summary=batch_summary(current.payload),
                    expected_revision=current.revision,
                )

        storage = self.hass.data[STORAGE]
        await storage.async_run(legacy_snapshot)
        self.assertEqual(
            (await read(ordinary["id"]))["recipe_notes"]["scale"], "unknown"
        )
        legacy = (await self._batch_command("get", batch_id=ordinary["id"]))["result"][
            "batch"
        ]
        self.assertNotIn("recipe_scale", legacy)

        empty = {
            **source,
            "name": "No note text",
            "notes": "    ",
            "mash": {
                **source["mash"],
                "notes": "  ",
                "mash_steps": [
                    {**step, "description": " "}
                    for step in source["mash"]["mash_steps"]
                ],
            },
            "boil": {"boil_time": source["boil"]["boil_time"]},
        }
        del empty["fermentation"], empty["packaging"]
        empty_id = (
            await self._command(
                "import",
                document=self._document(empty),
                position=0,
            )
        )["result"]["recipe"]["id"]
        self.assertNotIn("recipe_notes", await read((await start(empty_id))["id"]))

    async def test_saved_plan_diagnostics_report_real_start_limits(self) -> None:
        source = json.loads(await asyncio.to_thread(_RECIPE_NOTES.read_text))
        grain = source["ingredients"]["fermentable_additions"][0]
        grain["amount"] = {"unit": "kg", "value": 5}
        source["ingredients"]["fermentable_additions"].append(
            {
                **grain,
                "name": "Volume grain",
                "amount": {"unit": "l", "value": 1},
            }
        )
        imported = (
            await self._command(
                "import",
                document=self._document(source),
                position=0,
            )
        )["result"]
        recipe_id = imported["recipe"]["id"]
        created = (
            await self._batch_command(
                "create",
                recipe_id=recipe_id,
                expected_recipe_revision=1,
                recipe_scale=1,
                planned_at="2026-12-10T12:15:00Z",
                mash_water_volume=20,
                sparge_water_volume=10,
                sparge_water_reserve_volume=2,
            )
        )["result"]
        batch_id = created["batch"]["id"]

        async def read() -> dict:
            return (await self._batch_command("get", batch_id=batch_id))["result"]

        async def replace_recipe(revision: int) -> None:
            result = await self._command(
                "reimport",
                recipe_id=recipe_id,
                expected_revision=revision,
                document=self._document(source),
                position=0,
            )
            self.assertTrue(result["success"], result)

        source["mash"]["mash_steps"].pop()
        await replace_recipe(1)
        plan = await read()
        groups = {item["code"]: item for item in plan["diagnostics"]}
        self.assertEqual(groups["water_volumes"]["missing_volumes"], [])
        self.assertTrue(groups["water_volumes"]["scaling_unavailable"])
        grain_issue = groups["grain_volume"]
        self.assertEqual(grain_issue["positions"][0]["name"], "Volume grain")
        self.assertTrue(grain_issue["extract_points"])
        self.assertNotIn("grain_shares_unavailable", grain_issue)
        self.assertFalse(any("actions" in group for group in groups.values()))

        source["mash"]["mash_steps"][0]["type"] = "decoction"
        await replace_recipe(2)
        plan = await read()
        [block] = [item for item in plan["diagnostics"] if item.get("actions")]
        self.assertEqual(
            (block["code"], block["actions"]), ("unsupported_mash", ["start"])
        )
        start = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=plan["revision"],
            expected_recipe_revision=plan["recipe_revision"],
        )
        self.assertFalse(start["success"])

        source["mash"]["mash_steps"][0]["type"] = "infusion"
        grain["amount"]["value"] = -1
        await replace_recipe(3)
        plan = await read()
        [block] = [item for item in plan["diagnostics"] if item.get("actions")]
        self.assertEqual(
            (block["code"], block["actions"]), ("invalid_grain", ["start"])
        )
        self.assertEqual(plan["revision"], created["revision"])

    async def test_batch_diagnostics_and_manual_additions_use_the_saved_recipe(
        self,
    ) -> None:
        source = json.loads(await asyncio.to_thread(_RECIPE_NOTES.read_text))
        source["style"] = {
            "name": "American Light Lager",
            "category": "Standard American Beer",
            "category_number": 1,
            "style_letter": "A",
            "style_guide": "BJCP 2021",
            "type": "beer",
        }
        source["color_estimate"] = {"unit": "EBC", "value": 10}
        cocoa = {
            "name": "Cocoa",
            "type": "flavor",
            "amount": {"unit": "g", "value": 20},
            "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 10}},
        }
        mash_cocoa = {
            **cocoa,
            "name": "Mash cocoa",
            "timing": {"use": "add_to_mash", "time": {"unit": "min", "value": 0}},
        }
        steep_cocoa = {
            **cocoa,
            "name": "Steep cocoa",
            "timing": {
                "use": "add_to_boil",
                "time": {"unit": "min", "value": 0},
                "duration": {"unit": "min", "value": 20},
            },
        }
        source["ingredients"]["miscellaneous_additions"] = [
            cocoa,
            mash_cocoa,
            steep_cocoa,
            {**cocoa, "name": "Unknown phase", "timing": {"continuous": True}},
            {**cocoa, "name": "Packaging", "timing": {"use": "add_to_package"}},
        ]
        hop = {
            "name": "Cascade",
            "alpha_acid": {"unit": "%", "value": 6},
            "amount": {"unit": "g", "value": 10},
            "timing": {
                "use": "add_to_boil",
                "specific_gravity": {"unit": "sg", "value": 1.03},
            },
        }
        source["ingredients"]["hop_additions"] = [hop]
        imported = await self._command(
            "import", document=self._document(source), position=0
        )
        self.assertTrue(imported["success"], imported)
        recipe_id = imported["result"]["recipe"]["id"]
        created = await self._batch_command(
            "create",
            recipe_id=recipe_id,
            planned_at="2026-12-10T12:15:00Z",
            mash_water_volume=30,
            sparge_water_volume=15,
            sparge_water_reserve_volume=2,
            expected_recipe_revision=1,
            recipe_scale=1.5,
        )
        self.assertTrue(created["success"], created)
        batch_id = created["result"]["batch"]["id"]
        catalog = (await self._command("get", recipe_id=recipe_id))["result"]
        [manual] = [
            d for d in catalog["diagnostics"] if d["code"] == "manual_operation"
        ]
        names = ["Cocoa", "Mash cocoa", "Steep cocoa", "Unknown phase"]
        self.assertEqual([position["name"] for position in manual["positions"]], names)
        self.assertEqual(
            [position["amount"]["value"] for position in manual["positions"]], [20] * 4
        )
        planned = (await self._batch_command("get", batch_id=batch_id))["result"]
        diagnostics = {d["code"]: d for d in planned["diagnostics"]}
        self.assertEqual(
            [
                x["amount"]["value"]
                for x in diagnostics["manual_operation"]["positions"]
            ],
            [30] * 4,
        )
        self.assertEqual(
            [p["name"] for p in diagnostics["manual_operation"]["positions"]], names
        )
        self.assertIn("manual_timing", diagnostics)
        self.assertIn("bjcp", diagnostics)

        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=planned["revision"],
            expected_recipe_revision=1,
        )
        self.assertTrue(started["success"], started)
        revision = started["result"]["revision"]
        active = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(active["diagnostics"], [diagnostics["bjcp"]])
        self.assertNotIn("style_ranges", active)

        async def brew_state() -> dict:
            return (await self._command("get", namespace="brews", batch_id=batch_id))[
                "result"
            ]

        preparation = await brew_state()
        hints = preparation["manual_additions"]
        self.assertEqual([hint["position"]["name"] for hint in hints], names)
        self.assertEqual(hints[0]["position"]["amount"], {"unit": "g", "value": 30})
        for hint, source_item, phase in zip(
            hints[:3],
            (cocoa, mash_cocoa, steep_cocoa),
            ("boil", "mash", "cooling"),
            strict=True,
        ):
            self.assertEqual(hint["timing"], source_item["timing"])
            self.assertEqual(hint["phase"], phase)
            self.assertTrue(hint["missing_operation"])
        self.assertNotIn("phase", hints[3])
        self.assertFalse(preparation["stage_program"]["incomplete_additions"])
        self.assertIn("recipe_notes", preparation)
        response = await self._command(
            "reimport",
            recipe_id=recipe_id,
            position=0,
            expected_revision=1,
            document=self._document(
                {
                    **source,
                    "ingredients": {
                        **source["ingredients"],
                        "miscellaneous_additions": [],
                    },
                }
            ),
        )
        self.assertTrue(response["success"], response)
        deleted = await self._command(
            "delete", recipe_id=recipe_id, expected_revision=2
        )
        self.assertTrue(deleted["success"], deleted)
        for action in (
            *_START_MASH,
            "finish_mashing",
            "finish_lautering",
            "start_boil",
        ):
            ack = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=action,
                expected_revision=revision,
                confirm_skips=True,
            )
            self.assertTrue(ack["success"], (action, ack))
            state = ack["result"]["state"]
            self.assertEqual(state["manual_additions"], hints)
            revision = state["revision"]

        state = await brew_state()
        self.assertEqual(state["stage"], "boil")
        self.assertEqual(state["manual_additions"], hints)
        self.assertNotIn("Cocoa", [row["name"] for row in state["additions"]])
        [conditioned] = [
            row for row in state["additions"] if row["name"] == hop["name"]
        ]
        self.assertEqual(conditioned["author_condition"], hop["timing"])
        self.assertTrue(conditioned["command"])
        active = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(active["diagnostics"], [diagnostics["bjcp"]])

        cancelled = await self._command(
            "execute",
            namespace="brews",
            batch_id=batch_id,
            action="cancel_brew",
            expected_revision=state["revision"],
        )
        self.assertTrue(cancelled["success"], cancelled)
        self.assertEqual(cancelled["result"]["state"]["stage"], "cancelled")
        historical = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(historical["diagnostics"], [diagnostics["bjcp"]])

    async def test_recipe_notes_survive_scale_start_export_and_catalog_reimport(
        self,
    ) -> None:
        source = json.loads(await asyncio.to_thread(_RECIPE_NOTES.read_text))
        steps = source["mash"]["mash_steps"]
        steps.append(
            {**steps[0], "description": "Second rest, same name and temperature."}
        )
        imported = await self._command(
            "import", document=self._document(source), position=0
        )
        self.assertTrue(imported["success"], imported)
        recipe_id = imported["result"]["recipe"]["id"]
        fields = {
            "recipe_id": recipe_id,
            "planned_at": "2026-12-10T12:15:00Z",
            "mash_water_volume": 60,
            "sparge_water_volume": 15,
            "sparge_water_reserve_volume": 2,
            "expected_recipe_revision": 1,
            "recipe_scale": 1.5,
        }
        created = await self._batch_command("create", **fields)
        self.assertTrue(created["success"], created)
        batch_id = created["result"]["batch"]["id"]
        current = (await self._batch_command("get", batch_id=batch_id))["result"]
        effective = current["effective_recipe"]["beerjson"]
        self.assertEqual(
            effective["ingredients"]["fermentable_additions"][-1]["amount"],
            {"value": 750, "unit": "g"},
        )
        self.assertEqual(effective["notes"], source["notes"])
        self.assertEqual(effective["boil"]["boil_steps"], source["boil"]["boil_steps"])
        self.assertEqual(effective["fermentation"], source["fermentation"])
        self.assertEqual(effective["packaging"], source["packaging"])
        self.assertEqual(effective["mash"]["notes"], source["mash"]["notes"])
        self.assertEqual(
            [step["description"] for step in effective["mash"]["mash_steps"]],
            [step["description"] for step in source["mash"]["mash_steps"]],
        )

        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=current["revision"],
            expected_recipe_revision=1,
            instruments=["ph818"],
        )
        self.assertTrue(started["success"], started)
        revision = started["result"]["revision"]
        writer, writer_replies = self.client, self.replies
        subscriber = self._connect(admin=True)
        subscriber_replies = self.replies
        self.client, self.replies = writer, writer_replies
        for action in _START_MASH:
            state = (
                await self._command(
                    "execute",
                    namespace="brews",
                    batch_id=batch_id,
                    action=action,
                    expected_revision=revision,
                    confirm_skips=True,
                )
            )["result"]["state"]
            revision = state["revision"]
        notes = state["recipe_notes"]
        self.assertEqual(notes["scale"], "scaled")
        self.assertEqual(
            [group["key"] for group in notes["groups"]],
            ["general", "mash", "boil", "fermentation", "packaging"],
        )
        self.assertEqual(started["result"]["batch"]["recipe_scale"], 1.5)
        self.assertEqual(
            {
                group["key"]: [(note["kind"], note["text"]) for note in group["notes"]]
                for group in notes["groups"]
            },
            {
                "general": [("notes", source["notes"])],
                "mash": [
                    ("notes", source["mash"]["notes"]),
                    *(("step", step["description"]) for step in steps),
                ],
                "boil": [
                    ("description", source["boil"]["description"]),
                    ("notes", source["boil"]["notes"]),
                    *(
                        ("step", step["description"])
                        for step in source["boil"]["boil_steps"]
                    ),
                ],
                "fermentation": [
                    ("description", source["fermentation"]["description"]),
                    ("notes", source["fermentation"]["notes"]),
                    (
                        "step",
                        source["fermentation"]["fermentation_steps"][0]["description"],
                    ),
                ],
                "packaging": [
                    ("description", source["packaging"]["description"]),
                    ("notes", source["packaging"]["notes"]),
                ],
            },
        )
        mash_notes = notes["groups"][1]["notes"]
        self.assertEqual(
            [
                (item["source_index"], item.get("sparge", False), item["text"])
                for item in mash_notes
                if item["kind"] == "step"
            ],
            [
                (0, False, steps[0]["description"]),
                (1, True, steps[1]["description"]),
                (2, False, steps[2]["description"]),
            ],
        )
        self.assertEqual(
            [row["source_index"] for row in state["stage_program"]["mash"]["rests"]],
            [0, 2],
        )

        self.client, self.replies = subscriber, subscriber_replies
        subscribed = await self._command(
            "subscribe", namespace="brews", batch_id=batch_id
        )
        self.assertTrue(subscribed["success"], subscribed)
        initial = await asyncio.wait_for(self.replies.get(), 5)
        self.assertEqual(
            (initial if isinstance(initial, dict) else json.loads(initial))["event"][
                "recipe_notes"
            ],
            notes,
        )
        events = self.replies
        self.client = writer
        self.replies = writer_replies
        get = await self._command("get", namespace="brews", batch_id=batch_id)
        self.assertEqual(get["result"]["recipe_notes"], notes)
        request = {
            "namespace": "brews",
            "batch_id": batch_id,
            "action": "measure_sample",
            "expected_revision": revision,
            "values": {"ph": 5.4},
        }
        result = await self._command("execute", **request)
        self.assertTrue(result["success"], result)
        measured = result["result"]["state"]
        self.assertEqual(measured["stage"], "mashing")
        self.assertEqual(measured["recipe_notes"], notes)
        event = await asyncio.wait_for(events.get(), 5)
        self.assertEqual(
            (event if isinstance(event, dict) else json.loads(event))["event"], measured
        )
        stale = await self._command("execute", **request)
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        self.assertEqual(stale["result"]["state"]["recipe_notes"], notes)
        subscriber.async_handle_close()

        exported = (await self._batch_command("export", batch_id=batch_id))["result"]
        [exported_recipe] = json.loads(exported["document"])["beerjson"]["recipes"]
        self.assertTrue(
            exported_recipe["notes"].startswith(source["notes"] + "\n\nHA Brewery")
        )
        self.assertEqual(
            exported_recipe["boil"]["boil_steps"], source["boil"]["boil_steps"]
        )

        # Keep the exported block while changing the catalog's author text.
        revised = exported_recipe | {
            "notes": exported_recipe["notes"].replace(
                "Лактоза 500 г.", "Уточнённый рецепт.", 1
            )
        }
        reimported = await self._command(
            "reimport",
            recipe_id=recipe_id,
            document=self._document(revised),
            position=0,
            expected_revision=1,
        )
        self.assertTrue(reimported["success"], reimported)
        catalog = (await self._command("get", recipe_id=recipe_id))["result"]["recipe"][
            "beerjson"
        ]
        self.assertEqual(catalog["notes"], revised["notes"])

        pinned = await self._command("get", namespace="brews", batch_id=batch_id)
        self.assertEqual(pinned["result"]["recipe_notes"], notes)
        cancelled = await self._command(
            "execute",
            namespace="brews",
            batch_id=batch_id,
            action="cancel_brew",
            expected_revision=measured["revision"],
        )
        self.assertTrue(cancelled["success"], cancelled)
        historical = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(historical["batch"]["brew"]["recipe"]["beerjson"], effective)

    async def test_cancelled_batch_exports_plan_and_rejects_recipe_creation(
        self,
    ) -> None:
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]
        cancelled = await self._command(
            "execute",
            namespace="brews",
            batch_id=batch_id,
            action="cancel_brew",
            expected_revision=started["revision"],
        )
        self.assertTrue(cancelled["success"], cancelled)
        reply = await self._batch_command("export", batch_id=batch_id)
        [recipe] = json.loads(reply["result"]["document"])["beerjson"]["recipes"]
        self.assertIn("HA Brewery — batch plan", recipe["notes"])
        refused = await self._batch_command(
            "create_recipe", batch_id=batch_id, name="Refined"
        )
        self.assertEqual(refused["error"]["code"], "brew_not_completed")
        self.assertEqual(len((await self._command("list"))["result"]), 1)
        state = cancelled["result"]["state"]
        historical = await self._command(
            "historical_actions",
            namespace="brews",
            batch_id=batch_id,
            stage="cancelled",
            occurred_at=state["stage_started_at"],
        )
        [note] = historical["result"]["actions"]
        self.assertEqual(note["name"], "add_note")

    async def test_note_after_cancellation_does_not_extend_brew_duration(self) -> None:
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]

        async def command(name, **values):
            response = await self._command(
                name, namespace="brews", batch_id=batch_id, **values
            )
            self.assertTrue(response["success"], response)
            return response["result"]

        state = (
            await command(
                "execute", action="cancel_brew", expected_revision=started["revision"]
            )
        )["state"]
        before = await command("report")
        ended = datetime.fromisoformat(state["stage_started_at"])
        later = ended + timedelta(hours=3)
        with patch(
            "custom_components.brewery.adapters.brew_commands.datetime", wraps=datetime
        ) as clock:
            clock.now.return_value = later
            fresh = await command("get")
            result = await command(
                "add_historical",
                stage="cancelled",
                action="add_note",
                occurred_at=fresh["observed_at"],
                expected_revision=state["revision"],
                values={"text": "Inspected the fermenter after cancellation"},
            )
            after = await command("report")

        note = result["state"]["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(result["outcome"], "applied")
        self.assertEqual(datetime.fromisoformat(note["occurred_at"]), later)
        self.assertEqual(result["state"]["stage_started_at"], state["stage_started_at"])
        self.assertEqual(after["elapsed_seconds"], before["elapsed_seconds"])
        self.assertEqual(after["stages"], before["stages"])
        self.assertEqual(after["revision"], before["revision"] + 1)

    async def test_sample_form_writes_and_extends_one_atomic_fact(self) -> None:
        recipe = {
            name: value for name, value in self.original.items() if name != "mash"
        }
        recipe["original_gravity"] = {"unit": "sg", "value": 1.05}
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        started = await self._start_brew_for_ws(
            recipe_id=imported["result"]["recipe"]["id"],
            instruments=(
                "hydrometer_sg_20c",
                "stevenson_reeves_s1500",
                "as3_0_25",
                "refractometer_brix_atc_32",
                "ph818",
            ),
        )
        batch_id = started["batch"]["id"]
        revision = started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def execute(
            name: str, values: dict | None = None, *, confirm: bool = True
        ) -> dict:
            return await command(
                "execute",
                action=name,
                expected_revision=revision,
                values=values or {},
                confirm_skips=confirm,
            )

        def sample_entries(state: dict) -> list[dict]:
            return [
                row
                for stage in state["journal"]
                for row in stage["entries"]
                if row["entry"]["type"] == "sample"
            ]

        for action in (*_START_MASH, "finish_mashing"):
            state = (await execute(action))["result"]["state"]
            revision = state["revision"]

        pre_boil_actions = {"measure_pre_boil_sample", "measure_start_volume"}
        self.assertTrue(
            pre_boil_actions <= {item["name"] for item in state["commands"]}
        )
        warning = (await execute("finish_lautering", confirm=False))["result"]
        self.assertTrue(pre_boil_actions <= set(warning["skipped_actions"]))
        [start_volume] = [
            item["form"]
            for item in state["commands"]
            if item["name"] == "measure_start_volume"
        ]
        self.assertEqual(
            [field["name"] for field in start_volume["schema"]],
            ["value", "temperature"],
        )
        self.assertEqual(
            start_volume["schema"][0]["label_key"], "brew.journal.fields.volume"
        )
        self.assertEqual(start_volume["rows"], [["value", "temperature"]])
        for action in ("finish_lautering", "start_boil"):
            state = (await execute(action))["result"]["state"]
            revision = state["revision"]
            self.assertIsNone(state["sparge"])
            self.assertTrue(
                pre_boil_actions.isdisjoint(item["name"] for item in state["commands"])
            )

        [offered] = [
            item["form"]
            for item in state["commands"]
            if item["name"] == "measure_end_sample"
        ]

        hydrometer = next(
            field for field in offered["schema"] if field["name"] == "hydrometer"
        )
        self.assertEqual(
            {
                option["value"]: option["field"]["helper_key"]
                for option in hydrometer["alternatives"]
            },
            {
                "hydrometer_sg_20c": "instruments.hydrometer_sg_20c.description",
                "stevenson_reeves_s1500": "instruments.stevenson_reeves_s1500.description",
                "as3_0_25": "instruments.as3_0_25.description",
            },
        )

        def reading_units(form: dict) -> list[tuple[str, str]]:
            def scale(field: dict) -> tuple[str, str]:
                number = field["selector"]["number"]
                return number["unit_of_measurement"], number["unit_label_key"]

            fields = {field["name"]: field for field in form["schema"]}
            hydrometers = {
                item["value"]: scale(item["field"])
                for item in fields["hydrometer"]["alternatives"]
            }
            return [
                hydrometers["as3_0_25"],
                hydrometers["hydrometer_sg_20c"],
                scale(fields["refractometer"]),
                scale(fields["ph"]),
            ]

        expected_scales = [
            ("brix", "units.sugar_mass_fraction"),
            ("sg", "units.recipe_target.sg"),
            ("brix", "units.recipe_target.brix"),
            ("pH", "units.acidity.pH"),
        ]
        self.assertEqual(reading_units(offered), expected_scales)
        self.assertEqual(offered["data"], {})
        self.assertEqual(offered["rows"], [["hydrometer", "hydrometer_temperature"]])
        self.assertNotIn(
            "ph_instrument", [field["name"] for field in offered["schema"]]
        )

        hydro = {"hydrometer": 1.05, "hydrometer_instrument": "hydrometer_sg_20c"}
        for values, expected_path in (
            ({}, "base"),
            ({"hydrometer_temperature": 20}, "base"),
            (hydro, "hydrometer_temperature"),
        ):
            failure = await execute("measure_end_sample", values)
            self.assertEqual(
                failure["error"]["translation_placeholders"]["path"], expected_path
            )
        state = (await command("get"))["result"]
        self.assertEqual(state["revision"], revision)
        self.assertEqual(sample_entries(state), [])

        state = (await execute("measure_end_sample", {"ph": 5.3}))["result"]["state"]
        revision = state["revision"]
        [ph_only] = sample_entries(state)
        self.assertNotIn("density", ph_only)
        warning = (await execute("finish_boil", confirm=False))["result"]
        self.assertIn("measure_end_sample", warning["skipped_actions"])

        state = (
            await execute("measure_end_sample", {**hydro, "hydrometer_temperature": 20})
        )["result"]["state"]
        revision = state["revision"]
        original = sample_entries(state)[-1]["entry"]
        self.assertEqual(sample_entries(state)[-1]["density"], {"sg": 1.05})
        edit = {"entry_id": original["id"], "expected_revision": revision}
        rejected = await command(
            "correct_entry", **edit, values={"ph": 15, "refractometer": 12.6}
        )
        self.assertEqual(rejected["error"]["code"], "invalid_brew_input")
        state = (await command("get"))["result"]
        self.assertEqual(state["revision"], revision)
        self.assertEqual(sample_entries(state)[-1]["entry"], original)
        rejected = await command(
            "correct_entry",
            **edit,
            values={
                **hydro,
                "hydrometer_instrument": "as2_0_10",
                "hydrometer_temperature": 20,
                "ph": 5.4,
            },
        )
        self.assertEqual(rejected["error"]["code"], "invalid_brew_input")

        state = (
            await command(
                "correct_entry", **edit, values={"ph": 5.4, "refractometer": 12.6}
            )
        )["result"]["state"]
        revision = state["revision"]
        self.assertEqual(revision, edit["expected_revision"] + 1)
        self.assertEqual(len(sample_entries(state)), 2)
        row = sample_entries(state)[-1]
        entry = row["entry"]
        self.assertEqual(
            entry,
            {
                **original,
                "ph": {"instrument": "ph818", "value": {"unit": "pH", "value": 5.4}},
                "refractometer": {
                    "instrument": "refractometer_brix_atc_32",
                    "value": {"unit": "brix", "value": 12.6},
                },
            },
        )
        self.assertEqual(row["density"], {"sg": 1.05})
        before = (await self._batch_command("get", batch_id=batch_id))["result"]
        historical = {
            "stage": "boil",
            "action": "measure_end_sample",
            "occurred_at": state["stage_started_at"],
        }
        rejected = await command(
            "add_historical",
            **historical,
            expected_revision=revision,
            values={
                **hydro,
                "hydrometer_instrument": "as2_0_10",
                "hydrometer_temperature": 20,
                "ph": 5.4,
            },
        )
        self.assertEqual(rejected["error"]["code"], "invalid_brew_input")
        missing_temperature = await command(
            "add_historical", **historical, expected_revision=revision, values=hydro
        )
        self.assertEqual(
            missing_temperature["error"]["translation_placeholders"]["path"],
            "hydrometer_temperature",
        )
        stale = await command(
            "add_historical",
            **historical,
            expected_revision=edit["expected_revision"],
            values={**hydro, "hydrometer_temperature": 20, "ph": 5.1},
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        after = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(after["revision"], before["revision"])
        self.assertEqual(
            after["batch"]["brew"]["journal"], before["batch"]["brew"]["journal"]
        )
        stale = await command(
            "correct_entry", **edit, values={"ph": 5.1, "refractometer": 13.2}
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        after = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(after["revision"], before["revision"])
        self.assertEqual(
            after["batch"]["brew"]["journal"], before["batch"]["brew"]["journal"]
        )
        report = (await command("report"))["result"]
        self.assertEqual([point["ph"] for point in report["ph"]], [5.3, 5.4])
        self.assertEqual(report["wcf"][0]["applied_wcf"], 1.04)
        first_wcf = report["wcf"][0]["average"]
        edit["expected_revision"] = revision
        state = (
            await command(
                "correct_entry",
                **edit,
                values={**hydro, "hydrometer": 1.052, "hydrometer_temperature": 20},
            )
        )["result"]["state"]
        revision = state["revision"]
        corrected_report = (await command("report"))["result"]
        self.assertLess(corrected_report["wcf"][0]["average"], first_wcf)
        self.assertEqual(corrected_report["wcf"][0]["applied_wcf"], 1.04)
        edit["expected_revision"] = revision
        switched = {
            "hydrometer": 1.05,
            "hydrometer_instrument": "stevenson_reeves_s1500",
            "hydrometer_temperature": 20,
        }
        state = (await command("correct_entry", **edit, values=switched))["result"][
            "state"
        ]
        revision = state["revision"]
        self.assertEqual((await command("report"))["result"]["wcf"], [])
        self.assertEqual(
            sample_entries(state)[-1]["entry"]["refractometer"], entry["refractometer"]
        )

        state = (await execute("add_top_up_water", {"volume": 1, "temperature": 20}))[
            "result"
        ]["state"]
        revision = state["revision"]
        empty_kettle = next(
            action["parameters"]["kettle"]
            for action in state["commands"]
            if action["name"] == "add_top_up_water"
        )
        self.assertIsNone(empty_kettle["volume_l"])
        state = (
            await execute(
                "measure_sample",
                {**hydro, "hydrometer_temperature": 21, "refractometer": 18, "ph": 5.2},
            )
        )["result"]["state"]
        revision = state["revision"]
        fallback = sample_entries(state)[-1]
        self.assertGreater(fallback["density"]["sg"], 1.06)
        self.assertEqual(
            set(fallback["entry"]) & {"hydrometer", "refractometer", "ph"},
            {"hydrometer", "refractometer", "ph"},
        )
        state = (await execute("observe_wort", {"value": 20, "temperature": 100}))[
            "result"
        ]["state"]
        revision = state["revision"]

        def recommendation(state: dict) -> dict | None:
            return next(
                action["parameters"].get("recommended_top_up_volume")
                for action in state["commands"]
                if action["name"] == "add_top_up_water"
            )

        async def record(name: str, **values: object) -> dict:
            nonlocal revision
            reply = await execute(name, values)
            self.assertTrue(reply["success"], reply)
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        async def kettle_density() -> dict | None:
            report = (await command("report"))["result"]
            return report["extract"]["boil_end"]["density"]

        suggested = recommendation(state)
        self.assertIsNotNone(suggested)
        self.assertEqual(
            recommendation(await record("measure_sample", ph=5.1)), suggested
        )
        invalid_density = {**hydro, "hydrometer": 1.07, "hydrometer_temperature": 21}
        self.assertIsNone(
            recommendation(await record("measure_sample", **invalid_density))
        )
        restored = recommendation(await record("measure_sample", refractometer=18))
        assert restored is not None
        self.assertGreater(restored["volume"]["value"], 0)

        def kettle(state: dict) -> dict:
            return next(
                action["parameters"]["kettle"]
                for action in state["commands"]
                if action["name"] == "add_top_up_water"
            )

        def top_up(state: dict) -> dict:
            return next(
                action
                for action in state["commands"]
                if action["name"] == "add_top_up_water"
            )

        await record("observe_wort", value=20, temperature=20)
        tiny = top_up(
            await record(
                "measure_sample",
                **{**hydro, "hydrometer": 1.0501, "hydrometer_temperature": 20},
            )
        )
        self.assertAlmostEqual(
            tiny["parameters"]["top_up_below_step"]["volume"]["value"], 0.04
        )
        self.assertNotIn("recommended_top_up_volume", tiny["parameters"])
        self.assertNotIn("volume", tiny["form"]["data"])

        state = await record(
            "measure_sample",
            **{**hydro, "hydrometer": 1.05574, "hydrometer_temperature": 20},
        )
        proposal = top_up(state)
        self.assertEqual(
            proposal["parameters"]["recommended_top_up_volume"]["volume"]["value"], 2.3
        )
        self.assertEqual(proposal["form"]["data"], {"volume": 2.3, "temperature": 20})
        initial = kettle(state)["volume_l"]
        diluted = await record("add_top_up_water", **proposal["form"]["data"])
        self.assertEqual(
            diluted["journal"][-1]["entries"][-1]["entry"]["volume"]["volume"]["value"],
            2.3,
        )
        self.assertIsNone(recommendation(diluted))
        self.assertTrue(kettle(diluted)["density_stale"])
        self.assertTrue(kettle(diluted)["volume_estimated"])
        self.assertAlmostEqual(kettle(diluted)["volume_l"], initial + 2.3)
        diluted_again = await record("add_top_up_water", volume=1, temperature=20)
        self.assertAlmostEqual(kettle(diluted_again)["volume_l"], initial + 3.3)
        addition = diluted_again["journal"][-1]["entries"][-1]["entry"]
        corrected = await command(
            "correct_entry",
            entry_id=addition["id"],
            expected_revision=revision,
            values={
                "volume": 0.5,
                "volume_unit": "l",
                "temperature": 20,
                "temperature_unit": "C",
            },
        )
        self.assertTrue(corrected["success"], corrected)
        diluted_again = corrected["result"]["state"]
        revision = diluted_again["revision"]
        self.assertAlmostEqual(kettle(diluted_again)["volume_l"], initial + 2.8)
        self.assertIsNone((await command("report"))["result"]["volumes"]["boil_end_l"])
        temperature_only = await record("observe_wort", temperature=99)
        self.assertEqual(kettle(temperature_only), kettle(diluted_again))
        fresh_volume = await record("observe_wort", value=22, temperature=100)
        self.assertTrue(kettle(fresh_volume)["density_stale"])
        self.assertFalse(kettle(fresh_volume)["volume_estimated"])
        self.assertIsNone(recommendation(fresh_volume))
        self.assertIsNotNone(
            recommendation(await record("measure_sample", refractometer=18))
        )

        await record("add_top_up_water", volume=1, temperature=20)
        fresh_density = await record("measure_sample", refractometer=18)
        self.assertFalse(kettle(fresh_density)["density_stale"])
        self.assertTrue(kettle(fresh_density)["volume_estimated"])
        self.assertIsNone(recommendation(fresh_density))
        self.assertIsNotNone(
            recommendation(await record("observe_wort", value=23, temperature=100))
        )

        await record("measure_end_volume", value=22, temperature=100)
        await record(
            "measure_end_sample",
            **{**hydro, "hydrometer": 1.06, "hydrometer_temperature": 20},
        )
        self.assertEqual((await kettle_density())["sg"], 1.06)
        await record("measure_end_sample", ph=5.1)
        self.assertEqual((await kettle_density())["sg"], 1.06)
        await record("measure_end_sample", **invalid_density)
        self.assertIsNone(await kettle_density())
        warning = (await execute("finish_boil", confirm=False))["result"]
        self.assertIn("measure_end_sample", warning["skipped_actions"])

        before_retry = (await command("get"))["result"]
        refused = await execute(
            "measure_sample", {"refractometer": 12.6, "refractometer_temperature": 20}
        )
        self.assertEqual(refused["error"]["code"], "invalid_brew_input")
        retry = await command(
            "add_historical",
            **historical,
            expected_revision=revision,
            values={**hydro, "hydrometer_temperature": 20},
        )
        self.assertEqual(retry["result"]["outcome"], "applied")
        retried = retry["result"]["state"]
        self.assertEqual(retried["revision"], revision + 1)
        self.assertEqual(
            len(sample_entries(retried)), len(sample_entries(before_retry)) + 1
        )
        [added] = [
            row["entry"]
            for row in sample_entries(retried)
            if row["entry"]["occurred_at"] == historical["occurred_at"]
        ]
        self.assertEqual(added["hydrometer"]["value"], {"unit": "sg", "value": 1.05})

        revision = retried["revision"]
        mixed = await record(
            "measure_sample",
            hydrometer_instrument="as3_0_25",
            hydrometer=12.345,
            hydrometer_temperature=20,
            refractometer=13.987,
            ph=5.4,
        )
        reopened = (await command("get"))["result"]
        row = sample_entries(reopened)[-1]
        self.assertEqual(row["entry"], sample_entries(mixed)[-1]["entry"])
        self.assertEqual(reading_units(row["form"]), expected_scales)
        self.assertEqual(row["form"]["data"]["hydrometer"], 12.345)
        self.assertEqual(row["form"]["data"]["refractometer"], 13.987)
        self.assertEqual(
            row["entry"]["hydrometer"]["value"], {"value": 12.345, "unit": "brix"}
        )
        self.assertEqual(
            row["entry"]["refractometer"]["value"], {"value": 13.987, "unit": "brix"}
        )
        corrected = await command(
            "correct_entry",
            entry_id=row["entry"]["id"],
            expected_revision=reopened["revision"],
            values={
                **{
                    key: value
                    for key, value in row["form"]["data"].items()
                    if key != "occurred_at"
                },
                "hydrometer": 12.456,
            },
        )
        self.assertTrue(corrected["success"], corrected)
        self.assertEqual(corrected["result"]["outcome"], "applied")
        read_again = (await command("get"))["result"]
        [saved] = [
            item["entry"]
            for item in sample_entries(read_again)
            if item["entry"]["id"] == row["entry"]["id"]
        ]
        self.assertEqual(
            saved,
            {
                **row["entry"],
                "hydrometer": {
                    **row["entry"]["hydrometer"],
                    "value": {"value": 12.456, "unit": "brix"},
                },
            },
        )

    async def test_saved_density_forms_resolve_the_pinned_instrument(self) -> None:
        hydrometer, refractometer = "as2_10_20", "kegland_kl25072"
        started = await self._start_brew_for_ws(instruments=(hydrometer, refractometer))
        batch = started["batch"]
        brew = batch["brew"]
        stage = brew["process"]["initial_stage"]
        initial_stage = next(
            item for item in brew["process"]["stages"] if item["name"] == stage
        )
        initial_stage["commands"].append(
            {
                "name": "measure_density",
                "type": "measurement",
                "parameters": {"metric": "density"},
                "on_stage_exit": "allow",
            }
        )
        originals = [
            {
                "id": instrument,
                "type": "measurement",
                "metric": "density",
                "stage": stage,
                "occurred_at": brew["started_at"],
                "instrument": instrument,
                "value": {"unit": "brix", "value": value},
                "temperature": {"unit": "C", "value": 20},
            }
            for instrument, value in ((hydrometer, 12.345), (refractometer, 13.987))
        ]
        brew["journal"].extend(originals)

        def seed_legacy_batch(store: DocumentStore) -> StoredDocument[dict]:
            with store.transaction():
                return store.update(
                    "batch",
                    batch["id"],
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=started["revision"],
                )

        saved = await self.hass.data[STORAGE].async_run(seed_legacy_batch)
        reply = await self._command("get", namespace="brews", batch_id=batch["id"])
        self.assertTrue(reply["success"], reply)
        state = reply["result"]
        self.assertEqual(state["revision"], saved.revision)
        rows = {
            row["entry"]["id"]: row
            for stage in state["journal"]
            for row in stage["entries"]
        }
        revision = state["revision"]
        for original in originals:
            instrument = original["instrument"]
            with self.subTest(instrument=instrument):
                row = rows[instrument]
                self.assertEqual(row["entry"], original)
                form = row["form"]
                self.assertEqual(form["data"]["instrument"], instrument)
                self.assertEqual(form["data"]["value"], original["value"]["value"])
                value_control = next(
                    field for field in form["schema"] if field["name"] == "value"
                )
                self.assertEqual(value_control["depends_on"], "instrument")
                self.assertEqual(
                    {
                        item["value"]: (
                            item["field"]["selector"]["number"]["unit_of_measurement"],
                            item["field"]["selector"]["number"]["unit_label_key"],
                        )
                        for item in value_control["alternatives"]
                    },
                    {
                        hydrometer: ("brix", "units.sugar_mass_fraction"),
                        refractometer: ("brix", "units.recipe_target.brix"),
                    },
                )
                corrected_value = original["value"]["value"] + 0.125
                correction = await self._command(
                    "correct_entry",
                    namespace="brews",
                    batch_id=batch["id"],
                    entry_id=instrument,
                    expected_revision=revision,
                    values={
                        **{
                            key: value
                            for key, value in form["data"].items()
                            if key != "occurred_at"
                        },
                        "value": corrected_value,
                    },
                )
                self.assertTrue(correction["success"], correction)
                result = correction["result"]
                self.assertEqual(result["outcome"], "applied")
                revision = result["state"]["revision"]
                [updated] = [
                    item["entry"]
                    for period in result["state"]["journal"]
                    for item in period["entries"]
                    if item["entry"]["id"] == instrument
                ]
                self.assertEqual(
                    updated,
                    {
                        **original,
                        "value": {"unit": "brix", "value": corrected_value},
                    },
                )

    async def test_empty_instrument_set_disables_sample_but_keeps_exit_warning(
        self,
    ) -> None:
        started = await self._start_brew_for_ws(instruments=())
        self.assertEqual(started["batch"]["brew"]["instruments"], [])
        batch_id, revision = started["batch"]["id"], started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        for action in (
            *_START_MASH,
            "finish_mashing",
            "finish_lautering",
            "start_boil",
        ):
            state = (
                await command(
                    "execute",
                    action=action,
                    expected_revision=revision,
                    confirm_skips=True,
                )
            )["result"]["state"]
            revision = state["revision"]

        [density] = [
            item for item in state["commands"] if item["name"] == "measure_end_sample"
        ]
        self.assertEqual(
            density["parameters"]["unavailable_reason"], "no_sample_instruments"
        )
        self.assertEqual(density["form"]["schema"], [])
        values = {"hydrometer": 1.05, "hydrometer_temperature": 20}
        for name, fields in (
            ("execute", {}),
            (
                "add_historical",
                {"stage": "boil", "occurred_at": state["stage_started_at"]},
            ),
        ):
            with self.subTest(name=name):
                result = await command(
                    name,
                    action="measure_end_sample",
                    expected_revision=revision,
                    values=values,
                    **fields,
                )
                self.assertEqual(
                    result["error"]["code"],
                    "brew_action_unavailable"
                    if name == "execute"
                    else "invalid_brew_input",
                )
        after = (await command("get"))["result"]
        self.assertEqual(after["revision"], revision)
        self.assertEqual(
            [stage["entries"] for stage in after["journal"]],
            [stage["entries"] for stage in state["journal"]],
        )
        exit_result = (
            await command("execute", action="finish_boil", expected_revision=revision)
        )["result"]
        self.assertEqual(exit_result["outcome"], "confirmation_required")
        self.assertIn("measure_end_sample", exit_result["skipped_actions"])

    async def test_brew_report_reads_current_revision_and_recomputes_after_edit(
        self,
    ) -> None:
        started_brew = await self._start_brew_for_ws()
        batch_id, revision = started_brew["batch"]["id"], started_brew["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        validator = load_validators()["websocket.json"]
        report_schema = validator.evolve(
            schema={**validator.schema, "$ref": "#/$defs/BrewReport"}
        )

        async def report() -> dict[str, Any]:
            result = (await command("report"))["result"]
            report_schema.validate(result)
            return result

        admin = self.client, self.replies
        self.client = self._connect(admin=False)
        initial = await report()
        self.assertIs(initial["start_before_heating"], True)
        without_checkpoint_semantics = dict(initial)
        del without_checkpoint_semantics["start_before_heating"]
        [error] = list(report_schema.iter_errors(without_checkpoint_semantics))
        self.assertEqual(error.validator, "required")
        self.assertIn("start_before_heating", error.message)
        self.assertEqual(initial["revision"], revision)
        self.assertIsNone(initial["volumes"]["mash_water_l"])
        self.assertIsNone(initial["extract"]["boil_start"]["mass_kg"])
        self.client, self.replies = admin

        async def execute(action: str, **values: object) -> dict[str, Any]:
            nonlocal revision
            state = (
                await command(
                    "execute",
                    action=action,
                    expected_revision=revision,
                    values=values,
                    confirm_skips=True,
                )
            )["result"]["state"]
            revision = state["revision"]
            return state

        for action in (*_START_MASH, "finish_mashing"):
            await execute(action)
        await execute(
            "measure_pre_boil_sample", hydrometer=1.05, hydrometer_temperature=20
        )
        self.assertTrue((await report())["start_before_heating"])
        await execute("add_manual_sparge_water", volume=1, temperature=80)
        await execute("measure_start_volume", value=25, temperature=76)
        separated = await report()
        self.assertIsNone(separated["extract"]["boil_start"]["mass_kg"])
        self.assertEqual(separated["extract"]["boil_start"]["density"]["sg"], 1.05)
        self.assertIsNotNone(separated["volumes"]["boil_start_l"])

        latest = await execute(
            "measure_pre_boil_sample", hydrometer=1.052, hydrometer_temperature=20
        )
        sparge, volume_entry, sample = [
            row["entry"] for row in latest["journal"][-1]["entries"][-3:]
        ]
        self.assertGreater((await report())["extract"]["boil_start"]["mass_kg"], 0)

        for occurred_at, paired in (
            (volume_entry["occurred_at"], True),
            (
                (
                    datetime.fromisoformat(volume_entry["occurred_at"])
                    - timedelta(microseconds=1)
                ).isoformat(),
                False,
            ),
            (sample["occurred_at"], True),
        ):
            corrected = (
                await command(
                    "correct_entry",
                    entry_id=sample["id"],
                    expected_revision=revision,
                    occurred_at=occurred_at,
                    values={"hydrometer": 1.052, "hydrometer_temperature": 20},
                )
            )["result"]
            revision = corrected["state"]["revision"]
            # Put the sparge at the volume instant: its earlier position in the journal wins the tie.
            if occurred_at == volume_entry["occurred_at"]:
                corrected = (
                    await command(
                        "correct_entry",
                        entry_id=sparge["id"],
                        expected_revision=revision,
                        occurred_at=occurred_at,
                        values={"volume": 1, "temperature": 80},
                    )
                )["result"]
                revision = corrected["state"]["revision"]
            self.assertEqual(
                (await report())["extract"]["boil_start"]["mass_kg"] is not None, paired
            )
        await execute("finish_lautering")
        await execute("start_boil")
        top_up_values = {"volume": 2, "temperature": 20}
        top_up = (await execute("add_top_up_water", **top_up_values))["journal"][-1][
            "entries"
        ][-1]["entry"]
        boil_state = (await command("get"))["result"]
        live = next(
            row["form"]
            for row in boil_state["commands"]
            if row["name"] == "measure_end_volume"
        )
        self.assertEqual(live["data"]["temperature"], 100)
        self.assertEqual(
            [field["name"] for field in live["schema"] if field["required"]],
            ["value", "temperature"],
        )

        historical = (
            await command(
                "historical_actions", stage="boil", occurred_at=top_up["occurred_at"]
            )
        )["result"]
        retro_form = next(
            row["form"]
            for row in historical["actions"]
            if row["name"] == "measure_end_volume"
        )
        self.assertEqual(retro_form["data"]["temperature"], 100)
        retro = (
            await command(
                "add_historical",
                stage="boil",
                action="measure_end_volume",
                occurred_at=top_up["occurred_at"],
                expected_revision=revision,
                values={"value": 20, "temperature": 95},
            )
        )["result"]["state"]
        revision = retro["revision"]
        self.assertEqual(
            retro["journal"][-1]["entries"][-1]["entry"]["value"],
            {
                "volume": {"value": 20, "unit": "l"},
                "temperature": {"value": 95, "unit": "C"},
            },
        )
        expected_end = recalculate_volume_l(20, 95, 20)
        self.assertAlmostEqual((await report())["volumes"]["boil_end_l"], expected_end)
        volume = (await execute("measure_end_volume", value=20, temperature=95))[
            "journal"
        ][-1]["entries"][-1]["entry"]
        self.assertEqual(volume["value"]["temperature"], {"value": 95, "unit": "C"})
        density = (
            await execute(
                "measure_end_sample",
                hydrometer=1.054,
                hydrometer_temperature=20,
            )
        )["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(density["hydrometer"]["instrument"], "hydrometer_sg_20c")
        before = await report()
        self.assertEqual(before["revision"], revision)
        self.assertAlmostEqual(before["volumes"]["boil_start_l"], 24.41, delta=0.1)
        self.assertEqual(before["extract"]["boil_start"]["density"]["sg"], 1.052)
        self.assertGreater(before["volumes"]["evaporation_balance_l"], 0)
        self.assertAlmostEqual(before["volumes"]["boil_end_l"], expected_end)
        self.assertGreater(before["extract"]["boil_end"]["mass_kg"], 0)

        membership_before = await self.hass.data[STORAGE].async_run(active_brews)
        self.assertIn(batch_id, [entry["batch_id"] for entry in membership_before])
        correction = (
            await command(
                "correct_entry",
                entry_id=top_up["id"],
                expected_revision=revision,
                occurred_at=density["occurred_at"],
                values=top_up_values,
            )
        )["result"]
        self.assertEqual(correction["outcome"], "applied")
        after = await report()
        self.assertEqual(correction["state"]["revision"], revision + 1)
        self.assertEqual(after["revision"], revision + 1)
        journal_state = (await command("get"))["result"]
        self.assertEqual(
            (journal_state["batch_id"], journal_state["revision"]),
            (after["batch_id"], after["revision"]),
        )
        rows = (await self._batch_command("list"))["result"]
        row = next(entry for entry in rows if entry["batch_id"] == batch_id)
        self.assertEqual(row["revision"], journal_state["revision"])
        self.assertEqual(row["stage"], journal_state["stage"])
        self.assertEqual(row["stage"], correction["state"]["stage"])
        self.assertEqual(row["status"], "active")
        self.assertEqual(
            await self.hass.data[STORAGE].async_run(active_brews), membership_before
        )
        self.assertIsNone(after["volumes"]["boil_end_l"])
        self.assertIsNone(after["extract"]["boil_end"]["mass_kg"])
        self.assertIn(
            {
                "conclusion": "extract_mass",
                "point": "boil_end",
                "reason": "unusable_pair",
                "subject": "boil_end_readings",
            },
            after["conclusion_issues"],
        )

        self.assertIsNone(after["volumes"]["evaporation_balance_l"])

    @contextmanager
    def _failed_commit(self) -> Iterator[None]:
        original_transaction = DocumentStore.transaction

        @contextmanager
        def fail_commit(store: DocumentStore) -> Iterator[None]:
            with original_transaction(store):
                yield
                raise OperationalError("simulated commit failure")

        with patch.object(DocumentStore, "transaction", fail_commit):
            yield

    @contextmanager
    def _denied_sqlite_commit(self) -> Iterator[None]:
        connect = sqlite3.connect

        def reject_commit(*args, **kwargs):
            connection = connect(*args, **kwargs)

            def authorize(action, first, *_):
                if action == sqlite3.SQLITE_TRANSACTION and first == "COMMIT":
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK

            connection.set_authorizer(authorize)
            return connection

        with patch.object(sqlite3, "connect", reject_commit):
            yield

    async def test_brew_subscription_conflict_and_commit(self) -> None:
        started = await self._start_brew_for_ws(sparge=5.5)
        batch_id = started["batch"]["id"]
        revision = started["revision"]
        for action in (*_START_MASH, "finish_mashing"):
            changed = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=action,
                expected_revision=revision,
                confirm_skips=True,
            )
            revision = changed["result"]["state"]["revision"]
        phone, phone_replies = self.client, self.replies
        tablet = self._connect(admin=True)
        tablet_replies = self.replies
        tablet.async_handle(
            {"id": 1, "type": "brewery/brews/subscribe", "batch_id": batch_id}
        )

        async def receive(queue: asyncio.Queue[bytes | str | dict]) -> dict[str, Any]:
            message = await asyncio.wait_for(queue.get(), 5)
            return message if isinstance(message, dict) else json.loads(message)

        self.assertTrue((await receive(tablet_replies))["success"])
        initial = (await receive(tablet_replies))["event"]
        self.assertEqual(initial["revision"], revision)
        [portion] = [
            command
            for command in initial["commands"]
            if command["name"] == "add_sparge_water"
        ]
        self.assertEqual(portion["form"]["schema"], [])
        self.assertEqual(portion["parameters"]["volume"]["temperature"]["value"], 80)
        request = {
            "type": "brewery/brews/execute",
            "batch_id": batch_id,
            "action": "add_sparge_water",
            "expected_revision": revision,
        }
        for failure in (
            patch(
                "custom_components.brewery.adapters.brew_commands.project",
                side_effect=ValueError("projection failed"),
            ),
            self._denied_sqlite_commit(),
        ):
            with failure:
                phone.async_handle({"id": phone.last_id + 1, **request})
                self.assertFalse((await receive(phone_replies))["success"])
            self.assertTrue(tablet_replies.empty())

        phone.async_handle({"id": phone.last_id + 1, **request})
        reply = (await receive(phone_replies))["result"]
        self.assertEqual(reply["outcome"], "applied")
        event = (await receive(tablet_replies))["event"]
        self.assertEqual(event, reply["state"])
        validator = load_validators()["websocket.json"]
        validator.evolve(
            schema={**validator.schema, "$ref": "#/$defs/BrewState"}
        ).validate(event)
        self.assertEqual(event["revision"], revision + 1)
        self.assertAlmostEqual(event["sparge"]["added_l"], 1.947, places=3)

        tablet.async_handle({"id": 2, **request})
        stale = (await receive(tablet_replies))["result"]
        self.assertEqual(stale["outcome"], "revision_conflict")
        self.assertEqual(stale["state"]["revision"], event["revision"])
        lautering = stale["state"]["journal"][-1]
        [portion_entry] = [
            row
            for row in lautering["entries"]
            if row["entry"]["type"] == "sparge_water_added"
        ]
        self.assertEqual(portion_entry["entry"]["volume"]["volume"]["value"], 2)
        self.assertTrue(tablet_replies.empty())
        tablet.async_handle_close()

    async def test_catalog_subscription_only_invalidates_changed_committed_lists(
        self,
    ) -> None:
        async_register_command(self.hass, handle_unsubscribe_events)
        admin, admin_replies = self.client, self.replies
        reader = self._connect(admin=False)
        reader_replies = self.replies
        reader.async_handle({"id": 1, "type": "brewery/catalog/subscribe"})

        async def receive():
            reply = await asyncio.wait_for(reader_replies.get(), 5)
            return reply if isinstance(reply, dict) else json.loads(reply)

        self.assertTrue((await receive())["success"])
        self.client, self.replies = admin, admin_replies
        validator = load_validators()["websocket.json"]
        event_schema = validator.evolve(
            schema={**validator.schema, "$ref": "#/$defs/CatalogEvent"}
        )

        async def changed(*catalogs):
            reply = await receive()
            self.assertEqual((reply["type"], reply["id"]), ("event", 1))
            event_schema.validate(reply["event"])
            self.assertEqual(reply["event"], {"catalogs": sorted(catalogs)})

        async def unchanged():
            await self.hass.async_block_till_done()
            self.assertTrue(reader_replies.empty())

        async def list_as_reader(namespace):
            self.client, self.replies = reader, reader_replies
            try:
                reply = await self._command("list", namespace=namespace)
                self.assertTrue(reply["success"], reply)
                return reply["result"]
            finally:
                self.client, self.replies = admin, admin_replies

        recipe_id = await self._import_plannable_recipe()
        await changed("recipes")
        planned_at = "2090-01-01T10:00:00Z"
        batch_id = await self._create_batch_id(recipe_id, planned_at)
        await changed("batches")
        [row] = await list_as_reader("batches")
        self.assertEqual((row["status"], row["planned_at"]), ("planned", planned_at))

        moved = "2090-02-01T15:00:00+05:00"
        reschedule = {
            "batch_id": batch_id,
            "planned_at": moved,
            "expected_revision": 1,
        }
        with self._denied_sqlite_commit():
            self.assertFalse(
                (await self._batch_command("reschedule", **reschedule))["success"]
            )
        await unchanged()
        self.assertEqual(await list_as_reader("batches"), [row])

        self.assertTrue(
            (await self._batch_command("reschedule", **reschedule))["success"]
        )
        await changed("batches")
        self.assertEqual((await list_as_reader("batches"))[0]["planned_at"], moved)
        conflict = await self._batch_command("reschedule", **reschedule)
        self.assertEqual(conflict["error"]["code"], "planning_conflict")
        await unchanged()
        self.assertTrue(
            (
                await self._batch_command(
                    "start",
                    batch_id=batch_id,
                    expected_revision=2,
                    expected_recipe_revision=1,
                )
            )["success"]
        )
        await changed("batches")
        [initial] = await list_as_reader("batches")
        self.assertEqual(
            (initial["status"], initial["stage"]), ("active", "preparation")
        )
        self.assertNotEqual(initial["started_at"], initial["planned_at"])

        revision = initial["revision"]

        async def execute(action, **values):
            nonlocal revision
            reply = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], (action, reply))
            self.assertEqual(reply["result"]["outcome"], "applied")
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        stage = initial["stage"]
        visited = [stage]
        for action in (
            *_START_MASH,
            "finish_mashing",
            "measure_start_volume",
            "finish_lautering",
            "start_boil",
            "finish_boil",
            "prepare_fermenter",
            "finish_cooling",
            "record_transfer",
            "finish_brew",
        ):
            values = (
                {"name": "Main", "yeast_index": "0"}
                if action == "record_transfer"
                else {"value": 20, "temperature": 20}
                if action == "measure_start_volume"
                else {}
            )
            state = await execute(action, **values)
            if action == "record_transfer":
                await changed("batches")
                [row] = await list_as_reader("batches")
                self.assertEqual(row["transfers"][0]["name"], "Main")
            elif state["stage"] == stage:
                await unchanged()
            else:
                stage = state["stage"]
                visited.append(stage)
                await changed("batches")
                [row] = await list_as_reader("batches")
                self.assertEqual(row["stage"], stage)
                self.assertEqual(
                    row["status"], "completed" if stage == "completed" else "active"
                )
                self.assertEqual(row["started_at"], initial["started_at"])
        self.assertEqual(
            visited,
            [
                "preparation",
                "mash_water_heating",
                "mashing",
                "lautering",
                "pre_boil",
                "boil",
                "cooling",
                "transfer",
                "completed",
            ],
        )

        note = await self._command(
            "add_historical",
            namespace="brews",
            batch_id=batch_id,
            stage="completed",
            action="add_note",
            occurred_at=state["observed_at"],
            values={"text": "Inspected the fermenter"},
            expected_revision=revision,
        )
        self.assertEqual(note["result"]["outcome"], "applied")
        await unchanged()

        cancelled = await self._start_brew_for_ws(recipe_id=recipe_id)
        await changed("batches")  # create
        await changed("batches")  # start
        reply = await self._command(
            "execute",
            namespace="brews",
            batch_id=cancelled["batch"]["id"],
            action="cancel_brew",
            expected_revision=cancelled["revision"],
        )
        self.assertEqual(reply["result"]["outcome"], "applied")
        await changed("batches")

        plannable = {
            key: value for key, value in self.original.items() if key != "mash"
        }
        spare = await self._create_batch_id(recipe_id, planned_at)
        await changed("batches")
        reimport = {"recipe_id": recipe_id, "position": 0}
        self.assertTrue(
            (
                await self._command(
                    "reimport",
                    **reimport,
                    expected_revision=1,
                    document=self._document(
                        {**plannable, "notes": "Only recipe notes changed"}
                    ),
                )
            )["success"]
        )
        await unchanged()
        self.assertTrue(
            (
                await self._command(
                    "reimport",
                    **reimport,
                    expected_revision=2,
                    document=self._document({**plannable, "name": "New catalog name"}),
                )
            )["success"]
        )
        await changed("recipes", "batches")

        connect = sqlite3.connect

        def deny_payload(*args, **kwargs):
            connection = connect(*args, **kwargs)

            def authorize(action, table, column, *_):
                if (action, table, column) == (
                    sqlite3.SQLITE_READ,
                    "documents",
                    "payload",
                ):
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK

            connection.set_authorizer(authorize)
            return connection

        with patch.object(sqlite3, "connect", deny_payload):
            [recipe] = await list_as_reader("recipes")
            rows = {row["status"]: row for row in await list_as_reader("batches")}
        self.assertEqual(recipe["name"], "New catalog name")
        self.assertEqual(rows["planned"]["recipe_name"], "New catalog name")
        self.assertEqual(rows["cancelled"]["recipe_name"], plannable["name"])
        self.assertEqual(rows["completed"]["recipe_name"], plannable["name"])

        self.assertTrue(
            (await self._batch_command("delete", batch_id=spare, expected_revision=1))[
                "success"
            ]
        )
        await changed("batches")
        self.assertTrue(
            (await self._command("delete", recipe_id=recipe_id, expected_revision=3))[
                "success"
            ]
        )
        await changed("recipes")
        self.assertEqual(await list_as_reader("recipes"), [])
        self.assertEqual(
            {row["status"] for row in await list_as_reader("batches")},
            {"completed", "cancelled"},
        )

        reader.async_handle(
            {"id": reader.last_id + 1, "type": "unsubscribe_events", "subscription": 1}
        )
        self.assertTrue((await receive())["success"])
        await self._import_plannable_recipe()
        await unchanged()
        reader.async_handle_close()

    async def test_recipe_targets_and_style_identity_update_other_session_after_commit(
        self,
    ):
        admin, admin_replies = self.client, self.replies
        reader = self._connect(admin=False)
        reader_replies = self.replies
        reader.async_handle({"id": 1, "type": "brewery/catalog/subscribe"})
        ack = await asyncio.wait_for(reader_replies.get(), 5)
        self.assertTrue((ack if isinstance(ack, dict) else json.loads(ack))["success"])
        self.client, self.replies = admin, admin_replies

        async def changed():
            event = await asyncio.wait_for(reader_replies.get(), 5)
            if not isinstance(event, dict):
                event = json.loads(event)
            self.assertEqual(event["event"], {"catalogs": ["recipes"]})

        def style(category, letter, name):
            return {
                "name": name,
                "category": "Original category",
                "style_guide": "bjcp 2021",
                "category_number": category,
                "style_letter": letter,
                "type": "beer",
            }

        source = {
            **self.original,
            "style": style(21, "B", " specialty IPA: WHITE IPA "),
            "alcohol_by_volume": {"value": 0, "unit": "%"},
            "ibu_estimate": {
                "method": "Tinseth",
                "value": {"value": 0, "unit": "IBUs"},
            },
            "color_estimate": {"value": 8, "unit": "Lovi"},
        }
        reply = await self._command(
            "import", document=self._document(source), position=0
        )
        self.assertTrue(reply["success"], reply)
        recipe_id = reply["result"]["recipe"]["id"]
        await changed()

        async def listed():
            self.client, self.replies = reader, reader_replies
            try:
                reply = await self._command("list")
                self.assertTrue(reply["success"], reply)
                [row] = reply["result"]
                validator = load_validators()["websocket.json"]
                validator.evolve(
                    schema={**validator.schema, "$ref": "#/$defs/RecipeListEntry"}
                ).validate(row)
                return row
            finally:
                self.client, self.replies = admin, admin_replies

        first = await listed()
        self.assertEqual(first, self._recipe_entry(reply["result"], "weizen"))
        path = self.hass.config.path(".storage", "brewery", "brewery.sqlite3")

        def stored():
            with closing(sqlite3.connect(path)) as connection:
                payload, summary, revision = connection.execute(
                    "SELECT payload, summary, revision FROM documents WHERE document_id = ?",
                    (recipe_id,),
                ).fetchone()
            return json.loads(payload)["beerjson"], json.loads(summary), revision

        payload, summary, revision = stored()
        self.assertEqual(revision, 1)
        self.assertEqual(
            summary,
            {
                "name": source["name"],
                "style": {
                    k: v
                    for k, v in source["style"].items()
                    if k not in {"category", "type"}
                },
                "alcohol_by_volume": source["alcohol_by_volume"],
                "ibu": source["ibu_estimate"]["value"],
                "color_estimate": source["color_estimate"],
            },
        )
        self.assertNotIn("glass", payload)
        update = {
            **source,
            "alcohol_by_volume": {"value": 4.85, "unit": "%"},
            "ibu_estimate": {
                "method": "Tinseth",
                "value": {"value": 22.4, "unit": "IBUs"},
            },
            "color_estimate": {"value": 10.1, "unit": "EBC"},
        }
        args = {
            "recipe_id": recipe_id,
            "position": 0,
            "document": self._document(update),
        }
        with self._denied_sqlite_commit():
            self.assertFalse(
                (await self._command("reimport", **args, expected_revision=1))[
                    "success"
                ]
            )
        self.assertEqual(stored(), (payload, summary, revision))
        self.assertEqual(await listed(), first)
        self.assertTrue(reader_replies.empty())

        changed_targets = await self._command("reimport", **args, expected_revision=1)
        self.assertTrue(changed_targets["success"], changed_targets)
        await changed()
        self.assertEqual(
            await listed(), self._recipe_entry(changed_targets["result"], "weizen")
        )
        conflict = await self._command("reimport", **args, expected_revision=1)
        self.assertFalse(conflict["success"])
        self.assertTrue(reader_replies.empty())

        for number, letter, name, glass in (
            (20, "C", source["style"]["name"], "snifter"),
            (27, "A", "Historical Beer: Roggenbier", "weizen"),
            (27, "A", "Historical Beer: Kellerbier", "stein"),
            (27, "A", "Unresolved historical beer", "pint"),
        ):
            update["style"] = style(number, letter, name)
            revision = stored()[2]
            response = await self._command(
                "reimport",
                recipe_id=recipe_id,
                position=0,
                expected_revision=revision,
                document=self._document(update),
            )
            self.assertTrue(response["success"], response)
            await changed()
            detail = await self._command("get", recipe_id=recipe_id)
            self.assertEqual(detail["result"].get("glass", "pint"), glass)
            self.assertEqual(
                await listed(), self._recipe_entry(response["result"], glass)
            )
        reader.async_handle_close()

    async def test_active_brew_subscription_tracks_committed_membership(self) -> None:
        async_register_command(self.hass, handle_unsubscribe_events)
        phone, phone_replies = self.client, self.replies
        tablet = self._connect(admin=False)
        tablet_replies = self.replies
        self.client, self.replies = phone, phone_replies

        async def receive() -> dict[str, Any]:
            message = await asyncio.wait_for(tablet_replies.get(), 5)
            return message if isinstance(message, dict) else json.loads(message)

        async def membership() -> list[dict[str, Any]]:
            event = (await receive())["event"]
            validator = load_validators()["websocket.json"]
            validator.evolve(
                schema={**validator.schema, "$ref": "#/$defs/ActiveBrewEvent"}
            ).validate(event)
            return event["brews"]

        tablet.async_handle({"id": 1, "type": "brewery/brews/subscribe_active"})
        self.assertTrue((await receive())["success"])
        self.assertEqual(await membership(), [])

        first = await self._start_brew_for_ws()
        first_id = first["batch"]["id"]
        brew = first["batch"]["brew"]
        self.assertEqual(
            await membership(),
            [
                {
                    "batch_id": first_id,
                    "recipe_id": brew["recipe"]["id"],
                    "recipe_name": brew["recipe"]["beerjson"]["name"],
                    "started_at": brew["started_at"],
                }
            ],
        )
        second = await self._start_brew_for_ws(recipe_id=brew["recipe"]["id"])
        second_id = second["batch"]["id"]
        self.assertEqual(
            {row["batch_id"] for row in await membership()}, {first_id, second_id}
        )

        async def projection(batch_id):
            rows = (await self._batch_command("list"))["result"]
            return next(row for row in rows if row["batch_id"] == batch_id)

        initial = await projection(first_id)
        self.assertNotIn("ended_at", initial)
        request = {
            "batch_id": first_id,
            "action": "cancel_brew",
            "expected_revision": first["revision"],
        }
        with self._failed_commit():
            self.assertFalse(
                (await self._command("execute", namespace="brews", **request))[
                    "success"
                ]
            )
        self.assertTrue(tablet_replies.empty())
        self.assertEqual(await projection(first_id), initial)

        self.assertEqual(
            (await self._command("execute", namespace="brews", **request))["result"][
                "outcome"
            ],
            "applied",
        )
        self.assertEqual([row["batch_id"] for row in await membership()], [second_id])
        cancelled = await projection(first_id)
        self.assertEqual(cancelled["stage"], "cancelled")
        self.assertEqual(cancelled["status"], "cancelled")
        cancelled_state = (
            await self._command("get", namespace="brews", batch_id=first_id)
        )["result"]
        self.assertEqual(cancelled["ended_at"], cancelled_state["stage_started_at"])
        stale = await self._command("execute", namespace="brews", **request)
        self.assertTrue(stale["success"])
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        self.assertEqual(await projection(first_id), cancelled)
        revision = second["revision"]
        for action in (
            *_START_MASH,
            "finish_mashing",
            "finish_lautering",
            "start_boil",
            "finish_boil",
            "prepare_fermenter",
            "finish_cooling",
            "record_transfer",
            "finish_brew",
        ):
            response = await self._command(
                "execute",
                namespace="brews",
                batch_id=second_id,
                action=action,
                values={"name": "Main", "yeast_index": "0"}
                if action == "record_transfer"
                else {},
                expected_revision=revision,
                confirm_skips=True,
            )
            self.assertEqual(response["result"]["outcome"], "applied")
            state = response["result"]["state"]
            revision = state["revision"]
            row = await projection(second_id)
            self.assertEqual(row["revision"], revision)
            self.assertEqual(row["stage"], state["stage"])
            self.assertEqual(
                row["status"], "completed" if action == "finish_brew" else "active"
            )
        self.assertEqual(await membership(), [])
        state = (await self._command("get", namespace="brews", batch_id=second_id))[
            "result"
        ]
        note = await self._command(
            "add_historical",
            namespace="brews",
            batch_id=second_id,
            stage="completed",
            action="add_note",
            occurred_at=state["observed_at"],
            values={"text": "Inspected after completion"},
            expected_revision=revision,
        )
        self.assertEqual(note["result"]["outcome"], "applied")
        terminal = await projection(second_id)
        self.assertEqual(terminal["stage"], "completed")
        self.assertEqual(terminal["status"], "completed")
        self.assertEqual(terminal["ended_at"], state["stage_started_at"])
        self.assertEqual(terminal["revision"], revision + 1)
        self.assertEqual(await self.hass.data[STORAGE].async_run(active_brews), [])

        tablet.async_handle({"id": 2, "type": "unsubscribe_events", "subscription": 1})
        self.assertTrue((await receive())["success"])
        new_brew = await self._start_brew_for_ws(recipe_id=brew["recipe"]["id"])
        await self.hass.async_block_till_done()
        self.assertTrue(tablet_replies.empty())

        # A fresh subscription must exclude the terminal archive without projecting it.
        with patch(
            "custom_components.brewery.adapters.brew_commands.project",
            side_effect=AssertionError("Active membership must not project BrewState"),
        ):
            tablet.async_handle({"id": 3, "type": "brewery/brews/subscribe_active"})
            self.assertTrue((await receive())["success"])
            self.assertEqual(
                [row["batch_id"] for row in await membership()],
                [new_brew["batch"]["id"]],
            )
        tablet.async_handle_close()

    async def test_active_subscribers_share_reads_and_refresh_on_membership_changes(
        self,
    ) -> None:
        phone, phone_replies = self.client, self.replies
        tablet = self._connect(admin=False)
        tablet_replies = self.replies
        desktop = self._connect(admin=False)
        desktop_replies = self.replies
        self.client, self.replies = phone, phone_replies

        async def receive(queue: asyncio.Queue[bytes | str | dict]) -> dict[str, Any]:
            message = await asyncio.wait_for(queue.get(), 5)
            return message if isinstance(message, dict) else json.loads(message)

        with patch(
            "custom_components.brewery.adapters.websocket.active_brews",
            wraps=active_brews,
        ) as read:
            for client in (tablet, desktop):
                client.async_handle({"id": 1, "type": "brewery/brews/subscribe_active"})
            for queue in (tablet_replies, desktop_replies):
                self.assertTrue((await receive(queue))["success"])
                self.assertEqual((await receive(queue))["event"]["brews"], [])
            self.assertEqual(read.call_count, 1)

            started = await self._start_brew_for_ws()
            batch_id = started["batch"]["id"]
            for queue in (tablet_replies, desktop_replies):
                [row] = (await receive(queue))["event"]["brews"]
                self.assertEqual(row["batch_id"], batch_id)
            self.assertEqual(read.call_count, 2)

            tablet.async_handle_close()
            reply = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action="cancel_brew",
                expected_revision=started["revision"],
            )
            self.assertEqual(reply["result"]["outcome"], "applied")
            self.assertEqual((await receive(desktop_replies))["event"]["brews"], [])
            self.assertTrue(tablet_replies.empty())
            self.assertEqual(read.call_count, 3)
        desktop.async_handle_close()

    async def test_active_subscription_rechecks_an_overtaken_initial_read(self) -> None:
        phone, phone_replies = self.client, self.replies
        tablet = self._connect(admin=False)
        tablet_replies = self.replies
        self.client, self.replies = phone, phone_replies
        storage = self.hass.data[STORAGE]
        run = storage.async_run
        captured, release = asyncio.Event(), asyncio.Event()
        pause_next = True

        async def hold_reply(operation: Any) -> Any:
            nonlocal pause_next
            pause = pause_next
            pause_next = False
            result = await run(operation)
            if pause:
                captured.set()
                await asyncio.wait_for(release.wait(), 10)
            return result

        async def receive() -> dict[str, Any]:
            message = await asyncio.wait_for(tablet_replies.get(), 5)
            return message if isinstance(message, dict) else json.loads(message)

        with patch.object(storage, "async_run", side_effect=hold_reply):
            tablet.async_handle({"id": 1, "type": "brewery/brews/subscribe_active"})
            self.assertTrue((await receive())["success"])
            await asyncio.wait_for(captured.wait(), 5)
            started = await self._start_brew_for_ws()
            self.assertTrue(tablet_replies.empty())
            release.set()
            event = (await receive())["event"]
            self.assertEqual(
                [row["batch_id"] for row in event["brews"]],
                [started["batch"]["id"]],
            )
            self.assertTrue(tablet_replies.empty())
        tablet.async_handle_close()

    async def test_required_exit_and_transition_comment_over_websocket(self) -> None:
        recipe = {
            **self.original,
            "mash": {
                "name": "Mash program",
                "grain_temperature": {"unit": "C", "value": 20},
                "mash_steps": [
                    {
                        "name": "First rest",
                        "type": "infusion",
                        "step_temperature": {"unit": "C", "value": 65},
                        "step_time": {"unit": "min", "value": 45},
                        "ramp_time": {"unit": "min", "value": 10},
                        "infuse_temperature": {"unit": "C", "value": 72},
                        "amount": {"unit": "l", "value": 10.1},
                    }
                ],
            },
            "boil": {"name": "Boil", "boil_time": {"unit": "min", "value": 60}},
        }

        def timing(minutes: int) -> dict[str, Any]:
            return {"use": "add_to_boil", "time": {"unit": "min", "value": minutes}}

        recipe["ingredients"] = {
            **self.original["ingredients"],
            "hop_additions": [
                {
                    "name": name,
                    "alpha_acid": {"unit": "%", "value": 6},
                    "amount": {"unit": "g", "value": 30},
                    "timing": addition_timing,
                }
                for name, addition_timing in (
                    ("Cascade", timing(10)),
                    ("Centennial", timing(10)),
                    ("Steep", {**timing(0), "duration": {"unit": "min", "value": 20}}),
                    ("FWH without a phase", {"time": {"unit": "min", "value": 60}}),
                    ("Unknown time", {"use": "add_to_boil"}),
                    ("Initial hop", {**timing(0), "use": "add_to_mash"}),
                    ("Delayed hop", {**timing(10), "use": "add_to_mash"}),
                )
            ],
            "miscellaneous_additions": [
                {
                    "name": "Author salt",
                    "type": "water agent",
                    "amount": {"unit": "g", "value": 1},
                    "timing": timing(10),
                },
                {
                    "name": "Whirlfloc",
                    "type": "fining",
                    "amount": {"unit": "unit", "value": 1},
                    "timing": timing(10),
                },
            ],
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        self.assertTrue(imported["success"], imported)
        started = await self._start_brew_for_ws(
            recipe_id=imported["result"]["recipe"]["id"],
            instruments=("hydrometer_sg_20c", "ph818"),
        )
        batch_id = started["batch"]["id"]
        revision = started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def execute(action: str, *, confirm: bool = False) -> dict[str, Any]:
            return await command(
                "execute",
                action=action,
                expected_revision=revision,
                confirm_skips=confirm,
            )

        state = (await command("get"))["result"]
        validator = load_validators()["websocket.json"]
        validator.evolve(
            schema={**validator.schema, "$ref": "#/$defs/BrewState"}
        ).validate(state)
        self.assertEqual(
            state["stage_program"]["instruments"], ["hydrometer_sg_20c", "ph818"]
        )
        self.assertEqual(state["stage_program"]["mash"]["seconds"], 2700)
        self.assertEqual(
            state["stage_program"]["heating_temperature"], {"unit": "C", "value": 72}
        )
        self.assertFalse(state["stage_program"]["incomplete_additions"])
        boil = state["stage_program"]["boil"]
        self.assertEqual(boil["seconds"], 3600)
        self.assertEqual(
            [
                (
                    row["kind"],
                    row["index"],
                    row["name"],
                    row["amount"]["unit"],
                    row["from_start_seconds"],
                    row["to_end_seconds"],
                )
                for row in boil["additions"]
            ],
            [
                ("hop", 0, "Cascade", "g", 3000, 600),
                ("hop", 1, "Centennial", "g", 3000, 600),
                ("miscellaneous", 1, "Whirlfloc", "unit", 3000, 600),
                ("hop", 4, "Unknown time", "g", None, None),
            ],
        )
        self.assertEqual(state["stage_program"]["salts"], [])
        self.assertNotIn(
            "mineralize_water", {action["name"] for action in state["commands"]}
        )
        self.assertIn("cancel_brew", {action["name"] for action in state["commands"]})
        [transition] = [
            action
            for action in state["commands"]
            if action["name"] == "start_mash_water_heating"
        ]
        self.assertEqual(
            transition["blocking_actions"],
            ["prepare_grain", "prepare_brewery", "prepare_instruments"],
        )
        unavailable = await execute("start_mash_water_heating", confirm=True)
        self.assertEqual(unavailable["error"]["code"], "brew_action_unavailable")

        for name in ("prepare_instruments", "prepare_brewery", "prepare_grain"):
            state = (await execute(name))["result"]["state"]
            revision = state["revision"]

        entry = state["journal"][-1]["entries"][-1]["entry"]
        state = (
            await command(
                "delete_entry", expected_revision=revision, entry_id=entry["id"]
            )
        )["result"]["state"]
        revision = state["revision"]
        [transition] = [
            action
            for action in state["commands"]
            if action["name"] == "start_mash_water_heating"
        ]
        self.assertEqual(transition["blocking_actions"], ["prepare_grain"])
        revision = (await execute("prepare_grain"))["result"]["state"]["revision"]
        state = (await execute("start_mash_water_heating"))["result"]["state"]
        self.assertEqual(state["stage"], "mash_water_heating")
        validator.evolve(
            schema={**validator.schema, "$ref": "#/$defs/BrewState"}
        ).validate(state)
        self.assertGreater(state["stage_program"]["initial_grain"]["value"], 0)
        self.assertEqual(
            state["stage_program"]["initial_other_additions"],
            [
                {
                    "kind": "hop",
                    "index": 5,
                    "name": "Initial hop",
                    "amount": {"unit": "g", "value": 30},
                },
            ],
        )
        self.assertEqual(
            [
                action["name"]
                for action in state["commands"]
                if action.get("action_type") == "measurement"
            ],
            ["confirm_mash_water"],
        )
        revision = state["revision"]
        state = (await execute("start_mashing"))["result"]["state"]
        self.assertEqual(state["stage"], "mashing")
        self.assertNotIn("add_malt", {action["name"] for action in state["commands"]})
        [add_hop] = [
            action for action in state["commands"] if action["name"] == "add_hop"
        ]
        self.assertEqual(add_hop["parameters"]["recipe_addition_indices"], [6])
        self.assertEqual(
            [row["stage"] for row in state["journal"]],
            [
                "preparation",
                "mash_water_heating",
                "mashing",
            ],
        )
        self.assertEqual(
            (await execute("start_mashing"))["result"]["outcome"], "revision_conflict"
        )
        revision = state["revision"]
        duplicate = await execute("start_mashing")
        self.assertEqual(duplicate["error"]["code"], "brew_action_unavailable")
        self.assertEqual((await command("get"))["result"]["revision"], revision)
        row = state["journal"][-1]["entries"][0]
        original = row["entry"]
        self.assertEqual([field["name"] for field in row["form"]["schema"]], ["text"])
        self.assertFalse(row["can_delete"])
        edit = {"entry_id": original["id"], "expected_revision": state["revision"]}
        invalid = await command(
            "correct_entry",
            **edit,
            values={"text": "Moved"},
            occurred_at=original["occurred_at"],
        )
        self.assertEqual(invalid["error"]["code"], "invalid_brew_input")
        for text in ("Checked", "Updated", ""):
            with self.subTest(text=text):
                result = await command("correct_entry", **edit, values={"text": text})
                state = result["result"]["state"]
                row = state["journal"][-1]["entries"][0]
                self.assertEqual(
                    row["entry"], {**original, "text": text} if text else original
                )
                edit["expected_revision"] = state["revision"]

    async def test_mash_water_source_through_core_and_sqlite(self) -> None:
        await self._check_mash_water_snapshot(legacy=False)

    async def test_skip_mash_water_measurement_on_core(self) -> None:
        await self._check_mash_water_snapshot(legacy=False, skip=True)

    async def test_legacy_mash_water_snapshot_in_current_sqlite(self) -> None:
        await self._check_mash_water_snapshot(legacy=True)

    async def _check_mash_water_snapshot(
        self, *, legacy: bool, skip: bool = False
    ) -> None:
        started = await self._start_brew_for_ws(mash=40)
        batch_id = started["batch"]["id"]
        revision = started["revision"]

        if legacy:

            def pin_old_process(store: DocumentStore) -> StoredDocument:
                with store.transaction():
                    stored = store.read("batch", batch_id)
                    payload = stored.payload
                    stages = {
                        stage["name"]: stage
                        for stage in payload["brew"]["process"]["stages"]
                    }
                    heating = stages["mash_water_heating"]["commands"]
                    [action] = [
                        item for item in heating if item["name"] == "confirm_mash_water"
                    ]
                    heating.remove(action)
                    stages["mashing"]["commands"].insert(0, action)
                    return store.update(
                        "batch",
                        batch_id,
                        payload,
                        summary=batch_summary(payload),
                        expected_revision=stored.revision,
                    )

            revision = (
                await self.hass.data[STORAGE].async_run(pin_old_process)
            ).revision

        async def command(name: str, **fields: object) -> dict:
            response = await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )
            self.assertTrue(response["success"], response)
            return response["result"]

        async def execute(name: str, **values: object) -> dict:
            nonlocal revision
            state = (
                await command(
                    "execute", action=name, expected_revision=revision, values=values
                )
            )["state"]
            revision = state["revision"]
            return state

        async def check_report(liters: float | None, source: str | None) -> None:
            report = await command("report")
            self.assertEqual(report["volumes"]["mash_water_l"], liters)
            if source is None:
                self.assertNotIn("mash_water_source", report["volumes"])
            else:
                self.assertEqual(report["volumes"]["mash_water_source"], source)

        for action in _START_MASH[:-1]:
            heating = await execute(action)
        clarify = "confirm_mash_water"
        offers = [action for action in heating["commands"] if action["name"] == clarify]
        if legacy:
            self.assertEqual(offers, [])
            state = await execute("start_mashing")
            self.assertIn(clarify, {action["name"] for action in state["commands"]})
            self.assertNotIn("mash_water_source", state["stage_program"])
            await check_report(None, None)
            await execute(clarify, volume=39, temperature=20)
            await check_report(39, None)
            return

        [offer] = offers
        self.assertEqual(offer["form"]["data"], {"volume": 40, "temperature": 20})
        await check_report(None, None)
        if skip:
            state = await execute("start_mashing")
            self.assertEqual(state["stage_program"]["mash_water_source"], "plan")
            self.assertEqual(state["stage_program"]["mash_water"]["value"], 40)
            self.assertFalse(
                any(
                    row["entry"].get("metric") == "mash_water_volume"
                    for group in state["journal"]
                    for row in group["entries"]
                )
            )
            await check_report(40, "plan")
            return
        recorded = await execute(clarify, volume=39, temperature=20)
        [fact] = [
            row["entry"]
            for row in recorded["journal"][-1]["entries"]
            if row["entry"].get("metric") == "mash_water_volume"
        ]
        state = await execute("start_mashing")
        self.assertNotIn(clarify, {action["name"] for action in state["commands"]})
        self.assertEqual(state["stage_program"]["mash_water_source"], "recorded")
        await check_report(39, "recorded")

        def store_unusable_reading(store: DocumentStore) -> StoredDocument:
            with store.transaction():
                stored = store.read("batch", batch_id)
                payload = stored.payload
                entry = next(
                    item
                    for item in payload["brew"]["journal"]
                    if item["id"] == fact["id"]
                )
                entry["value"]["volume"] = {"value": 1e308, "unit": "gal"}
                return store.update(
                    "batch",
                    batch_id,
                    payload,
                    summary=batch_summary(payload),
                    expected_revision=stored.revision,
                )

        revision = (
            await self.hass.data[STORAGE].async_run(store_unusable_reading)
        ).revision
        state = await command("get")
        [row] = [
            row
            for group in state["journal"]
            for row in group["entries"]
            if row["entry"]["id"] == fact["id"]
        ]
        self.assertEqual(
            row["entry"]["value"]["volume"], {"value": 1e308, "unit": "gal"}
        )
        self.assertNotIn("volume_at_20_c_l", row)
        self.assertNotIn("mash_water_source", state["stage_program"])
        await check_report(None, None)

        for amount, temperature in ((40, 65), (0, 20)):
            state = (
                await command(
                    "correct_entry",
                    expected_revision=revision,
                    entry_id=fact["id"],
                    occurred_at=fact["occurred_at"],
                    values={"value": amount, "temperature": temperature},
                )
            )["state"]
            revision = state["revision"]
            normalized = recalculate_volume_l(amount, temperature, 20)
            self.assertAlmostEqual(
                state["stage_program"]["mash_water"]["value"], normalized
            )
            await check_report(normalized, "recorded")

        state = (
            await command(
                "delete_entry", expected_revision=revision, entry_id=fact["id"]
            )
        )["state"]
        self.assertEqual(
            state["stage_program"]["mash_water"], {"value": 40, "unit": "l"}
        )
        self.assertEqual(state["stage_program"]["mash_water_source"], "plan")
        self.assertFalse(
            any(
                row["entry"].get("metric") == "mash_water_volume"
                for group in state["journal"]
                for row in group["entries"]
            )
        )
        await check_report(40, "plan")

    async def test_brew_forms_and_atomic_journal_mutations(self) -> None:
        self.client = self._connect(admin=False)
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]
        revision = started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def execute(action: str, **values: object) -> dict[str, Any]:
            return (
                await command(
                    "execute",
                    action=action,
                    expected_revision=revision,
                    values=values,
                    confirm_skips=True,
                )
            )["result"]["state"]

        for action in (
            *_START_MASH,
            "finish_mashing",
            "finish_lautering",
            "start_boil",
        ):
            state = await execute(action)
            revision = state["revision"]
        [start_volume] = [
            action for action in state["commands"] if action["name"] == "observe_wort"
        ]
        self.assertEqual(
            [
                (field["name"], field["required"])
                for field in start_volume["form"]["schema"]
            ],
            [("value", False), ("temperature", True)],
        )
        volume_field = start_volume["form"]["schema"][0]
        self.assertEqual(volume_field["label_key"], "brew.journal.fields.volume")
        self.assertEqual(start_volume["form"]["data"]["temperature"], 100)
        state = await execute("observe_wort", value=0, temperature=100)
        revision = state["revision"]
        record = state["journal"][-1]["entries"][-1]
        measurement = record["entry"]
        self.assertEqual(
            measurement["value"],
            {
                "volume": {"value": 0, "unit": "l"},
                "temperature": {"value": 100, "unit": "C"},
            },
        )
        self.assertEqual(record["volume_at_20_c_l"], 0)
        edit = {"entry_id": measurement["id"], "expected_revision": revision}
        for value, unit, temperature in ((12, "l", 103), (1e308, "gal", 20)):
            with self.subTest(value=value, unit=unit, temperature=temperature):
                invalid = await command(
                    "correct_entry",
                    **edit,
                    values={
                        "value": value,
                        "value_unit": unit,
                        "temperature": temperature,
                        "temperature_unit": "C",
                        "checkpoint": "end",
                    },
                )
                self.assertEqual(invalid["error"]["code"], "invalid_brew_input")
                self.assertEqual((await command("get"))["result"]["revision"], revision)
        corrected = (
            await command(
                "correct_entry",
                **edit,
                values={
                    "value": 12,
                    "value_unit": "l",
                    "temperature": 68,
                    "temperature_unit": "F",
                    "checkpoint": "end",
                },
            )
        )["result"]["state"]
        revision = corrected["revision"]
        row = corrected["journal"][-1]["entries"][-1]
        self.assertEqual(row["entry"]["occurred_at"], measurement["occurred_at"])
        self.assertEqual(row["entry"]["checkpoint"], "end")
        self.assertEqual(row["form"]["data"]["temperature_unit"], "F")
        self.assertAlmostEqual(row["volume_at_20_c_l"], 12)
        stale = (await command("correct_entry", **edit, values={}))["result"]
        self.assertEqual(stale["outcome"], "revision_conflict")
        self.assertEqual(stale["state"]["revision"], revision)

        state = await execute("finish_boil")
        revision = state["revision"]

        def offered(state: dict, name: str) -> dict:
            return next(
                action for action in state["commands"] if action["name"] == name
            )

        self.assertEqual(offered(state, "observe_wort")["form"]["data"], {})
        refused = await self._command(
            "execute",
            namespace="brews",
            batch_id=batch_id,
            action="observe_wort",
            expected_revision=revision,
            values={"value": 20},
        )
        self.assertEqual(refused["error"]["code"], "invalid_brew_input")
        state = await execute("observe_wort", temperature=68)
        revision = state["revision"]
        self.assertEqual(offered(state, "observe_wort")["form"]["data"], {})
        reading = state["journal"][-1]["entries"][-1]
        self.assertEqual(reading["entry"]["metric"], "temperature")
        self.assertEqual(reading["entry"]["value"], {"value": 68, "unit": "C"})
        self.assertEqual(reading["form"]["data"]["value"], 68)
        state = await execute("prepare_fermenter")
        revision = state["revision"]
        state = await execute("finish_cooling")
        revision = state["revision"]
        self.assertEqual(
            offered(state, "record_transfer")["form"]["data"]["temperature"], 68
        )
        self.assertEqual(
            offered(state, "measure_residual")["form"]["data"]["temperature"], 68
        )
        state = await execute("record_transfer", name="Main", volume=7, temperature=18)
        revision = state["revision"]
        self.assertGreater(state["transferred_l"], 7)
        self.assertIsNone(state["residual_l"])
        state = await execute("measure_residual", value=0, temperature=18)
        revision = state["revision"]
        self.assertEqual(state["residual_l"], 0)

        lautering_at = next(
            s["entered_at"] for s in state["journal"] if s["stage"] == "lautering"
        )
        historical = (
            await command(
                "historical_actions", stage="lautering", occurred_at=lautering_at
            )
        )["result"]
        self.assertEqual(historical["revision"], revision)
        state = (
            await command(
                "add_historical",
                expected_revision=revision,
                stage="lautering",
                action="add_sparge_water",
                occurred_at=lautering_at,
                values={"volume": 2, "temperature": 70},
            )
        )["result"]["state"]
        lautering = next(s for s in state["journal"] if s["stage"] == "lautering")
        transition, addition = lautering["entries"]
        self.assertFalse(transition["can_delete"])
        self.assertTrue(addition["can_delete"])
        self.assertEqual(addition["entry"]["volume"]["temperature"]["value"], 70)
        removed = (
            await command(
                "delete_entry",
                expected_revision=state["revision"],
                entry_id=addition["entry"]["id"],
            )
        )["result"]["state"]
        self.assertEqual(
            next(s for s in removed["journal"] if s["stage"] == "lautering")["entries"],
            [transition],
        )

    async def test_brew_subscription_keeps_latest_revision_and_unsubscribes(
        self,
    ) -> None:
        started = await self._start_brew_for_ws()
        batch_id, revision = started["batch"]["id"], started["revision"]
        for action in _START_MASH[:-1]:
            ready = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=action,
                expected_revision=revision,
            )
            revision = ready["result"]["state"]["revision"]
        writer, writer_replies = self.client, self.replies
        first = self._connect(admin=True)
        first_replies = self.replies
        second = self._connect(admin=True)
        second_replies = self.replies
        async_register_command(self.hass, handle_unsubscribe_events)
        storage = self.hass.data[STORAGE]
        run = storage.async_run
        captured, release = asyncio.Event(), asyncio.Event()
        pause_next = True

        async def hold_reply(operation: Any) -> Any:
            nonlocal pause_next
            pause = pause_next
            pause_next = False
            result = await run(operation)
            if pause:
                captured.set()
                await asyncio.wait_for(release.wait(), 10)
            return result

        async def receive(queue: asyncio.Queue[bytes | str | dict]) -> dict[str, Any]:
            message = await asyncio.wait_for(queue.get(), 5)
            return message if isinstance(message, dict) else json.loads(message)

        def execute(action: str, expected_revision: int) -> None:
            writer.async_handle(
                {
                    "id": writer.last_id + 1,
                    "type": "brewery/brews/execute",
                    "batch_id": batch_id,
                    "action": action,
                    "expected_revision": expected_revision,
                    "confirm_skips": True,
                }
            )

        subscribe = {"id": 1, "type": "brewery/brews/subscribe", "batch_id": batch_id}
        with patch.object(storage, "async_run", side_effect=hold_reply):
            first.async_handle(dict(subscribe))
            await asyncio.wait_for(captured.wait(), 5)
            execute("start_mashing", revision)
            state = (await receive(writer_replies))["result"]["state"]
            self.assertEqual(state["revision"], revision + 1)
            self.assertTrue(first_replies.empty())
            release.set()
            self.assertTrue((await receive(first_replies))["success"])
            self.assertEqual((await receive(first_replies))["event"], state)

            second.async_handle(dict(subscribe))
            self.assertTrue((await receive(second_replies))["success"])
            self.assertEqual(
                (await receive(second_replies))["event"]["revision"], revision + 1
            )
            execute("finish_mashing", revision + 1)
            state = (await receive(writer_replies))["result"]["state"]
            self.assertEqual(state["stage"], "lautering")
            self.assertEqual((await receive(first_replies))["event"], state)
            self.assertEqual((await receive(second_replies))["event"], state)

            captured.clear()
            release.clear()
            pause_next = True
            execute("finish_lautering", revision + 2)
            older_reply_id = writer.last_id
            await asyncio.wait_for(captured.wait(), 5)
            execute("start_boil", revision + 3)
            state = (await receive(writer_replies))["result"]["state"]
            self.assertEqual(state["revision"], revision + 4)
            self.assertEqual((await receive(first_replies))["event"], state)
            self.assertEqual((await receive(second_replies))["event"], state)
            release.set()
            older = await receive(writer_replies)
            self.assertEqual(older["id"], older_reply_id)
            self.assertEqual(older["result"]["state"]["revision"], revision + 3)

            first.async_handle(
                {"id": 2, "type": "unsubscribe_events", "subscription": 1}
            )
            self.assertTrue((await receive(first_replies))["success"])
            self.assertFalse(first.subscriptions)
            execute("finish_boil", revision + 4)
            state = (await receive(writer_replies))["result"]["state"]
            self.assertEqual((await receive(second_replies))["event"], state)
            self.assertTrue(first_replies.empty())
            self.assertTrue(second_replies.empty())
            first.async_handle_close()
            second.async_handle_close()

    async def test_brew_available_history_and_hop_timing(self) -> None:
        self.client = self._connect(admin=False)
        recipe = {
            name: value for name, value in self.original.items() if name != "mash"
        }
        recipe["boil"] = {"boil_time": {"value": 60, "unit": "min"}}
        recipe["ingredients"] = {
            **recipe["ingredients"],
            "hop_additions": [
                {
                    "name": name,
                    "alpha_acid": {"value": 5, "unit": "%"},
                    "amount": {"value": 15, "unit": "g"},
                    "timing": {
                        "use": "add_to_boil",
                        "time": {"value": minutes, "unit": "min"},
                    },
                }
                for name, minutes in (("Cascade", 60), ("Cascade", 60))
            ],
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        started = await self._start_brew_for_ws(
            recipe_id=imported["result"]["recipe"]["id"]
        )
        batch_id, revision = started["batch"]["id"], started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def execute(action: str, **values: object) -> dict[str, Any]:
            nonlocal revision
            state = (
                await command(
                    "execute",
                    action=action,
                    expected_revision=revision,
                    values=values,
                    confirm_skips=True,
                )
            )["result"]["state"]
            revision = state["revision"]
            return state

        async def historical(stage: str, occurred_at: str) -> list[dict[str, Any]]:
            result = (
                await command(
                    "historical_actions", stage=stage, occurred_at=occurred_at
                )
            )["result"]
            self.assertEqual(result["revision"], revision)
            return result["actions"]

        def hop_indices(action: dict[str, Any]) -> list[str]:
            [field] = [
                field
                for field in action["form"]["schema"]
                if field["name"] == "recipe_addition_index"
            ]
            return [
                option["value"] for option in field["selector"]["select"]["options"]
            ]

        state = await execute("prepare_grain")
        preparation_at = state["started_at"]
        prepared = state["stage_program"]["boil"]["additions"]
        refused = await command(
            "historical_actions", stage="boil", occurred_at=preparation_at
        )
        self.assertEqual(refused["error"]["code"], "invalid_brew_input")
        self.assertNotIn(
            "prepare_grain",
            {
                action["name"]
                for action in await historical("preparation", preparation_at)
            },
        )
        for action in (
            *_START_MASH[1:],
            "finish_mashing",
            "finish_lautering",
            "start_boil",
        ):
            state = await execute(action)
        boil_at = state["stage_started_at"]
        self.assertEqual(prepared, state["additions"])
        self.assertEqual(
            [
                (row["index"], row["number"], row["from_start_seconds"])
                for row in prepared
            ],
            [(0, 1, 0), (1, 2, 0)],
        )
        [hop] = [action for action in state["commands"] if action["name"] == "add_hop"]
        self.assertEqual(hop_indices(hop), ["0", "1"])
        self.assertEqual(
            [row["recipe_addition_index"] for row in hop["timing"]], [0, 1]
        )

        state = await execute("add_hop", recipe_addition_index="0")
        [hop] = [action for action in state["commands"] if action["name"] == "add_hop"]
        self.assertEqual(hop_indices(hop), ["1"])
        self.assertEqual([row["recipe_addition_index"] for row in hop["timing"]], [1])
        [offered] = [
            action
            for action in await historical("boil", boil_at)
            if action["name"] == "add_hop"
        ]
        self.assertEqual(hop_indices(offered), ["1"])

        first = state["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(first["amount"], {"value": 15, "unit": "g"})
        stale = await command(
            "execute",
            action="add_hop",
            expected_revision=revision - 1,
            values={"recipe_addition_index": "0"},
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        repeated = await command(
            "execute",
            action="add_hop",
            expected_revision=revision,
            values={"recipe_addition_index": "0"},
        )
        self.assertFalse(repeated["success"])
        state = await execute("add_hop", recipe_addition_index="1")
        second = state["journal"][-1]["entries"][-1]["entry"]
        state = (
            await command(
                "delete_entry", expected_revision=revision, entry_id=first["id"]
            )
        )["result"]["state"]
        revision = state["revision"]
        self.assertEqual(state["additions"], prepared)
        self.assertEqual(state["journal"][-1]["entries"][-1]["entry"], second)
        state = await execute("add_hop", recipe_addition_index="0")
        replacement = state["journal"][-1]["entries"][-1]["entry"]
        self.assertNotEqual(replacement["id"], first["id"])
        self.assertGreater(replacement["occurred_at"], first["occurred_at"])
        state = (
            await command(
                "correct_entry",
                expected_revision=revision,
                entry_id=replacement["id"],
                occurred_at=boil_at,
                values={"amount": 12},
            )
        )["result"]["state"]
        revision = state["revision"]
        [edited] = [
            row["entry"]
            for row in state["journal"][-1]["entries"]
            if row["entry"]["id"] == replacement["id"]
        ]
        self.assertEqual(edited["amount"], {"value": 12, "unit": "g"})
        self.assertEqual(edited["occurred_at"], boil_at)
        self.assertEqual(state["additions"], prepared)

        storage = self.hass.data[STORAGE]

        def persist_legacy_dose(store: Any) -> Any:
            with store.transaction():
                current = store.read("batch", batch_id)
                payload = current.payload
                entry = next(
                    item
                    for item in payload["brew"]["journal"]
                    if item["id"] == second["id"]
                )
                del entry["amount"]
                return store.update(
                    "batch",
                    batch_id,
                    payload,
                    summary=batch_summary(payload),
                    expected_revision=current.revision,
                )

        legacy = await storage.async_run(persist_legacy_dose)
        revision = legacy.revision
        reopened = (await command("get"))["result"]
        [legacy_row] = [
            row
            for row in reopened["journal"][-1]["entries"]
            if row["entry"]["id"] == second["id"]
        ]
        self.assertEqual(reopened["revision"], revision)
        self.assertEqual(
            legacy_row["entry"],
            {key: value for key, value in second.items() if key != "amount"},
        )
        self.assertNotIn("amount", legacy_row["form"]["data"])
        [dose_field] = [
            field for field in legacy_row["form"]["schema"] if field["name"] == "amount"
        ]
        self.assertEqual(dose_field["selector"]["number"]["unit_of_measurement"], "g")
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)), legacy
        )
        result = await command(
            "correct_entry",
            expected_revision=revision,
            entry_id=second["id"],
            values={"amount": 9},
        )
        revision = result["result"]["state"]["revision"]
        reopened = (await command("get"))["result"]
        [corrected] = [
            row
            for row in reopened["journal"][-1]["entries"]
            if row["entry"]["id"] == second["id"]
        ]
        self.assertEqual(
            corrected["entry"], {**second, "amount": {"unit": "g", "value": 9}}
        )
        self.assertEqual(corrected["form"]["data"]["amount"], 9)
        self.assertEqual(reopened["revision"], revision)
        self.assertEqual(reopened["additions"], prepared)
        persisted = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(
            persisted.payload["brew"]["recipe"], legacy.payload["brew"]["recipe"]
        )
        durations = {
            row["entry"]["id"]: row.get("boil_seconds")
            for row in reopened["journal"][-1]["entries"]
        }
        self.assertAlmostEqual(
            durations[replacement["id"]] - durations[second["id"]],
            (
                datetime.fromisoformat(second["occurred_at"])
                - datetime.fromisoformat(boil_at)
            ).total_seconds(),
        )

        await execute("finish_boil")
        state = await execute("observe_wort", temperature=18)
        early_at = state["journal"][-1]["entries"][-1]["entry"]["occurred_at"]
        state = await execute("observe_wort", temperature=25, value=12)
        self.assertEqual(
            [point["temperature_c"] for point in state["cooling"]], [100, 18, 25]
        )
        self.assertEqual(
            state["journal"][-1]["entries"][-1]["entry"]["metric"], "volume"
        )
        [measurement] = [
            action
            for action in await historical("cooling", early_at)
            if action["name"] == "observe_wort"
        ]
        self.assertNotIn("temperature", measurement["form"]["data"])

        later = state["journal"][-1]["entries"][-1]["entry"]
        tied = (
            await command(
                "correct_entry",
                entry_id=later["id"],
                expected_revision=revision,
                occurred_at=early_at,
                values={"value": 12, "temperature": 25},
            )
        )["result"]["state"]
        revision = tied["revision"]
        self.assertEqual(
            [point["temperature_c"] for point in tied["cooling"]], [100, 18, 25]
        )
        elapsed = (
            datetime.fromisoformat(early_at)
            - datetime.fromisoformat(tied["cooling"][0]["occurred_at"])
        ).total_seconds()
        self.assertAlmostEqual(tied["cooling_c_per_minute"], 75 * 60 / elapsed)

        await execute("prepare_fermenter")
        await execute("finish_cooling")
        await execute("record_transfer", name="Main", yeast_index="0")
        state = await execute("finish_brew")
        [transition] = [row["entry"] for row in state["journal"][-1]["entries"]]
        completed_at = transition["occurred_at"]
        delete = await command(
            "delete_entry", entry_id=transition["id"], expected_revision=revision
        )
        self.assertEqual(delete["error"]["code"], "invalid_brew_input")
        [note] = await historical("completed", completed_at)
        self.assertEqual(note["name"], "add_note")
        state = (
            await command(
                "add_historical",
                stage="completed",
                action="add_note",
                occurred_at=completed_at,
                expected_revision=revision,
                values={"text": "Brew complete"},
            )
        )["result"]["state"]
        self.assertEqual(
            state["journal"][-1]["entries"][-1]["entry"]["text"], "Brew complete"
        )

    async def test_missing_yeast_rejects_import_reimport_and_legacy_start(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        current = (await self._command("get", recipe_id=recipe_id))["result"]
        planned = (
            await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-12-07T10:00:00Z",
                mash_water_volume=10,
                sparge_water_volume=0,
                sparge_water_reserve_volume=0,
            )
        )["result"]
        batch_id = planned["batch"]["id"]
        storage = self.hass.data[STORAGE]

        for absent in (True, False):
            with self.subTest(absent=absent):
                ingredients = dict(self.original["ingredients"])
                if absent:
                    del ingredients["culture_additions"]
                else:
                    ingredients["culture_additions"] = []
                recipe = {**self.original, "ingredients": ingredients}
                request = {"document": self._document(recipe), "position": 0}
                imported = await self._command("import", **request)
                reimported = await self._command(
                    "reimport", recipe_id=recipe_id, expected_revision=1, **request
                )
                for refused in (imported, reimported):
                    self.assertEqual(refused["error"]["code"], "missing_yeast")
                    self.assertEqual(
                        refused["error"]["translation_placeholders"]["path"],
                        "$.beerjson.recipes[0].ingredients.culture_additions",
                    )
                self.assertEqual(
                    (await self._command("get", recipe_id=recipe_id))["result"], current
                )
                self.assertEqual(len((await self._command("list"))["result"]), 1)

        unchanged = await storage.async_run(lambda store: store.read("batch", batch_id))
        assert unchanged is not None
        self.assertEqual(unchanged.revision, planned["revision"])
        self.assertEqual(unchanged.payload, planned["batch"])

        def save_legacy(store: DocumentStore) -> StoredDocument[dict]:
            with store.transaction():
                record = store.read("recipe", recipe_id)
                assert record is not None
                del record.payload["beerjson"]["ingredients"]["culture_additions"]
                return store.update(
                    "recipe",
                    recipe_id,
                    record.payload,
                    summary=recipe_summary(record.payload),
                    expected_revision=1,
                )

        legacy = await storage.async_run(save_legacy)
        refused = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=planned["revision"],
            expected_recipe_revision=legacy.revision,
        )
        self.assertEqual(refused["error"]["code"], "missing_yeast")
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)),
            unchanged,
        )

    async def test_transfer_completion_preserves_facts_and_checks_latest_revision(
        self,
    ) -> None:
        self.client = self._connect(admin=False)
        for measured in (False, True):
            with self.subTest(measured=measured):
                await self._check_transfer_completion(measured=measured)

    async def _check_transfer_completion(self, *, measured: bool) -> None:
        recipe = {
            name: value for name, value in self.original.items() if name != "mash"
        }
        [first_strain] = recipe["ingredients"]["culture_additions"]
        recipe["ingredients"] = {
            **recipe["ingredients"],
            "culture_additions": [first_strain, {**first_strain, "name": "S-04"}],
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        started = await self._start_brew_for_ws(
            recipe_id=imported["result"]["recipe"]["id"]
        )
        batch_id, revision = started["batch"]["id"], started["revision"]

        async def command(name: str, **fields: object) -> dict:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def request(
            action: str, *, confirm: bool = False, **values: object
        ) -> dict:
            return await command(
                "execute",
                action=action,
                expected_revision=revision,
                confirm_skips=confirm,
                values=values,
            )

        async def execute(
            action: str, *, confirm: bool = False, **values: object
        ) -> dict:
            nonlocal revision
            response = await request(action, confirm=confirm, **values)
            self.assertTrue(response["success"], response)
            self.assertEqual(response["result"]["outcome"], "applied")
            state = response["result"]["state"]
            self.assertEqual(state["revision"], revision + 1)
            revision = state["revision"]
            return state

        for action in (
            *_START_MASH,
            "finish_mashing",
            "finish_lautering",
            "start_boil",
            "finish_boil",
        ):
            await execute(action, confirm=True)

        self.assertFalse((await request("finish_cooling", confirm=True))["success"])
        state = await execute("prepare_fermenter")
        ready = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("observe_wort", temperature=18)
        state = await execute("finish_cooling")
        self.assertIsNone(state["transferred_l"])
        self.assertFalse((await request("finish_brew", confirm=True))["success"])
        self.assertFalse(
            (await command("delete_entry", expected_revision=revision, entry_id=ready))[
                "success"
            ]
        )
        transfer_form = next(
            action["form"]
            for action in state["commands"]
            if action["name"] == "record_transfer"
        )
        self.assertEqual(
            transfer_form["data"],
            {"name": recipe["name"], "temperature": 18, "yeast_index": "none"},
        )
        self.assertEqual(transfer_form["rows"], [["volume", "temperature"]])

        for invalid in ({}, {"name": "  "}):
            self.assertFalse((await request("record_transfer", **invalid))["success"])
            self.assertEqual((await command("get"))["result"]["revision"], revision)

        state = await execute(
            "record_transfer", name=" Main ", volume=7, temperature=20, yeast_index="0"
        )
        first = state["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(first["name"], "Main")
        self.assertEqual(state["transferred_l"], 7)
        self.assertEqual(first["yeast_index"], 0)
        self.assertIn("yeast_occurred_at", first)
        self.assertNotIn("amount", first)
        state = await execute("measure_residual", value=0, temperature=18)
        self.assertEqual(state["residual_l"], 0)

        state = await execute("record_transfer", name="Split", volume=6)
        second = state["journal"][-1]["entries"][-1]["entry"]
        self.assertIsNone(state["transferred_l"])
        self.assertIsNone(state["residual_l"])
        edit_form = state["journal"][-1]["entries"][-1]["form"]
        self.assertEqual(
            edit_form["rows"],
            [["volume", "volume_unit"], ["temperature", "temperature_unit"]],
        )
        self.assertEqual(edit_form["data"]["volume"], 6)
        self.assertEqual(edit_form["data"]["volume_unit"], "l")
        self.assertNotIn("temperature", edit_form["data"])
        self.assertIsNone(second["yeast_index"])
        self.assertNotIn("temperature", second)
        self.assertFalse((await request("finish_brew", confirm=True))["success"])
        stale_revision = revision
        state = await execute(
            "record_transfer_yeast", entry_id=second["id"], yeast_index="1"
        )
        pitched = state["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(pitched["occurred_at"], second["occurred_at"])
        self.assertGreater(pitched["yeast_occurred_at"], pitched["occurred_at"])
        self.assertEqual(pitched["yeast_index"], 1)
        state = await execute(
            "record_transfer_yeast", entry_id=second["id"], yeast_index="none"
        )
        self.assertEqual(state["journal"][-1]["entries"][-1]["entry"], second)
        state = await execute(
            "record_transfer_yeast", entry_id=second["id"], yeast_index="1"
        )
        pitched_again = state["journal"][-1]["entries"][-1]["entry"]
        self.assertGreater(
            pitched_again["yeast_occurred_at"], pitched["yeast_occurred_at"]
        )

        edit = await command(
            "correct_entry",
            entry_id=second["id"],
            expected_revision=revision,
            values={
                "volume": 6,
                "temperature": 20,
                "yeast_index": "1",
                "yeast_occurred_at": pitched["yeast_occurred_at"],
            },
        )
        self.assertTrue(edit["success"], edit)
        state = edit["result"]["state"]
        revision = state["revision"]
        self.assertEqual(state["transferred_l"], 13)
        self.assertEqual(
            state["journal"][-1]["entries"][-1]["entry"]["occurred_at"],
            second["occurred_at"],
        )
        self.assertEqual(
            state["journal"][-1]["entries"][-1]["entry"]["yeast_occurred_at"],
            pitched["yeast_occurred_at"],
        )
        if measured:
            await execute(
                "measure_og_sample", hydrometer=1.050, hydrometer_temperature=20
            )
            await execute("measure_residual", value=0, temperature=20)
        else:
            cleared = await command(
                "correct_entry",
                entry_id=second["id"],
                expected_revision=revision,
                values={"volume": 6, "yeast_index": "1"},
            )
            state = cleared["result"]["state"]
            revision = state["revision"]
            self.assertIsNone(state["transferred_l"])
            self.assertNotIn(
                "temperature", state["journal"][-1]["entries"][-1]["entry"]
            )

        stale = await command(
            "execute",
            action="finish_brew",
            expected_revision=stale_revision,
            confirm_skips=True,
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        if not measured:
            warning = (await request("finish_brew"))["result"]
            self.assertEqual(warning["outcome"], "confirmation_required")
            self.assertEqual(
                warning["skipped_actions"],
                ["measure_transfer_readings", "measure_og_sample", "measure_residual"],
            )
            self.assertEqual(warning["state"]["revision"], revision)
        state = await execute("finish_brew", confirm=not measured)
        self.assertEqual(state["stage"], "completed")
        for name in ("  ", "Renamed"):
            reply = await command(
                "correct_entry",
                entry_id=first["id"],
                expected_revision=revision,
                values={
                    "name": name,
                    "volume": 7,
                    "temperature": 20,
                    "yeast_index": "0",
                },
            )
            if name == "Renamed":
                state = reply["result"]["state"]
                revision = state["revision"]
                rows = [
                    row["entry"]
                    for group in state["journal"]
                    for row in group["entries"]
                ]
                self.assertEqual(
                    next(row["name"] for row in rows if row["id"] == first["id"]), name
                )
            else:
                self.assertFalse(reply["success"])
                self.assertEqual((await command("get"))["result"]["revision"], revision)

        report = (await command("report"))["result"]
        self.assertEqual(report["volumes"]["transferred_l"], 13 if measured else None)

        storage = self.hass.data[STORAGE]

        async def read() -> StoredDocument[dict] | None:
            return await storage.async_run(lambda store: store.read("batch", batch_id))

        before_time_edit = await read()
        assert before_time_edit is not None
        corrected = await command(
            "correct_entry",
            entry_id=second["id"],
            expected_revision=revision,
            values={
                "volume": 6,
                **({"temperature": 20} if measured else {}),
                "yeast_index": "1",
                "yeast_occurred_at": pitched_again["yeast_occurred_at"],
            },
        )
        self.assertTrue(corrected["success"], corrected)
        revision += 1
        completed = await read()
        assert completed is not None
        self.assertEqual(completed.revision, revision)
        self.assertEqual(
            completed.payload["brew"]["journal"],
            [
                {**entry, "yeast_occurred_at": pitched_again["yeast_occurred_at"]}
                if entry["id"] == second["id"]
                else entry
                for entry in before_time_edit.payload["brew"]["journal"]
            ],
        )
        for name, fields in (
            (
                "correct_entry",
                {
                    "entry_id": second["id"],
                    "values": {"volume": 6, "yeast_index": "none"},
                },
            ),
            (
                "add_historical",
                {
                    "stage": "transfer",
                    "action": "record_transfer",
                    "occurred_at": second["occurred_at"],
                    "values": {"yeast_index": "none"},
                },
            ),
        ):
            refused = await command(name, expected_revision=revision, **fields)
            self.assertFalse(refused["success"], refused)
            self.assertEqual(await read(), completed)

        removed = await command(
            "delete_entry", expected_revision=revision, entry_id=first["id"]
        )
        self.assertTrue(removed["success"], removed)
        remaining = await read()
        assert remaining is not None
        self.assertEqual(remaining.revision, revision + 1)
        self.assertEqual(
            remaining.payload["brew"]["journal"],
            [
                entry
                for entry in completed.payload["brew"]["journal"]
                if entry["id"] != first["id"]
            ],
        )
        refused = await command(
            "delete_entry", expected_revision=remaining.revision, entry_id=second["id"]
        )
        self.assertFalse(refused["success"])
        self.assertEqual(await read(), remaining)

    async def test_chiller_exit_warning_depends_on_main_chiller(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        for cooling in (
            {"use_prechiller": True},
            {"chiller_type": "plate", "use_prechiller": True},
            {"chiller_type": "immersion", "use_prechiller": False},
        ):
            with self.subTest(cooling=cooling):
                created = (
                    await self._batch_command(
                        "create",
                        recipe_id=recipe_id,
                        planned_at="2026-12-07T10:00:00Z",
                        mash_water_volume=10,
                        sparge_water_volume=0,
                        sparge_water_reserve_volume=0,
                        **cooling,
                    )
                )["result"]
                batch_id = created["batch"]["id"]
                started = (
                    await self._batch_command(
                        "start",
                        batch_id=batch_id,
                        expected_revision=created["revision"],
                        expected_recipe_revision=1,
                    )
                )["result"]
                revision = started["revision"]
                for action in (
                    *_START_MASH,
                    "finish_mashing",
                    "finish_lautering",
                    "start_boil",
                ):
                    response = await self._command(
                        "execute",
                        namespace="brews",
                        batch_id=batch_id,
                        action=action,
                        expected_revision=revision,
                        confirm_skips=True,
                    )
                    self.assertTrue(response["success"], response)
                    state = response["result"]["state"]
                    revision = state["revision"]
                commands = {command["name"]: command for command in state["commands"]}
                immersion = cooling.get("chiller_type") == "immersion"
                self.assertEqual("insert_chiller" in commands, immersion)
                self.assertEqual(
                    "insert_chiller" in commands["finish_boil"]["skipped_actions"],
                    immersion,
                )

    async def test_saved_legacy_transfer_respects_the_actual_stage(self) -> None:
        for policy in ("warn", "block"):
            with self.subTest(policy=policy):
                await self._check_saved_legacy_transfer(policy)

    async def _check_saved_legacy_transfer(self, policy: str) -> None:
        started = await self._start_brew_for_ws()
        batch = started["batch"]
        batch_id = batch["id"]
        brew = batch["brew"]
        del brew["recipe"]["beerjson"]["ingredients"]["culture_additions"]
        stage = "rack_to_fermenter"
        brew["process"] = {
            "initial_stage": stage,
            "stages": [
                {
                    "name": stage,
                    "commands": [
                        {
                            "name": "record_transfer",
                            "type": "transfer",
                            "on_stage_exit": policy,
                        },
                        {"name": "finish_brew", "to": "completed"},
                    ],
                },
                {"name": "completed"},
            ],
        }
        storage = self.hass.data[STORAGE]

        def save(store: DocumentStore) -> StoredDocument[dict]:
            with store.transaction():
                return store.update(
                    "batch",
                    batch_id,
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=started["revision"],
                )

        async def command(name: str, **fields: object) -> dict:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        saved = await storage.async_run(save)
        state = (await command("get"))["result"]
        self.assertEqual(state["revision"], saved.revision)
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)), saved
        )
        [exit_command] = [
            item for item in state["commands"] if item["name"] == "finish_brew"
        ]
        field = "skipped_actions" if policy == "warn" else "blocking_actions"
        self.assertEqual(exit_command[field], ["record_transfer"])
        response = await command(
            "execute",
            action="record_transfer",
            expected_revision=saved.revision,
            values={
                "volume": 7,
                "temperature": 20,
                "fermentation_device_id": "existing-pairing",
            },
        )
        self.assertTrue(response["success"], response)
        state = response["result"]["state"]
        self.assertEqual(state["revision"], saved.revision + 1)
        [row] = state["journal"][0]["entries"]
        transfer = row["entry"]
        self.assertEqual(transfer["stage"], stage)
        self.assertEqual(transfer["fermentation_device_id"], "existing-pairing")
        self.assertNotIn("yeast_index", transfer)
        persisted = await storage.async_run(lambda store: store.read("batch", batch_id))
        reopened = (await command("get"))["result"]
        self.assertEqual(reopened["revision"], state["revision"])
        self.assertEqual(reopened["commands"], state["commands"])
        self.assertEqual(reopened["journal"][0]["entries"], [row])
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)),
            persisted,
        )
        [exit_command] = [
            item for item in state["commands"] if item["name"] == "finish_brew"
        ]
        self.assertFalse(exit_command.get(field))
        response = await command(
            "execute", action="finish_brew", expected_revision=state["revision"]
        )
        self.assertEqual(response["result"]["outcome"], "applied")
        completed = await storage.async_run(lambda store: store.read("batch", batch_id))
        assert completed is not None
        self.assertEqual(completed.revision, saved.revision + 2)
        self.assertEqual(completed.payload["brew"]["journal"][0], transfer)
        self.assertEqual(completed.payload["brew"]["process"], brew["process"])
        self.assertNotIn(
            "culture_additions",
            completed.payload["brew"]["recipe"]["beerjson"]["ingredients"],
        )
