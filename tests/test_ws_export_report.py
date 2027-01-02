import asyncio
import json
from datetime import datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, Mock, patch

from brew_fixtures import completed_brew_batch, journal_entry, tempered_volume_at
from homeassistant.components.websocket_api.auth import AuthPhase
from homeassistant.components.websocket_api.error import Disconnect
from homeassistant.data_entry_flow import FlowResultType
from schema_support import stock_validators
from ws_support import _RECIPE_NOTES, _START_MASH, WebSocketTestCase

from custom_components import brewery
from custom_components.brewery.adapters.planning import active_brews
from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.beerjson_import import import_recipe
from custom_components.brewery.documents.catalog_projection import (
    batch_summary,
)
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
)
from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l
from scripts.catalog_validation.schemas import DATA


class ExportReportWebSocketTest(WebSocketTestCase):
    async def test_mead_cyser_mix_zero_water_both_exports(self) -> None:
        await self._mead_through_export("mix", reserve=0)

    async def test_mead_pyment_heat_reserve_only_both_exports(self) -> None:
        await self._mead_through_export("heat", reserve=2)

    async def test_mead_boil_uses_volume_after_dilution(self) -> None:
        await self._mead_through_export("boil", reserve=0)

    async def test_mead_boil_missing_second_volume_keeps_plan(self) -> None:
        await self._mead_through_export("boil", reserve=0, incomplete=True)

    async def test_mead_partial_water_goal_exports_without_invented_profile(
        self,
    ) -> None:
        await self._mead_through_export("mix", reserve=0, full_water_profile=False)

    async def test_mead_boil_missing_post_dilution_volume_keeps_plan(self) -> None:
        await self._mead_through_export("boil", reserve=0, final_measurement=False)

    async def _mead_through_export(
        self,
        mode,
        *,
        reserve,
        incomplete=False,
        full_water_profile=True,
        final_measurement=True,
    ):
        unknown_output = incomplete or not final_measurement
        self.original["style"] = {
            "type": "mead",
            "style_guide": "BJCP Mead 2026",
            "category": "Traditional Mead",
            "category_number": 1,
            "style_letter": "A",
            "name": "Мёд с пасеки",
        }
        self.original["final_gravity"] = {"unit": "sg", "value": 1.030}
        self.original["type"] = "mead"
        self.original.pop("boil", None)
        self.original.pop("ibu_estimate", None)
        self.original["batch_size"] = {"unit": "l", "value": 20}
        ingredients = self.original["ingredients"]
        ingredients.pop("hop_additions", None)
        juice = {
            "name": "Apple juice" if mode == "mix" else "Grape juice",
            "type": "juice",
            "color": {"unit": "EBC", "value": 4},
            "amount": {"unit": "l", "value": 18},
            "yield": {"fine_grind": {"unit": "%", "value": 10}},
            "timing": {"use": "add_to_mash"},
        }
        ingredients["fermentable_additions"] = [
            juice,
            {
                "name": "Honey",
                "type": "honey",
                "color": {"unit": "EBC", "value": 6},
                "amount": {"unit": "kg", "value": 4},
                "yield": {"potential": {"unit": "sg", "value": 1.035}},
            },
        ]
        water = {
            "name": "Source water",
            "amount": {"unit": "l", "value": 4},
            **{
                ion: {"unit": "mg/l", "value": 25}
                for ion in (
                    "calcium",
                    "magnesium",
                    "sodium",
                    "chloride",
                    "sulfate",
                    "bicarbonate",
                )
            },
        }
        if full_water_profile:
            ingredients["water_additions"] = [water]
        else:
            ingredients.pop("water_additions", None)
        recipe_id = await self._import_plannable_recipe()
        recipe_fields = {"recipe_id": recipe_id}
        volumes = {
            "mash_water_volume": 0,
            "sparge_water_volume": 0,
            "sparge_water_reserve_volume": reserve,
        }
        mineralization = {}
        original_target = None
        if mode != "boil":
            original_target = (
                {"calcium": 0, "potassium": 0}
                if full_water_profile
                else {"calcium": 25}
            )
            targets = await self._command(
                "set_water_targets",
                recipe_id=recipe_id,
                expected_revision=1,
                values=original_target,
            )
            self.assertTrue(targets["success"], targets)
            recipe_fields["expected_recipe_revision"] = targets["result"]["revision"]
            if reserve:
                calculation = {"preferred_forms": []}
                preview = await self._batch_command(
                    "preview_draft_water_plan",
                    **recipe_fields,
                    **volumes,
                    calculation=calculation,
                )
                self.assertTrue(preview["success"], preview)
                mineralization["mineralization"] = {
                    "calculation": calculation,
                    "confirmation": preview["result"]["confirmation"],
                }
        created = await self._batch_command(
            "create",
            **recipe_fields,
            **volumes,
            **mineralization,
            planned_at="2026-07-12T21:30:00Z",
        )
        self.assertTrue(created["success"], created)
        batch_id = created["result"]["batch"]["id"]

        async def batch(command, **fields):
            response = await self._batch_command(command, batch_id=batch_id, **fields)
            self.assertTrue(response["success"], (command, response))
            return response["result"]

        planned = await batch("get")
        self._assert_dry_mead_style(planned)
        basis = {
            "expected_revision": planned["revision"],
            "expected_recipe_revision": planned["recipe_revision"],
        }
        self.assertEqual(planned["juice_base_status"], "confirmation_required")
        self.assertNotIn("extract_main_water_required", planned)
        self.assertFalse(
            {"recipe_type", "efficiency"}
            & {row["code"] for row in planned["diagnostics"]}
        )
        if mode != "boil":
            self.assertEqual(
                planned["water_plan_status"], "accepted" if reserve else "manual"
            )
        thermal = (
            {"duration_seconds": 900, "temperature_c": 72}
            if mode == "heat"
            else {"duration_seconds": 1200}
            if mode == "boil"
            else {}
        )
        confirmed = await batch("confirm_process", mode=mode, **basis, **thermal)
        basis["expected_revision"] = confirmed["revision"]
        blocked = await self._batch_command("start", batch_id=batch_id, **basis)
        self.assertEqual(blocked["error"]["code"], "liquid_base_required")
        self.assertEqual((await batch("get"))["revision"], confirmed["revision"])

        accepted = await batch(
            "confirm_process", mode=mode, liquid_base_confirmed=True, **basis, **thermal
        )
        self.assertNotIn("juice_base_status", await batch("get"))
        stale = await self._batch_command("start", batch_id=batch_id, **basis)
        self.assertEqual(stale["error"]["code"], "planning_conflict")
        basis["expected_revision"] = accepted["revision"]
        started = await batch(
            "start",
            **basis,
            instruments=["hydrometer_sg_20c", "refractometer_brix_atc_32"],
        )
        optical = next(
            row
            for row in started["batch"]["brew"]["instruments"]
            if row["principle"] == "refractometer"
        )
        self.assertEqual(optical["wcf"], 1.0)
        revision = started["revision"]
        self._assert_dry_mead_style(await batch("get"))

        async def execute(action, **values):
            nonlocal revision
            reply = await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], (action, reply))
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        await execute("prepare_brewery")
        await execute("prepare_instruments")
        await execute("start_mixing")
        state = await execute("register_portion", portion_name="A")
        portion_id = state["journal"][-1]["entries"][-1]["entry"]["id"]
        state = await execute("add_fermentable", recipe_addition_index="0")
        dose_id = state["journal"][-1]["entries"][-1]["entry"]["id"]
        corrected = await self._command(
            "correct_entry",
            namespace="brews",
            batch_id=batch_id,
            expected_revision=revision,
            entry_id=dose_id,
            values={"amount": 17},
        )
        self.assertTrue(corrected["success"], corrected)
        revision = (await batch("get"))["revision"]
        await execute("add_fermentable", recipe_addition_index="1")
        if mode == "heat":
            await execute("start_heating")
            await execute("finish_heating")
        elif mode == "boil":
            await execute("start_boil_heating")
            await execute("start_boil")
            await execute("finish_boil")
        await execute("prepare_fermenter")
        if mode == "boil":
            await execute("finish_to_transfer")
            state = await execute(
                "record_transfer",
                portion_id=portion_id,
                name="A",
                yeast_index="none",
                volume=12,
                temperature=20,
            )
            anchor = state["journal"][-1]["entries"][-1]["entry"]["id"]
            await execute(
                "add_top_up_water",
                portion_id=portion_id,
                volume=7,
                temperature=20,
            )
        else:
            await execute("finish_to_fermenter_preparation")
        await execute("confirm_og_basis", portion_id=portion_id, comparable=True)
        if final_measurement:
            await execute(
                "observe_wort", portion_id=portion_id, value=19, temperature=20
            )
        optical_only = mode == "heat"
        if optical_only:
            await execute(
                "measure_sample",
                portion_id=portion_id,
                hydrometer=1.061,
                hydrometer_temperature=20,
            )
        state = await execute(
            "measure_sample",
            portion_id=portion_id,
            refractometer=20,
            **(
                {}
                if optical_only
                else {"hydrometer": 1.061, "hydrometer_temperature": 20}
            ),
        )
        sample = state["journal"][-1]["entries"][-1]
        self.assertEqual(
            sample["entry"]["refractometer"]["value"], {"value": 20, "unit": "brix"}
        )
        self.assertAlmostEqual(
            sample["density"]["sg"],
            1.0829724347798502 if optical_only else 1.061,
            places=10,
        )
        if mode == "boil":
            await execute("record_transfer_yeast", entry_id=anchor, yeast_index="0")
        else:
            state = await execute(
                "record_fermenter_preparation",
                portion_id=portion_id,
                name="A",
                yeast_index="0",
            )
            anchor = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await self._record_second_export_portion(execute, incomplete)
        await execute("finish_brew")
        if not unknown_output:
            await self._assert_mead_fermentation_request(batch_id, anchor, optical_only)

        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        self.assertTrue(await brewery.async_setup_entry(self.hass, self.entry))
        self.client = self._connect(admin=False)
        completed = await batch("get")
        self.assertTrue(completed["completed_brew"])
        self._assert_dry_mead_style(completed)
        await self._assert_mead_report(batch_id, mode, optical_only, unknown_output)
        await self._assert_mead_exports(
            batch,
            mode,
            recipe_id,
            ingredients,
            original_target,
            unknown_output,
            water if full_water_profile else None,
        )

    def _assert_dry_mead_style(self, result):
        recipe = result.get("effective_recipe") or result["batch"]["brew"]["recipe"]
        self.assertEqual(recipe["beerjson"]["style"], self.original["style"])
        self.assertEqual(
            recipe["beerjson"]["final_gravity"], {"unit": "sg", "value": 1.030}
        )
        self.assertEqual(result["glass"], "mead_glass")
        self.assertEqual(
            result["bjcp_style"],
            {
                "family": "mead",
                "edition": 2026,
                "code": "M1A",
                "name": "Dry Mead",
                "name_ru": "Сухая медовуха",
            },
        )
        self.assertEqual(
            [row for row in result["diagnostics"] if row["code"] == "bjcp"],
            [
                {
                    "code": "bjcp",
                    "severity": "warning",
                    "ranges": [
                        {
                            "metric": "final_gravity",
                            "min": 0.99,
                            "max": 1.01,
                            "value": 1.030,
                            "unit": "sg",
                        }
                    ],
                }
            ],
        )

    async def _assert_mead_report(self, batch_id, mode, optical_only, unknown_output):
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertTrue(report["success"], report)
        self.assertEqual(
            report["result"]["volumes"]["final_output_l"],
            None if unknown_output else 19,
        )
        if not unknown_output:
            self.assertAlmostEqual(
                report["result"]["extract"]["fermenters_estimate"]["density"]["sg"],
                1.0829724347798502 if optical_only else 1.061,
                places=10,
            )
        if mode != "boil":
            self.assertEqual(report["result"]["volumes"]["total_water_l"], 0)

    async def _assert_mead_exports(
        self,
        batch,
        mode,
        recipe_id,
        ingredients,
        original_target,
        unknown_output,
        water,
    ):
        juice = ingredients["fermentable_additions"][0]
        exported = await batch("export")
        refined = await batch("create_recipe", name=f"Refined mead {mode}")
        if original_target is not None:
            self.assertEqual(
                refined["recipe"]["target_ions"]["values"], original_target
            )
        for beer in (
            import_recipe(exported["document"], 0, loader=DocumentLoader()),
            refined["recipe"]["beerjson"],
        ):
            self.assertEqual(
                beer["batch_size"], {"value": 20 if unknown_output else 19, "unit": "l"}
            )
            if unknown_output:
                self.assertIn("planned batch size retained", beer["notes"])
            [actual_juice, honey] = beer["ingredients"]["fermentable_additions"]
            self.assertEqual(
                actual_juice, {**juice, "amount": {"unit": "l", "value": 17}}
            )
            self.assertEqual(honey, ingredients["fermentable_additions"][1])
            if mode != "boil":
                if water is not None:
                    [profile] = beer["ingredients"]["water_additions"]
                    self.assertEqual(
                        profile, {**water, "amount": {"unit": "l", "value": 0}}
                    )
                else:
                    self.assertNotIn("water_additions", beer["ingredients"])
                    self.assertIn("Earlier amounts omitted", beer["notes"])
                reimport_id = await self._assert_imported_water(
                    beer, 0 if water is not None else None
                )
                reimported = (await self._command("get", recipe_id=reimport_id))[
                    "result"
                ]["recipe"]
                self.assertEqual(
                    reimported["beerjson"]["batch_size"], beer["batch_size"]
                )
                self.assertEqual(
                    reimported["beerjson"]["ingredients"]["fermentable_additions"][0],
                    actual_juice,
                )
        original = (await self._command("get", recipe_id=recipe_id))["result"]["recipe"]
        self.assertEqual(original["beerjson"]["ingredients"], ingredients)
        if original_target is not None:
            self.assertEqual(original["target_ions"]["values"], original_target)

    async def _assert_mead_fermentation_request(self, batch_id, anchor, optical_only):
        flow = AsyncMock(return_value={"type": FlowResultType.FORM, "flow_id": "mead"})
        entries = self.hass.config_entries
        entries.flow = SimpleNamespace(
            async_init=flow, async_progress_by_handler=Mock(return_value=[])
        )
        entries.async_entry_for_domain_unique_id = Mock(return_value=None)

        async def send(action):
            reply = await self._command(
                "fermentation",
                namespace="brews",
                batch_id=batch_id,
                entry_id=anchor,
                action=action,
            )
            self.assertTrue(reply["success"], reply)
            return reply["result"]

        with patch(
            "custom_components.brewery.adapters.fermentation.async_get_integration",
            return_value=SimpleNamespace(config_flow=True),
        ):
            opened = await send("open")
            self.assertEqual(opened["flow_id"], "mead")
            data = flow.call_args.kwargs["data"]
            gravity_fields = {"initial_sg", "initial_refractometer", "wcf"}
            self.assertEqual(
                {key: data[key] for key in gravity_fields & data.keys()},
                {
                    "initial_sg": 1.083 if optical_only else 1.061,
                    "initial_refractometer": 20,
                    "wcf": 1.0,
                },
            )
            identity = data["batch_id"]
            entries.flow.async_progress_by_handler.return_value = [opened]
            flow.return_value = {
                "type": FlowResultType.ABORT,
                "reason": "already_in_progress",
                "description_placeholders": {"active_flow_id": "mead"},
            }
            with patch(
                "custom_components.brewery.adapters.fermentation._proposals",
                side_effect=AssertionError("Replaced pinned measurement"),
            ):
                self.assertEqual(await send("open"), opened)
                self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})
                entries.flow.async_progress_by_handler.return_value = []
                entries.async_entry_for_domain_unique_id.return_value = SimpleNamespace(
                    entry_id="recovered-mead", title="Mead"
                )
                flow.return_value = {
                    "type": FlowResultType.ABORT,
                    "reason": "already_created",
                    "description_placeholders": {
                        "batch_id": identity,
                        "entry_id": "recovered-mead",
                    },
                }
                recovered = await send("recover")
                self.assertEqual(recovered["status"], "linked")
                self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})

    async def test_extract_mix_start_through_export_and_recipe_creation(self) -> None:
        await self._extract_through_export("mix")

    async def test_extract_heat_start_through_export_and_recipe_creation(self) -> None:
        await self._extract_through_export("heat")

    async def test_extract_boil_start_through_export_and_recipe_creation(self) -> None:
        await self._extract_through_export("boil")

    async def test_extract_incomplete_second_fermenter_keeps_export_plan(self) -> None:
        await self._extract_through_export("boil", incomplete=True)

    async def test_extract_start_requires_positive_main_water_in_each_mode(
        self,
    ) -> None:
        for mode in ("boil", "heat", "mix"):
            with self.subTest(mode=mode):
                await self._check_extract_main_water(mode)

    async def _check_extract_main_water(self, mode: str) -> None:
        self._extract_ingredients(mode)
        self.original["name"] = f"Water requirement {mode}"
        self.original["ingredients"].pop("water_additions", None)
        recipe_id = await self._import_plannable_recipe()
        form = await self._batch_command("create_form", recipe_id=recipe_id)
        self.assertTrue(form["success"], form)
        self.assertNotIn("mash_water_volume", form["result"]["form"]["data"])

        created = await self._batch_command(
            "create",
            recipe_id=recipe_id,
            planned_at="2026-07-12T21:30:00Z",
            mash_water_volume=0,
            sparge_water_volume=7,
            sparge_water_reserve_volume=2,
        )
        self.assertTrue(created["success"], created)
        batch_id = created["result"]["batch"]["id"]

        async def read():
            reply = await self._batch_command("get", batch_id=batch_id)
            self.assertTrue(reply["success"], reply)
            return reply["result"]

        def basis(plan):
            return {
                "batch_id": batch_id,
                "expected_revision": plan["revision"],
                "expected_recipe_revision": plan["recipe_revision"],
            }

        plan = await read()
        confirmed = await self._batch_command(
            "confirm_process",
            **basis(plan),
            mode=mode,
            **(
                {"duration_seconds": 900, "temperature_c": 72} if mode == "heat" else {}
            ),
        )
        self.assertTrue(confirmed["success"], confirmed)
        blocked = await read()
        self.assertEqual(
            blocked["process_selection"], {"status": "ready", "mode": mode}
        )
        self.assertTrue(blocked["extract_main_water_required"])
        rejected = await self._batch_command("start", **basis(blocked))
        self.assertEqual(rejected["error"]["code"], "extract_main_water_required")
        self.assertEqual((await read())["batch"], blocked["batch"])

        updated = await self._batch_command(
            "set_water_volumes",
            **basis(blocked),
            mash_water_volume=10,
            sparge_water_volume=7,
            sparge_water_reserve_volume=2,
        )
        self.assertTrue(updated["success"], updated)
        allowed = await read()
        self.assertNotIn("extract_main_water_required", allowed)
        started = await self._batch_command("start", **basis(allowed))
        self.assertTrue(started["success"], started)
        for field, liters in (("mash_water_volume", 10), ("sparge_water_volume", 7)):
            self.assertEqual(
                started["result"]["batch"]["water_plan"][field]["volume"],
                {"value": liters, "unit": "l"},
            )

    def _extract_ingredients(self, mode: str) -> list[dict]:
        self.original["type"] = "extract"
        if mode == "boil":
            self.original["boil"] = {"boil_time": {"unit": "min", "value": 20}}
        else:
            self.original.pop("boil", None)
        self.original["batch_size"] = {"unit": "l", "value": 20}
        dry = mode == "heat"
        extract = {
            "name": "Dry extract"
            if dry
            else "Pre-hopped liquid extract"
            if mode == "mix"
            else "Liquid extract",
            "type": "dry extract" if dry else "extract",
            "color": {"unit": "EBC", "value": 10},
            "amount": {"unit": "kg" if dry else "l", "value": 2.8 if dry else 18},
            "yield": {"fine_grind": {"unit": "%", "value": 75}},
            **(
                {"timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 5}}}
                if mode == "boil"
                else {}
            ),
        }
        fermentables = [extract]
        if dry:
            fermentables.append(
                {
                    "name": "Caramel malt",
                    "type": "grain",
                    "color": {"unit": "EBC", "value": 100},
                    "amount": {"unit": "kg", "value": 0.4},
                    "yield": {"fine_grind": {"unit": "%", "value": 75}},
                }
            )
        self.original["ingredients"]["fermentable_additions"] = fermentables
        if mode == "boil":
            self.original["ingredients"]["hop_additions"] = [
                {
                    "name": "Cascade",
                    "alpha_acid": {"unit": "%", "value": 6},
                    "amount": {"unit": "g", "value": 20},
                    "timing": {
                        "use": "add_to_boil",
                        "time": {"unit": "min", "value": 5},
                    },
                }
            ]
        else:
            self.original["ingredients"].pop("hop_additions", None)
        return fermentables

    async def _pin_export_water_fixture(self, batch_id: str, mode: str) -> None:
        # Seed the accepted chemistry independently of the mineralization solver.
        def pin(store: DocumentStore) -> None:
            with store.transaction():
                current = store.read("batch", batch_id)
                assert current is not None
                batch = current.payload
                batch["brew"]["recipe"]["target_ions"] = {
                    "unit": "mg/l",
                    "values": {"calcium": 25, "potassium": 0},
                }
                batch["water_plan"].update(
                    salt_additions={},
                    salt_additions_basis="a" * 64,
                    calculated_profiles_mg_l={
                        "mash": {
                            "calcium": 27,
                            "magnesium": 0,
                            "sodium": 0,
                            "chloride": 48,
                            "sulfate": 0,
                            "bicarbonate": 0,
                        }
                    },
                )
                if mode in {"heat", "partial"}:
                    profiles = batch["water_plan"]["calculated_profiles_mg_l"]
                    profiles["sparge"] = {
                        **profiles["mash"],
                        "calcium": 35,
                        "potassium": 0,
                    }
                    if mode == "partial":
                        del profiles["sparge"]["chloride"]
                store.update(
                    "batch",
                    batch_id,
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=current.revision,
                )

        await self.hass.data[STORAGE].async_run(pin)

    async def _extract_through_export(
        self, mode: str, *, incomplete: bool = False
    ) -> None:
        dry = mode == "heat"
        fermentables = self._extract_ingredients(mode)
        water = {
            "name": "Source water",
            "amount": {"unit": "l", "value": 4},
            **{
                ion: {"unit": "mg/l", "value": 25}
                for ion in (
                    "calcium",
                    "magnesium",
                    "sodium",
                    "chloride",
                    "sulfate",
                    "bicarbonate",
                )
            },
        }
        self.original["ingredients"]["water_additions"] = [water]
        self.original.pop("ibu_estimate", None)
        recipe_id = await self._import_plannable_recipe()
        created = await self._batch_command(
            "create",
            recipe_id=recipe_id,
            planned_at="2026-07-12T21:30:00Z",
            mash_water_volume=10,
            sparge_water_volume=7 if mode == "boil" else 0,
            sparge_water_reserve_volume=2,
        )
        self.assertTrue(created["success"], created)
        batch_id = created["result"]["batch"]["id"]

        async def batch(command, **fields):
            response = await self._batch_command(command, batch_id=batch_id, **fields)
            self.assertTrue(response["success"], response)
            return response["result"]

        planned = await batch("get")
        basis = {
            "expected_revision": planned["revision"],
            "expected_recipe_revision": planned["recipe_revision"],
        }
        if mode == "boil":
            self.assertEqual(
                planned["process_selection"], {"status": "ready", "mode": "boil"}
            )
            confirmed = planned
            forecast = await batch(
                "preview_hop_calculation",
                **basis,
                package_revisions={},
                additions=[
                    {
                        "recipe_addition_index": 0,
                        "variety": "Cascade",
                        "grams": 20,
                        "in_correction_group": True,
                    }
                ],
            )
            self.assertEqual(forecast["current"], {"status": "outside_model"})
        else:
            self.assertNotIn("start_form", planned)
            thermal = (
                {"duration_seconds": 900, "temperature_c": 72} if mode == "heat" else {}
            )
            confirmed = await batch("confirm_process", mode=mode, **basis, **thermal)
            obsolete = await self._batch_command(
                "confirm_process", batch_id=batch_id, mode=mode, **basis, **thermal
            )
            self.assertEqual(obsolete["error"]["code"], "planning_conflict")
        planned_export = await batch("export")
        planned_beer = import_recipe(
            planned_export["document"], 0, loader=DocumentLoader()
        )
        self.assertEqual(planned_beer["batch_size"], {"value": 20, "unit": "l"})
        self.assertEqual(
            planned_beer["ingredients"]["water_additions"][0]["amount"],
            {"value": 17 if mode == "boil" else 10, "unit": "l"},
        )
        started = await batch(
            "start",
            expected_revision=confirmed["revision"],
            expected_recipe_revision=planned["recipe_revision"],
            instruments=["hydrometer_sg_20c", "refractometer_brix_atc_32"],
        )
        optical = next(
            row
            for row in started["batch"]["brew"]["instruments"]
            if row["principle"] == "refractometer"
        )
        self.assertEqual(optical["wcf"], 1.04)
        revision = started["revision"]

        async def execute(action, **values):
            nonlocal revision
            reply = await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], (action, reply))
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        if dry:
            await execute("prepare_grain")
        await execute("prepare_brewery")
        await execute("prepare_instruments")
        await execute("start_mixing")
        state = await execute("register_portion", portion_name="A")
        portion_id = state["journal"][-1]["entries"][-1]["entry"]["id"]
        for _ in range(4 if incomplete else 5):
            await execute("add_main_water")
        if dry:
            await execute(
                "clarify_steeping",
                ingredient_index="1",
                suitable=True,
                temperature_c=68,
                duration_seconds=900,
            )
            await execute("record_steeping", ingredient_index="1")
        if mode == "boil":
            await execute("start_boil_heating")
            await execute("start_boil")
            await execute("add_hop", recipe_addition_index="0")
        state = await execute("add_fermentable", recipe_addition_index="0")
        dose_id = state["journal"][-1]["entries"][-1]["entry"]["id"]
        correction = await self._command(
            "correct_entry",
            namespace="brews",
            batch_id=batch_id,
            expected_revision=revision,
            entry_id=dose_id,
            values={"amount": 2.7 if dry else 17},
        )
        self.assertTrue(correction["success"], correction)
        revision = (await batch("get"))["revision"]
        if mode == "heat":
            await execute("start_heating")
            await execute("finish_heating")
        elif mode == "boil":
            await execute("finish_boil")
        await execute("prepare_fermenter")
        if mode == "boil":
            await execute("finish_to_transfer")
            state = await execute(
                "record_transfer",
                portion_id=portion_id,
                name="A",
                yeast_index="none",
                volume=12,
                temperature=20,
            )
            anchor = state["journal"][-1]["entries"][-1]["entry"]["id"]
            await execute(
                "add_top_up_water", portion_id=portion_id, volume=7, temperature=20
            )
            await execute("confirm_og_basis", portion_id=portion_id, comparable=True)
            await execute(
                "observe_wort", portion_id=portion_id, value=19, temperature=20
            )
            await execute(
                "measure_sample",
                portion_id=portion_id,
                hydrometer=1.061,
                hydrometer_temperature=20,
            )
            await execute("record_transfer_yeast", entry_id=anchor, yeast_index="0")
        else:
            await execute("finish_to_fermenter_preparation")
            await execute("confirm_og_basis", portion_id=portion_id, comparable=True)
            if mode == "mix":
                await execute(
                    "observe_wort", portion_id=portion_id, value=20, temperature=20
                )
                corrected = await execute(
                    "add_gravity_ingredient",
                    portion_id=portion_id,
                    name="Correction sugar",
                    amount=250,
                )
                fact = corrected["journal"][-1]["entries"][-1]["entry"]
                self.assertEqual(fact["type"], "gravity_ingredient_added")
            elif dry:
                await execute(
                    "add_top_up_water",
                    portion_id=portion_id,
                    volume=1,
                    temperature=20,
                    from_reserve=True,
                )
                await execute(
                    "confirm_og_basis", portion_id=portion_id, comparable=True
                )
            await execute(
                "observe_wort", portion_id=portion_id, value=19, temperature=20
            )
            await execute(
                "measure_sample",
                portion_id=portion_id,
                hydrometer=1.061,
                hydrometer_temperature=20,
            )
            await execute(
                "record_fermenter_preparation",
                portion_id=portion_id,
                name="A",
                yeast_index="0",
            )
        await self._record_second_export_portion(execute, incomplete)
        await execute("finish_brew")

        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        self.assertTrue(await brewery.async_setup_entry(self.hass, self.entry))
        self.client = self._connect(admin=False)
        await self._assert_extract_exports(
            batch, batch_id, mode, len(fermentables), incomplete
        )
        original = (await self._command("get", recipe_id=recipe_id))["result"]["recipe"]
        self.assertEqual(
            original["beerjson"]["ingredients"]["fermentable_additions"], fermentables
        )
        self.assertEqual(
            original["beerjson"]["ingredients"]["water_additions"], [water]
        )

    async def _assert_extract_exports(
        self, batch, batch_id, mode, fermentable_count, incomplete
    ):
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertTrue(report["success"], report)
        if incomplete:
            self.assertIsNone(report["result"]["volumes"]["final_output_l"])
            self.assertIsNone(report["result"]["volumes"]["total_water_l"])
            exported = await batch("export")
            created = await batch("create_recipe", name="Incomplete extract")
            for output in (
                import_recipe(exported["document"], 0, loader=DocumentLoader()),
                created["recipe"]["beerjson"],
            ):
                self.assertEqual(output["batch_size"], {"value": 20, "unit": "l"})
                self.assertIn("planned batch size retained", output["notes"])
                self.assertIn("Complete added-water facts unavailable", output["notes"])
                self.assertEqual(
                    output["ingredients"]["water_additions"][0]["amount"],
                    {"value": 17, "unit": "l"},
                )
                await self._assert_imported_water(output, 17)
            return
        self.assertEqual(report["result"]["volumes"]["final_output_l"], 19)
        self.assertEqual(
            report["result"]["extract"]["fermenters_estimate"]["density"]["sg"], 1.061
        )
        self.assertEqual(
            report["result"]["volumes"]["total_water_l"],
            {"boil": 17, "heat": 11, "mix": 10}[mode],
        )
        await self._pin_export_water_fixture(batch_id, mode)
        exported = await batch("export")
        beer = import_recipe(exported["document"], 0, loader=DocumentLoader())
        created = await batch("create_recipe", name="Refined extract")
        for result in (beer, created["recipe"]["beerjson"]):
            self.assertEqual(result["batch_size"], {"value": 19, "unit": "l"})
            self.assertEqual(result["original_gravity"], {"value": 1.061, "unit": "sg"})
            self.assertEqual(
                result["ingredients"]["fermentable_additions"][0]["amount"],
                {
                    "value": 2.7 if mode == "heat" else 17,
                    "unit": "kg" if mode == "heat" else "l",
                },
            )
            self.assertNotIn("ibu_estimate", result)
            self.assertEqual(
                len(result["ingredients"]["fermentable_additions"]), fermentable_count
            )
        self._assert_extract_export_water(mode, beer, created)
        await self._assert_imported_water(
            created["recipe"]["beerjson"], {"mix": 10, "heat": 11, "boil": None}[mode]
        )
        if mode == "heat":
            await self._pin_export_water_fixture(batch_id, "partial")
            partial = await batch("export")
            refined = await batch("create_recipe", name="Partial chemistry")
            for output in (
                import_recipe(partial["document"], 0, loader=DocumentLoader()),
                refined["recipe"]["beerjson"],
            ):
                [main] = output["ingredients"]["water_additions"]
                self.assertEqual(main["calcium"]["value"], 27)
                self.assertNotIn("amount", main)
                self.assertIn("Used water composition is incomplete", output["notes"])
                await self._assert_imported_water(output, None)
        await self._assert_extract_reimport(mode, beer)

    async def _record_second_export_portion(self, execute, incomplete: bool) -> None:
        if not incomplete:
            return
        state = await execute("register_portion", portion_name="B")
        portion_id = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute(
            "record_transfer", portion_id=portion_id, name="B", yeast_index="0"
        )

    async def _assert_extract_reimport(self, mode, beer) -> None:
        await self._assert_imported_water(
            beer, {"mix": 10, "heat": 11, "boil": None}[mode]
        )
        if mode == "boil":
            self.assertGreater(beer["boil"]["boil_time"]["value"], 0)
        elif mode == "heat":
            self.assertIn("Planned heat temperature: 72 °C", beer["notes"])

    async def _assert_imported_water(self, beer, liters):
        imported = await self._command(
            "import",
            document=self._document({**beer, "name": beer["name"] + " reimport"}),
            position=0,
        )
        self.assertTrue(imported["success"], imported)
        recipe_id = imported["result"]["recipe"]["id"]
        replan = await self._batch_command("create_form", recipe_id=recipe_id)
        self.assertTrue(replan["success"], replan)
        form = replan["result"]["form"]
        self.assertEqual(form["data"].get("mash_water_volume"), liters)
        self.assertEqual(
            "scale_recipe" in {field["name"] for field in form["schema"]},
            liters is not None and liters > 0,
        )
        return recipe_id

    def _assert_extract_export_water(self, mode, beer, created) -> None:
        for recipe in (beer, created["recipe"]["beerjson"]):
            waters = recipe["ingredients"]["water_additions"]
            if mode == "boil":
                [water] = waters
                self.assertNotIn("amount", water)
                self.assertEqual(water["name"], "Main water")
                self.assertEqual(water["calcium"]["value"], 27)
                self.assertIn("Used water composition is incomplete", recipe["notes"])
                continue
            main, *secondary = waters
            self.assertEqual(main["amount"], {"value": 10, "unit": "l"})
            self.assertEqual(main["calcium"], {"value": 27, "unit": "mg/l"})
            self.assertNotIn("potassium", main)
            if mode == "heat":
                [reserve] = secondary
                self.assertEqual(reserve["amount"], {"value": 1, "unit": "l"})
                self.assertEqual(reserve["calcium"]["value"], 35)
                self.assertEqual(reserve["potassium"]["value"], 0)
                self.assertIn("Shared recipe targets retained", recipe["notes"])
            else:
                self.assertEqual(secondary, [])
        if mode != "boil":
            target = created["recipe"]["target_ions"]["values"]
            if mode == "mix":
                self.assertEqual(target["calcium"], 27)
                self.assertNotIn("potassium", target)
            else:
                self.assertEqual(target, {"calcium": 25, "potassium": 0})

    async def test_historical_extract_zero_water_uses_both_exports(self) -> None:
        for reserve, complete in ((0, True), (2, True), (2, False)):
            with self.subTest(reserve=reserve, complete=complete):
                await self._check_historical_extract_zero(reserve, complete)

    async def _check_historical_extract_zero(self, reserve, complete):
        batch = completed_brew_batch()
        batch_id = batch["id"] = f"zero-{reserve}-{complete}"
        brew = batch["brew"]
        brew["process"] = json.loads(
            (DATA / "processes" / "brewing" / "mix.json").read_text()
        )
        beer = brew["recipe"]["beerjson"]
        beer["type"] = "extract"
        ions = dict.fromkeys(
            ("calcium", "magnesium", "sodium", "chloride", "sulfate", "bicarbonate"), 25
        )
        brew["recipe"]["target_ions"] = {
            "unit": "mg/l",
            "values": ions if complete else {"calcium": 25},
        }
        ingredients = beer["ingredients"]
        ingredients.pop("water_additions", None)
        if complete:
            ingredients["water_additions"] = [
                {
                    "name": "Source water",
                    "amount": {"unit": "l", "value": 4},
                    **{
                        ion: {"unit": "mg/l", "value": value}
                        for ion, value in ions.items()
                    },
                }
            ]
        batch["water_plan"] = {
            "mash_water_volume": tempered_volume_at(0, 20),
            "sparge_water_volume": tempered_volume_at(0, 20),
            "sparge_water_reserve_volume": tempered_volume_at(reserve, 20),
        }
        brew["journal"] = [
            journal_entry(1, "preparation", "transition", id="mix", to="mixing"),
            journal_entry(
                2, "mixing", "transition", id="prepare", to="prepare_in_fermenter"
            ),
            journal_entry(
                3, "prepare_in_fermenter", "transition", id="done", to="completed"
            ),
        ]

        def insert(store):
            with store.transaction():
                store.insert("batch", batch_id, batch, summary=batch_summary(batch))

        await self.hass.data[STORAGE].async_run(insert)
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertTrue(report["success"], report)
        self.assertEqual(report["result"]["volumes"]["total_water_l"], 0)
        exported = await self._batch_command("export", batch_id=batch_id)
        created = await self._batch_command(
            "create_recipe", batch_id=batch_id, name=f"Refined {batch_id}"
        )
        self.assertTrue(exported["success"], exported)
        self.assertTrue(created["success"], created)
        self.assertEqual(
            created["result"]["recipe"]["target_ions"], brew["recipe"]["target_ions"]
        )
        for output in (
            import_recipe(exported["result"]["document"], 0, loader=DocumentLoader()),
            created["result"]["recipe"]["beerjson"],
        ):
            if complete:
                [profile] = output["ingredients"]["water_additions"]
                self.assertEqual(profile["amount"], {"unit": "l", "value": 0})
                self.assertEqual({ion: profile[ion]["value"] for ion in ions}, ions)
            else:
                self.assertNotIn("water_additions", output["ingredients"])
            output["name"] = f"{output['name']} {batch_id}"
            await self._assert_imported_water(output, 0 if complete else None)
        stored = await self.hass.data[STORAGE].async_run(
            lambda store: store.read("batch", batch_id)
        )
        self.assertEqual(stored.payload["brew"]["recipe"]["beerjson"], beer)

    async def test_extract_planned_process_export_and_preparation_follow_current_revision(
        self,
    ) -> None:
        self._extract_ingredients("mix")
        author_ibu = {"method": "Other", "value": {"value": 20, "unit": "IBUs"}}
        self.original["ibu_estimate"] = author_ibu
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2026-07-12T21:30:00Z")

        async def batch(command, **fields):
            response = await self._batch_command(command, batch_id=batch_id, **fields)
            self.assertTrue(response["success"], response)
            return response["result"]

        async def confirm(mode, **parameters):
            plan = await batch("get")
            await batch(
                "confirm_process",
                mode=mode,
                **parameters,
                expected_revision=plan["revision"],
                expected_recipe_revision=plan["recipe_revision"],
            )
            return await batch("get")

        async def beer():
            return import_recipe(
                (await batch("export"))["document"], 0, loader=DocumentLoader()
            )

        async def import_plan(output, name):
            response = await self._command(
                "import",
                document=self._document({**output, "name": name}),
                position=0,
            )
            self.assertTrue(response["success"], response)
            return response["result"]["recipe"]["id"]

        heat = {"temperature_c": 72, "duration_seconds": 900}
        plan = await confirm("heat", **heat)
        await batch(
            "patch_cooling",
            expected_revision=plan["revision"],
            changes={"chiller_type": "immersion", "use_prechiller": True},
        )
        ice = "freeze_prechiller_ice"
        self.assertEqual(
            [task["kind"] for task in (await batch("get"))["preparation_tasks"]].count(
                ice
            ),
            1,
        )
        self.assertIn("Planned heat temperature: 72 °C", (await beer())["notes"])
        heat_output = await beer()
        self.assertIn("Planned heat duration: 900 s", heat_output["notes"])
        self.assertNotIn("boil", heat_output)
        heat_id = await import_plan(heat_output, "Reimported heat plan")
        original_id = batch_id
        batch_id = await self._create_batch_id(heat_id, "2026-07-14T20:30:00Z")
        self.assertEqual(
            (await batch("get"))["process_selection"]["status"], "confirmation_required"
        )
        self.assertEqual(
            (await confirm("heat", **heat))["process_selection"],
            {"status": "ready", "mode": "heat"},
        )
        batch_id = original_id
        mix = await confirm("mix")
        self.assertNotIn(ice, {task["kind"] for task in mix["preparation_tasks"]})
        refused = await self._batch_command(
            "send_preparation",
            batch_id=batch_id,
            selected=[ice],
            expected_revision=mix["revision"],
            expected_recipe_revision=mix["recipe_revision"],
        )
        self.assertFalse(refused["success"], refused)
        self.assertNotIn("Prechiller:", (await beer())["notes"])
        self.client = self._connect(admin=False)
        plan = await confirm("heat", **heat)
        self.assertEqual(
            [task["kind"] for task in plan["preparation_tasks"]].count(ice), 1
        )

        plan = await confirm("boil", duration_seconds=1200)
        self.assertEqual(
            (await beer())["boil"]["boil_time"], {"value": 1200, "unit": "sec"}
        )
        self.assertEqual((await beer())["ibu_estimate"], author_ibu)
        self.assertIn("author estimate retained", (await beer())["notes"])
        boil_id = await import_plan(await beer(), "Reimported boil plan")
        pending_id = batch_id
        batch_id = await self._create_batch_id(boil_id, "2026-07-14T22:30:00Z")
        self.assertEqual(
            (await batch("get"))["process_selection"],
            {"status": "ready", "mode": "boil"},
        )
        author_plan = await confirm("boil", duration_seconds=600)
        authored = await beer()
        self.assertEqual(authored["boil"]["boil_time"], {"value": 1200, "unit": "sec"})
        self.assertNotIn("Planned boil duration: 600 s", authored["notes"])
        pinned_author = await batch(
            "start",
            expected_revision=author_plan["revision"],
            expected_recipe_revision=author_plan["recipe_revision"],
        )
        self.assertEqual(
            pinned_author["batch"]["brew"]["recipe"]["beerjson"]["boil"]["boil_time"],
            {"value": 1200, "unit": "sec"},
        )
        batch_id = pending_id
        pending_id = batch_id
        batch_id = await self._create_batch_id(recipe_id, "2026-07-14T21:30:00Z")
        scoped = await confirm("boil", duration_seconds=1200)
        started = await batch(
            "start",
            expected_revision=scoped["revision"],
            expected_recipe_revision=scoped["recipe_revision"],
        )
        self.assertEqual(
            (await beer())["boil"]["boil_time"], {"value": 1200, "unit": "sec"}
        )
        cancelled = await self._execute_brew(
            batch_id,
            "cancel_brew",
            expected_revision=started["revision"],
            confirm_skips=True,
            values={},
        )
        self.assertTrue(cancelled["success"], cancelled)
        self.assertEqual(
            (await beer())["boil"]["boil_time"], {"value": 1200, "unit": "sec"}
        )
        cancelled_id = batch_id
        batch_id = pending_id
        changed = await self._command(
            "set_water_targets",
            recipe_id=recipe_id,
            expected_revision=plan["recipe_revision"],
            values={"calcium": 25},
        )
        self.assertTrue(changed["success"], changed)
        self.assertNotIn("boil", await beer())
        newer = {**self.original, "boil": {"boil_time": {"value": 1800, "unit": "sec"}}}
        replaced = await self._command(
            "reimport",
            recipe_id=recipe_id,
            document=self._document(newer),
            position=0,
            expected_revision=changed["result"]["revision"],
        )
        self.assertTrue(replaced["success"], replaced)
        batch_id = cancelled_id
        self.assertEqual(
            (await beer())["boil"]["boil_time"], {"value": 1200, "unit": "sec"}
        )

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
            reply = await self._execute_brew(
                batch_id,
                action,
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

    async def test_brew_report_reads_current_revision_and_recomputes_after_edit(
        self,
    ) -> None:
        started_brew = await self._start_brew_for_ws()
        batch_id, revision = started_brew["batch"]["id"], started_brew["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        validator = stock_validators()["websocket.json"]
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
                await self._execute_brew(
                    batch_id,
                    action,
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

    async def test_factual_ibu_command_uses_brewer_access_stage_and_cas(self) -> None:
        started_brew = await self._start_brew_for_ws()
        self.client = self._connect(admin=False)
        self.assertFalse(self.client.user.is_admin)
        unavailable = await self._command(
            "calculate_factual_ibu",
            namespace="brews",
            batch_id=started_brew["batch"]["id"],
            expected_revision=started_brew["revision"],
        )
        self.assertEqual(
            unavailable["result"],
            {"outcome": "unavailable", "reason": "brew_not_completed"},
        )

        batch = completed_brew_batch()
        batch["brew"]["recipe"]["beerjson"]["ingredients"]["hop_additions"] = []
        batch["brew"]["journal"] = [
            entry
            for entry in batch["brew"]["journal"]
            if entry["type"] != "top_up_water_added"
        ]

        author = {"method": "Tinseth", "value": {"unit": "IBUs", "value": 27}}
        batch["brew"]["recipe"]["beerjson"]["ibu_estimate"] = author

        def insert(store: DocumentStore) -> None:
            with store.transaction():
                store.insert("batch", batch["id"], batch, summary=batch_summary(batch))

        await self.hass.data[STORAGE].async_run(insert)
        fields = {"batch_id": batch["id"], "expected_revision": 1}
        sent = AsyncMock()
        unauthenticated = AuthPhase(Mock(), self.hass, Mock(), Mock(), Mock(), sent)
        with self.assertRaises(Disconnect):
            await unauthenticated.async_handle(
                {
                    "id": 1,
                    "type": "brewery/brews/calculate_factual_ibu",
                    **fields,
                }
            )
        self.assertEqual(json.loads(sent.await_args.args[0])["type"], "auth_invalid")

        async def report():
            response = await self._command(
                "report", namespace="brews", batch_id=batch["id"]
            )
            report = response["result"]
            validator = stock_validators()["websocket.json"]
            validator.evolve(
                schema={**validator.schema, "$ref": "#/$defs/BrewReport"}
            ).validate(report)
            return report

        async def export():
            response = await self._batch_command("export", batch_id=batch["id"])
            document = response["result"]["document"]
            recipe = import_recipe(document, 0, loader=DocumentLoader())
            return document, recipe

        _, legacy = await export()
        self.assertEqual(legacy["ibu_estimate"], author)
        self.assertIn("no saved factual forecast", legacy["notes"])

        before = await report()
        self.assertEqual(before["revision"], 1)
        self.assertEqual(before["factual_ibu"]["calculation"], {"action": "first"})
        applied = await self._command(
            "calculate_factual_ibu", namespace="brews", **fields
        )
        self.assertEqual(applied["result"]["outcome"], "applied")
        stale = await self._command(
            "calculate_factual_ibu", namespace="brews", **fields
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        after = await report()
        self.assertEqual(after["revision"], 2)
        self.assertEqual(after["factual_ibu"]["actual"]["status"], "complete")
        self.assertEqual(
            after["factual_ibu"]["calculation"],
            {
                "action": None,
                "reason": "already_calculated",
            },
        )

        with patch(
            "custom_components.brewery.documents.factual_ibu.prepare_hot_kinetics",
            side_effect=AssertionError("export must use the archive"),
        ) as kinetics:
            document, recipe = await export()
            self.assertEqual((await export())[0], document)
            result = await self._batch_command(
                "create_recipe", batch_id=batch["id"], name="Factual IBU"
            )
            kinetics.assert_not_called()
        self.assertEqual(
            result["result"]["recipe"]["beerjson"], {**recipe, "name": "Factual IBU"}
        )
        self.assertEqual(
            recipe["ibu_estimate"],
            {
                "method": "Other",
                "value": {
                    "unit": "IBUs",
                    "value": after["factual_ibu"]["actual"]["ibu_42"],
                },
            },
        )
        self.assertIn("from recorded brew facts (smph-1, day 42)", recipe["notes"])
        final = await report()
        self.assertEqual(final["revision"], after["revision"])
        self.assertEqual(final["factual_ibu"], after["factual_ibu"])
