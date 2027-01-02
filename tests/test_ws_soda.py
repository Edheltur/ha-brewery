"""Exercise the soda workflow using registered Home Assistant WebSocket commands."""

import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock, patch

from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from test_ws_forced_co2 import CLOSED
from ws_support import WebSocketTestCase

from custom_components.brewery.documents.recipe_catalog import RecipeCatalog

_FIXTURE = Path(__file__).with_name("fixtures") / "rokada-soda.beerjson.json"


class SodaWebSocketTest(WebSocketTestCase):
    async def _forced_command(self, batch_id, session_id, revision, command, **payload):
        reply = await self._command(
            "execute",
            namespace="carbonation",
            batch_id=batch_id,
            session_id=session_id,
            expected_revision=revision,
            command=command,
            payload=payload,
            confirm_skips=False,
        )
        self.assertTrue(reply["success"], reply)
        return reply["result"]

    async def _finish_forced(self, batch_id, revision, row):
        session_id = row["id"]
        connected = await self._forced_command(
            batch_id, session_id, revision, "connect"
        )
        checking = await self._forced_command(
            batch_id, session_id, connected["revision"], "check"
        )
        (current,) = checking["batch"]["carbonations"]
        pressure = {
            "id": "final-pressure",
            "kind": "pressure_reading",
            "pressure_bar": 1,
            "temperature_c": 4,
            "at": checking["forced_processes"][session_id]["entered_at"],
        }
        reading = await self._command(
            "save",
            namespace="carbonation",
            batch_id=batch_id,
            session_id=session_id,
            expected_revision=checking["revision"],
            session={**current, "facts": [*current.get("facts", ()), pressure]},
        )
        self.assertTrue(reading["success"], reading)
        return await self._forced_command(
            batch_id,
            session_id,
            reading["result"]["revision"],
            "finish",
            co2_fraction=row["final_measurements"]["co2_fraction"],
        )

    async def test_glass_projection_from_create_form_to_pinned_recipe(self):
        fixture = _FIXTURE.with_name("apple-schorle.beerjson.json")
        document = json.loads(await asyncio.to_thread(fixture.read_text))
        (source,) = document["beerjson"]["recipes"]
        source["name"] = "Pear schorle"
        source["ingredients"]["fermentable_additions"][0]["name"] = "Pear juice"
        source["ingredients"].pop("water_additions")
        imported = await self._command(
            "import", document=json.dumps(document), position=0
        )
        self.assertTrue(imported["success"], imported)
        recipe_id = imported["result"]["recipe"]["id"]

        def assert_schorle(result):
            self.assertEqual(result["glass"], "highball")
            self.assertIs(result["carbonated"], True)

        detail = (await self._command("get", recipe_id=recipe_id))["result"]
        assert_schorle(detail)
        [entry] = (await self._command("list"))["result"]
        assert_schorle(entry)
        self.assertNotIn("color_estimate", entry)
        self.assertNotIn("color_estimate", detail["recipe"]["beerjson"])
        with patch.object(
            RecipeCatalog, "read", autospec=True, side_effect=RecipeCatalog.read
        ) as read_recipe:
            form = (await self._batch_command("create_form", recipe_id=recipe_id))[
                "result"
            ]
        self.assertEqual(read_recipe.call_count, 1)
        self.assertEqual(read_recipe.call_args.args[1], recipe_id)
        assert_schorle(form["recipe_heading"])
        self.assertNotIn("color_estimate", form["recipe_heading"])
        self.assertEqual((await self._batch_command("list"))["result"], [])
        created = await self._batch_command(
            "create",
            recipe_id=recipe_id,
            planned_at="2026-12-10T12:15:00Z",
            mash_water_volume=0.5,
            sparge_water_volume=0,
            sparge_water_reserve_volume=0,
            expected_recipe_revision=1,
        )
        self.assertTrue(created["success"], created)
        batch_id = created["result"]["batch"]["id"]
        assert_schorle((await self._batch_command("get", batch_id=batch_id))["result"])
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=created["result"]["revision"],
            expected_recipe_revision=1,
        )
        self.assertTrue(started["success"], started)
        source["ingredients"]["fermentable_additions"] = []
        source["carbonation"] = 0
        replaced = await self._command(
            "reimport",
            recipe_id=recipe_id,
            expected_revision=1,
            document=json.dumps(document),
            position=0,
        )
        self.assertTrue(replaced["success"], replaced)
        detail = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(detail["glass"], "tumbler")
        self.assertIs(detail["carbonated"], False)
        historical = (await self._batch_command("get", batch_id=batch_id))["result"]
        assert_schorle(historical)

    async def test_prepared_water_and_carbonation(self):
        self.hass.config_entries.async_wait_initialized = AsyncMock()
        self.hass.config_entries.async_entries = lambda _domain: []
        dr.async_setup(self.hass)
        await dr.async_load(self.hass, load_empty=True)
        await er.async_load(self.hass, load_empty=True)
        for mineral, liters, composition in (
            (True, 1, "modified"),
            (True, 5, "pure_ro"),
            (False, 5, "pure_ro"),
            (False, 1, "unknown"),
            (False, 1, "modified"),
        ):
            with self.subTest(mineral=mineral, liters=liters, composition=composition):
                await self._exercise(mineral, liters, composition)

    async def test_cancelled_water_is_readable_and_cannot_carbonate(self):
        document = json.loads(await asyncio.to_thread(_FIXTURE.read_text))
        (recipe,) = document["beerjson"]["recipes"]
        recipe["ingredients"] = {"fermentable_additions": []}
        imported = await self._command(
            "import", document=json.dumps(document), position=0
        )
        created = await self._batch_command(
            "create",
            recipe_id=imported["result"]["recipe"]["id"],
            planned_at="2026-12-10T12:15:00Z",
            mash_water_volume=1,
            sparge_water_volume=0,
            sparge_water_reserve_volume=0,
            expected_recipe_revision=1,
        )
        batch_id = created["result"]["batch"]["id"]
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=created["result"]["revision"],
            expected_recipe_revision=1,
        )
        self.assertTrue(started["success"], started)
        with patch(
            "custom_components.brewery.adapters.brew_commands.project",
            side_effect=ValueError("projection failed"),
        ):
            failed = await self._execute_brew(
                batch_id,
                "prepare_water",
                expected_revision=started["result"]["revision"],
                confirm_skips=True,
                values={},
            )
        self.assertFalse(failed["success"], failed)
        rolled_back = await self._command("get", namespace="brews", batch_id=batch_id)
        self.assertEqual(
            rolled_back["result"]["revision"], started["result"]["revision"]
        )
        self.assertFalse(rolled_back["result"]["journal"][0]["entries"])
        cancelled = await self._execute_brew(
            batch_id,
            "cancel_brew",
            expected_revision=started["result"]["revision"],
            confirm_skips=True,
            values={},
        )
        self.assertTrue(cancelled["success"], cancelled)
        self.client = self._connect(admin=True)
        recovered = await self._command("get", namespace="brews", batch_id=batch_id)
        self.assertEqual(recovered["result"]["stage"], "cancelled")
        self.assertEqual(
            recovered["result"]["revision"], cancelled["result"]["state"]["revision"]
        )
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertTrue(report["success"], report)
        self.assertIsNone(report["result"]["soda_water"])
        recommendation = await self._command(
            "calculate",
            namespace="carbonation",
            batch_id=batch_id,
            temperature_c=4,
            target_vols=3,
            co2_fraction=1,
        )
        self.assertEqual(
            recommendation["result"], {"recommendation_reason": "unqualified_water"}
        )

    async def _exercise(self, mineral, liters, composition):
        qualified = not mineral and composition == "pure_ro"
        document = json.loads(await asyncio.to_thread(_FIXTURE.read_text))
        (recipe,) = document["beerjson"]["recipes"]
        if not mineral:
            recipe["ingredients"] = {"fermentable_additions": []}
            recipe["name"] = "Pure water"
        imported = await self._command(
            "import", document=json.dumps(document), position=0
        )
        self.assertTrue(imported["success"], imported)
        measured_l = 4.8 if liters == 5 else 0.96
        created = await self._batch_command(
            "create",
            recipe_id=imported["result"]["recipe"]["id"],
            planned_at="2026-12-10T12:15:00Z",
            mash_water_volume=liters,
            sparge_water_volume=0,
            sparge_water_reserve_volume=0,
            recipe_scale=liters,
            expected_recipe_revision=1,
        )
        self.assertTrue(created["success"], created)
        batch_id = created["result"]["batch"]["id"]
        revision = created["result"]["revision"]
        if mineral:
            rejected = await self._batch_command(
                "start",
                batch_id=batch_id,
                expected_revision=revision,
                expected_recipe_revision=1,
            )
            self.assertFalse(rejected["success"], rejected)
            calculation = {
                "preferred_forms": [
                    addition["name"]
                    for addition in recipe["ingredients"]["miscellaneous_additions"]
                ]
            }
            preview = await self._batch_command(
                "preview_water_plan",
                batch_id=batch_id,
                expected_revision=revision,
                calculation=calculation,
            )
            self.assertTrue(preview["success"], preview)
            accepted = await self._batch_command(
                "accept_water_plan",
                batch_id=batch_id,
                expected_revision=revision,
                calculation=calculation,
                confirmation=preview["result"]["confirmation"],
            )
            self.assertTrue(accepted["success"], accepted)
            revision = accepted["result"]["revision"]
            doses = accepted["result"]["batch"]["water_plan"]["salt_additions"]
            self.assertEqual(doses["sodium_bicarbonate"]["mash"]["value"], 4.3 * liters)

        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=revision,
            expected_recipe_revision=1,
        )
        self.assertTrue(started["success"], started)
        revision = started["result"]["revision"]

        async def execute(name, *, valid=True, **values):
            nonlocal revision
            reply = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=name,
                expected_revision=revision,
                values=values,
                confirm_skips=True,
            )
            self.assertEqual(reply["success"], valid, (name, reply))
            if valid:
                revision = reply["result"]["state"]["revision"]
                return reply["result"]["state"]
            return None

        await execute("start_mineralization", valid=False)
        await execute("record_transfer_yeast", valid=False)
        await execute("prepare_water")
        unfinished = await self._command(
            "calculate",
            namespace="carbonation",
            batch_id=batch_id,
            temperature_c=4,
            target_vols=3,
            co2_fraction=1,
        )
        self.assertEqual(
            unfinished["result"], {"recommendation_reason": "unqualified_water"}
        )
        await execute("prepare_container")
        await execute("prepare_instruments")
        await execute("start_mineralization")
        if mineral:
            await execute("finish_water", valid=False)
            await execute("mineralize_water")
            await execute("start_water_cooling")
            await execute("measure_water_temperature", value=4)
        measured = await execute("measure_water_volume", value=4.7, temperature=4)
        entry_id = measured["journal"][-1]["entries"][-1]["entry"]["id"]
        correction = {
            "batch_id": batch_id,
            "entry_id": entry_id,
            "values": {"value": measured_l, "temperature": 4},
        }
        stale = await self._command(
            "correct_entry",
            namespace="brews",
            expected_revision=revision - 1,
            **correction,
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        self.assertEqual(stale["result"]["state"]["revision"], revision)
        corrected = await self._command(
            "correct_entry", namespace="brews", expected_revision=revision, **correction
        )
        self.assertTrue(corrected["success"], corrected)
        revision = corrected["result"]["state"]["revision"]
        await execute("finish_water", valid=False, water_composition="juice")
        completed = await execute("finish_water", water_composition=composition)
        self.assertEqual(completed["stage"], "completed")
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertTrue(report["success"], report)
        self.assertEqual(report["result"]["soda_water"]["volume"]["value"], measured_l)

        async def recommend(**fields):
            reply = await self._command(
                "calculate",
                namespace="carbonation",
                batch_id=batch_id,
                target_vols=3,
                temperature_c=4,
                **fields,
            )
            self.assertTrue(reply["success"], reply)
            return reply["result"]

        if not qualified:
            self.assertEqual(
                await recommend(co2_fraction=1),
                {"recommendation_reason": "unqualified_water"},
            )
        else:
            self.assertEqual(
                await recommend(), {"recommendation_reason": "unknown_gas"}
            )
            self.assertAlmostEqual(
                (await recommend(co2_fraction=1))["recommended_pressure_bar"],
                1.032,
                places=3,
            )

        row = {
            "id": "water",
            "method": "forced",
            "started_at": "2026-12-27T12:00:00Z",
            "volume_l": measured_l,
            "target_vols": 0,
        }
        for invalid in (
            {**row, "method": "spunding"},
            {**row, "method": "priming"},
        ):
            rejected = await self._command(
                "save",
                namespace="carbonation",
                batch_id=batch_id,
                session_id="water",
                expected_revision=revision,
                session=invalid,
            )
            self.assertFalse(rejected["success"], rejected)
        rejected_anchor = await self._command(
            "execute",
            namespace="carbonation",
            batch_id=batch_id,
            session_id="water",
            expected_revision=revision,
            command="start_continuous",
            confirm_skips=False,
            payload={"session": {**row, "fermentation_anchor_id": "fermentation"}},
        )
        self.assertEqual(
            rejected_anchor["error"],
            {
                "code": "invalid_carbonation",
                "message": "Mineral water supports only forced carbonation",
            },
        )
        unchanged = await self._command(
            "get", namespace="carbonation", batch_id=batch_id
        )
        self.assertEqual(unchanged["result"]["revision"], revision)
        self.assertFalse(unchanged["result"]["batch"].get("carbonations"))
        started = await self._forced_command(
            batch_id,
            "water",
            revision,
            "start_continuous",
            session=row,
        )
        self.assertEqual(started["prepared_water_l"], measured_l)
        (row,) = started["batch"]["carbonations"]
        self.assertEqual(row["target_vols"], 0)
        preview = await self._command(
            "forced_co2_preview",
            namespace="carbonation",
            batch_id=batch_id,
            inputs={**CLOSED, "target_co2_fraction": 1},
        )
        self.assertTrue(preview["success"], preview)
        self.assertEqual(preview["result"]["model"], "forced-co2-water-weiss-v1")
        if not qualified:
            self.assertEqual(preview["result"]["reason"], "unqualified_water")
            self.assertNotIn("required_g", preview["result"])
            rejected_estimate = await self._command(
                "save",
                namespace="carbonation",
                batch_id=batch_id,
                session_id="water",
                expected_revision=started["revision"],
                session=row,
                forced_co2_inputs={**CLOSED, "target_co2_fraction": 1},
            )
            self.assertTrue(rejected_estimate["success"], rejected_estimate)
            result = rejected_estimate["result"]["batch"]["carbonations"][0][
                "forced_co2"
            ]["calculation"]
            self.assertEqual(result["reason"], "unqualified_water")
            self.assertNotIn("required_g", result)
            connected = await self._forced_command(
                batch_id, "water", rejected_estimate["result"]["revision"], "connect"
            )
            finished = await self._forced_command(
                batch_id, "water", connected["revision"], "finish_early"
            )
            (unknown_final,) = finished["batch"]["carbonations"]
            self.assertNotIn("co2_fraction", unknown_final["final_measurements"])

        else:
            self.assertIn("required_g", preview["result"])
        if qualified:
            no_target = await self._command(
                "forced_co2_preview",
                namespace="carbonation",
                batch_id=batch_id,
                inputs=CLOSED,
            )
            self.assertEqual(no_target["result"]["reason"], "unknown_gas")
            self.assertNotIn("required_g", no_target["result"])
            unknown_snapshot = await self._command(
                "save",
                namespace="carbonation",
                batch_id=batch_id,
                session_id="water",
                expected_revision=started["revision"],
                session=row,
                forced_co2_inputs=CLOSED,
            )
            self.assertTrue(unknown_snapshot["success"], unknown_snapshot)
            unknown_calculation = unknown_snapshot["result"]["batch"]["carbonations"][
                0
            ]["forced_co2"]["calculation"]
            self.assertEqual(unknown_calculation["reason"], "unknown_gas")
            self.assertNotIn("required_g", unknown_calculation)
            saved_revision = unknown_snapshot["result"]["revision"]
            final = {
                **row,
                "initial_co2_fraction": CLOSED["initial_co2_fraction"],
                "target_co2_fraction": 1,
                "ended_at": "2026-12-27T13:00:00Z",
                "final_measurements": {
                    "pressure_bar": 1,
                    "temperature_c": 4,
                    "co2_fraction": 0,
                },
            }
            settings = {
                key: value
                for key, value in final.items()
                if key not in {"ended_at", "final_measurements"}
            }
            accepted = await self._command(
                "save",
                namespace="carbonation",
                batch_id=batch_id,
                session_id="water",
                expected_revision=saved_revision,
                session=settings,
                forced_co2_inputs={**CLOSED, "target_co2_fraction": 1},
            )
            self.assertTrue(accepted["success"], accepted)
            completed = await self._finish_forced(
                batch_id, accepted["result"]["revision"], final
            )
            (final,) = completed["batch"]["carbonations"]
            row_b = {
                "method": "forced",
                "id": "water-b",
                "started_at": row["started_at"],
                "ended_at": final["ended_at"],
                "final_measurements": {"pressure_bar": 1, "temperature_c": 4},
            }
            historical = final["forced_co2"]
            revision = completed["revision"]
            unknown_target = dict(final)
            del unknown_target["target_co2_fraction"]
            for changed in ({**final, "target_co2_fraction": 0}, unknown_target):
                edited = await self._command(
                    "save",
                    namespace="carbonation",
                    batch_id=batch_id,
                    session_id="water",
                    expected_revision=revision,
                    session=changed,
                )
                self.assertTrue(edited["success"], edited)
                revision = edited["result"]["revision"]
                (stored,) = edited["result"]["batch"]["carbonations"]
                self.assertEqual(stored["forced_co2"], historical)
                self.assertEqual(
                    stored.get("target_co2_fraction"),
                    changed.get("target_co2_fraction"),
                )
            save_b = await self._command(
                "save",
                namespace="carbonation",
                batch_id=batch_id,
                session_id="water-b",
                expected_revision=revision,
                session=row_b,
            )
            self.assertTrue(save_b["success"], save_b)
            self.client = self._connect(admin=True)
            after_reload = await self._command(
                "get", namespace="carbonation", batch_id=batch_id
            )
            self.assertEqual(
                after_reload["result"]["final_estimates_vols"], {"water": 0}
            )
            self.assertEqual(
                after_reload["result"]["final_estimate_reasons"],
                {"water-b": "unknown_gas"},
            )
            first, second = after_reload["result"]["batch"]["carbonations"]
            self.assertEqual(
                first["initial_co2_fraction"], CLOSED["initial_co2_fraction"]
            )
            self.assertNotIn("target_co2_fraction", first)
            self.assertEqual(first["forced_co2"], historical)
            self.assertEqual(first["final_measurements"]["co2_fraction"], 0)
            self.assertEqual(
                first["forced_co2"]["inputs"]["initial_co2_fraction"],
                CLOSED["initial_co2_fraction"],
            )
            self.assertEqual(first["forced_co2"]["inputs"]["target_co2_fraction"], 1)
            self.assertNotIn("co2_fraction", second["final_measurements"])
        exported = await self._batch_command("export", batch_id=batch_id)
        self.assertTrue(exported["success"], exported)
        (export_recipe,) = json.loads(exported["result"]["document"])["beerjson"][
            "recipes"
        ]
        self.assertEqual(export_recipe["carbonation"], 3)
        self.assertEqual(export_recipe["batch_size"]["value"], measured_l)
        self.assertNotIn("original_gravity", export_recipe)
        if mineral:
            self.assertIn(
                f"Accepted preparation dose: sodium_bicarbonate, {4.3 * liters:g} g.",
                export_recipe["notes"],
            )
            self.assertNotIn("represented by the water profile", export_recipe["notes"])
        reimported = await self._command(
            "import", document=exported["result"]["document"], position=0
        )
        self.assertTrue(reimported["success"], reimported)
        self.assertEqual(reimported["result"]["recipe"]["beerjson"], export_recipe)
        if mineral:
            replanned = await self._batch_command(
                "create",
                recipe_id=reimported["result"]["recipe"]["id"],
                planned_at="2026-12-10T12:15:00Z",
                mash_water_volume=measured_l,
                sparge_water_volume=0,
                sparge_water_reserve_volume=0,
                expected_recipe_revision=1,
            )
            self.assertTrue(replanned["success"], replanned)
            repeating = await self._batch_command(
                "preview_water_plan",
                batch_id=replanned["result"]["batch"]["id"],
                expected_revision=replanned["result"]["revision"],
                calculation=calculation,
            )
            self.assertTrue(repeating["success"], repeating)
            self.assertAlmostEqual(
                repeating["result"]["mash"]["masses_g"]["sodium_bicarbonate"],
                round(4.3 * measured_l, 2),
            )

    async def test_schorle_scaled_correction_manual_carbonation_and_reimport(self):
        self.hass.config_entries.async_wait_initialized = AsyncMock()
        self.hass.config_entries.async_entries = lambda _domain: []
        dr.async_setup(self.hass)
        await dr.async_load(self.hass, load_empty=True)
        await er.async_load(self.hass, load_empty=True)
        fixture = _FIXTURE.with_name("apple-schorle.beerjson.json")
        imported = await self._command(
            "import", document=fixture.read_text(), position=0
        )
        self.assertTrue(imported["success"], imported)
        recipe_id = imported["result"]["recipe"]["id"]
        scaling = await self._batch_command(
            "preview_scaling",
            recipe_id=recipe_id,
            anchor="mash",
            enabled=True,
            mash=2.5,
            sparge=0,
            reserve=0.6,
            expected_recipe_revision=1,
        )
        self.assertTrue(scaling["success"], scaling)
        scaled = scaling["result"]
        self.assertEqual(scaled["recipe_scale"], 5)
        self.assertEqual(scaled["preparation_l"], 3.1)
        self.assertEqual(scaled["effective"]["beerjson"]["batch_size"]["value"], 5)
        created = await self._batch_command(
            "create",
            recipe_id=recipe_id,
            planned_at="2026-12-10T12:15:00Z",
            mash_water_volume=2.5,
            sparge_water_volume=0,
            sparge_water_reserve_volume=0.6,
            recipe_scale=5,
            expected_recipe_revision=1,
        )
        self.assertTrue(created["success"], created)
        batch_id = created["result"]["batch"]["id"]
        revision = created["result"]["revision"]
        plan = {"preferred_forms": ["calcium_sulfate_dihydrate"]}
        preview = await self._batch_command(
            "preview_water_plan",
            batch_id=batch_id,
            expected_revision=revision,
            calculation=plan,
        )
        self.assertTrue(preview["success"], preview)
        accepted = await self._batch_command(
            "accept_water_plan",
            batch_id=batch_id,
            expected_revision=revision,
            calculation=plan,
            confirmation=preview["result"]["confirmation"],
        )
        self.assertTrue(accepted["success"], accepted)
        planned_revision = revision
        revision = accepted["result"]["revision"]
        for command, fields in (
            (
                "accept_water_plan",
                {
                    "calculation": plan,
                    "confirmation": preview["result"]["confirmation"],
                },
            ),
            ("start", {"expected_recipe_revision": 1}),
        ):
            rejected = await self._batch_command(
                command, batch_id=batch_id, expected_revision=planned_revision, **fields
            )
            self.assertFalse(rejected["success"], rejected)
            read = await self._batch_command("get", batch_id=batch_id)
            self.assertEqual(read["result"]["revision"], revision)
            self.assertEqual(read["result"]["batch"], accepted["result"]["batch"])
        wrong_basis = await self._batch_command(
            "accept_water_plan",
            batch_id=batch_id,
            expected_revision=revision,
            calculation={"preferred_forms": []},
            confirmation=preview["result"]["confirmation"],
        )
        self.assertFalse(wrong_basis["success"], wrong_basis)
        self.assertEqual(wrong_basis["error"]["code"], "water_plan_outdated")
        unchanged = await self._batch_command("get", batch_id=batch_id)
        self.assertEqual(unchanged["result"]["revision"], revision)
        self.assertEqual(unchanged["result"]["batch"], accepted["result"]["batch"])
        water_plan = accepted["result"]["batch"]["water_plan"]
        self.assertEqual(water_plan["mash_water_volume"]["volume"]["value"], 2.5)
        self.assertEqual(
            water_plan["sparge_water_reserve_volume"]["volume"]["value"], 0.6
        )
        self.assertAlmostEqual(
            water_plan["salt_additions"]["calcium_sulfate_dihydrate"]["mash"]["value"],
            0.25,
            delta=0.01,
        )
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=revision,
            expected_recipe_revision=1,
        )
        self.assertTrue(started["success"], started)
        revision = started["result"]["revision"]
        ingredients = started["result"]["batch"]["brew"]["recipe"]["beerjson"][
            "ingredients"
        ]
        self.assertEqual(
            ingredients["fermentable_additions"][0]["amount"]["value"], 2.5
        )

        async def execute(name, *, valid=True, **values):
            nonlocal revision
            reply = await self._execute_brew(
                batch_id,
                name,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertEqual(reply["success"], valid, (name, reply))
            if valid:
                state = reply["result"]["state"]
                revision = state["revision"]
                return state
            return None

        for action in (
            "prepare_water",
            "prepare_container",
            "prepare_instruments",
            "start_mineralization",
        ):
            await execute(action)
        await execute("start_mixing", valid=False)
        await execute("mineralize_water")
        await execute("finish_water", valid=False)
        await execute("start_mixing")
        await execute("add_top_up_water", valid=False)
        await execute("record_transfer_yeast", valid=False)
        await execute("finish_mixture", valid=False)
        await execute("measure_mixture_volume", value=2.5, temperature=20)
        action = await execute("add_fermentable", recipe_addition_index="0")
        deleted = await self._command(
            "delete_entry",
            namespace="brews",
            batch_id=batch_id,
            expected_revision=revision,
            entry_id=action["journal"][-1]["entries"][-1]["entry"]["id"],
        )
        self.assertTrue(deleted["success"], deleted)
        revision = deleted["result"]["state"]["revision"]
        await execute("finish_mixture", valid=False)

        async def reject_zero(entry_id):
            before = await self._command("get", namespace="brews", batch_id=batch_id)
            rejected = await self._command(
                "correct_entry",
                namespace="brews",
                batch_id=batch_id,
                expected_revision=revision,
                entry_id=entry_id,
                values={"amount": 0},
            )
            self.assertFalse(rejected["success"], rejected)
            self.client = self._connect(admin=True)
            after = await self._command("get", namespace="brews", batch_id=batch_id)
            self.assertEqual(after["result"]["revision"], revision)
            self.assertEqual(
                [row["entries"] for row in after["result"]["journal"]],
                [row["entries"] for row in before["result"]["journal"]],
            )

        action = await execute("add_fermentable", recipe_addition_index="0")
        entry = action["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(entry["amount"], {"unit": "l", "value": 2.5})
        await reject_zero(entry["id"])
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertIsNone(report["result"]["soda_mixture"])
        correction = {
            "batch_id": batch_id,
            "entry_id": entry["id"],
            "values": {"amount": 2.4},
        }
        stale = await self._command(
            "correct_entry",
            namespace="brews",
            expected_revision=revision - 1,
            **correction,
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        self.assertEqual(stale["result"]["state"]["revision"], revision)
        wrong_temperature = await execute(
            "measure_mixture_volume", value=4.8, temperature=4
        )
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertIsNone(report["result"]["soda_mixture"])
        corrected_volume = await self._command(
            "correct_entry",
            namespace="brews",
            batch_id=batch_id,
            expected_revision=revision,
            entry_id=wrong_temperature["journal"][-1]["entries"][-1]["entry"]["id"],
            values={"value": 4.8, "temperature": 20},
        )
        self.assertTrue(corrected_volume["success"], corrected_volume)
        revision = corrected_volume["result"]["state"]["revision"]
        await execute("finish_mixture")
        await reject_zero(entry["id"])
        corrected = await self._command(
            "correct_entry", namespace="brews", expected_revision=revision, **correction
        )
        self.assertTrue(corrected["success"], corrected)
        revision = corrected["result"]["state"]["revision"]
        self.client = self._connect(admin=True)
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertTrue(report["success"], report)
        self.assertEqual(report["result"]["soda_mixture"]["volume"]["value"], 4.8)
        suggestion = await self._command(
            "calculate",
            namespace="carbonation",
            batch_id=batch_id,
            target_vols=2.5,
            temperature_c=4,
            co2_fraction=1,
        )
        self.assertEqual(
            suggestion["result"], {"recommendation_reason": "unqualified_juice"}
        )
        inputs = {**CLOSED, "initial_co2_fraction": 0.25, "target_co2_fraction": 0.75}
        preview = await self._command(
            "forced_co2_preview",
            namespace="carbonation",
            batch_id=batch_id,
            inputs=inputs,
        )
        self.assertEqual(preview["result"]["reason"], "unqualified_juice")
        self.assertNotIn("required_g", preview["result"])
        session = {
            "id": "juice",
            "method": "forced",
            "volume_l": 4.8,
            "target_vols": 2.4,
            "initial_co2_fraction": 0.25,
            "target_co2_fraction": 0.75,
            "started_at": "2026-12-27T12:00:00Z",
        }
        started = await self._forced_command(
            batch_id,
            "juice",
            revision,
            "start_continuous",
            session=session,
        )
        (session,) = started["batch"]["carbonations"]
        saved = await self._command(
            "save",
            namespace="carbonation",
            batch_id=batch_id,
            session_id="juice",
            expected_revision=started["revision"],
            session=session,
            forced_co2_inputs=inputs,
        )
        self.assertTrue(saved["success"], saved)
        self.assertEqual(saved["result"]["prepared_mixture_l"], 4.8)
        self.assertNotIn("prepared_water_l", saved["result"])
        (stored,) = saved["result"]["batch"]["carbonations"]
        self.assertEqual(stored["forced_co2"]["calculation"], preview["result"])
        self.assertEqual(stored["target_co2_fraction"], 0.75)
        self.assertEqual(stored["forced_co2"]["inputs"]["initial_co2_fraction"], 0.25)
        before = saved["result"]
        new_session = {
            "started_at": session["started_at"],
            "volume_l": session["volume_l"],
            "target_vols": session["target_vols"],
        }
        forbidden = "Mineral water supports only forced carbonation"
        for candidate, expected, message in (
            (
                {
                    **new_session,
                    "id": "juice-priming",
                    "method": "priming",
                    "priming": {
                        "primer": "dextrose_monohydrate",
                        "fermentation": "unknown",
                        "source": "atmospheric",
                        "temperature_c": 20,
                        "source_at": "2026-12-27T11:00:00Z",
                    },
                },
                before["revision"],
                forbidden,
            ),
            (
                {**new_session, "id": "juice-spunding", "method": "spunding"},
                before["revision"],
                forbidden,
            ),
            (
                {
                    **new_session,
                    "method": "forced",
                    "id": "juice-linked",
                    "ended_at": "2026-12-27T13:00:00Z",
                    "fermentation_anchor_id": "forbidden",
                },
                before["revision"],
                forbidden,
            ),
            ({**session, "target_vols": 2.1}, before["revision"] - 1, None),
        ):
            with self.subTest(session_id=candidate["id"]):
                endpoint = "save"
                parameters = {"session": candidate}
                if candidate["method"] == "spunding":
                    endpoint = "execute"
                    parameters = {
                        "command": "start_spunding",
                        "payload": {"session": candidate},
                        "confirm_skips": False,
                    }
                invalid = await self._command(
                    endpoint,
                    namespace="carbonation",
                    batch_id=batch_id,
                    session_id=candidate["id"],
                    expected_revision=expected,
                    **parameters,
                )
                self.assertFalse(invalid["success"], invalid)
                if message is not None:
                    self.assertEqual(invalid["error"]["code"], "invalid_carbonation")
                    self.assertEqual(invalid["error"]["message"], message)
                if candidate["method"] == "priming":
                    refused = await self._command(
                        "execute",
                        namespace="carbonation",
                        batch_id=batch_id,
                        session_id=candidate["id"],
                        expected_revision=expected,
                        command="start_priming",
                        payload={"session": candidate},
                        confirm_skips=False,
                    )
                    self.assertFalse(refused["success"], refused)
                    self.assertEqual(refused["error"]["code"], "invalid_carbonation")
                    self.assertEqual(refused["error"]["message"], forbidden)
                read = await self._command(
                    "get", namespace="carbonation", batch_id=batch_id
                )
                self.assertEqual(read["result"]["revision"], before["revision"])
                self.assertEqual(read["result"]["batch"]["carbonations"], [stored])
        mass = await self._command(
            "save",
            namespace="carbonation",
            batch_id=batch_id,
            session_id="juice",
            expected_revision=saved["result"]["revision"],
            session={**session, "forced_actual_mass_g": 0},
        )
        self.assertTrue(mass["success"], mass)
        finished = await self._finish_forced(
            batch_id,
            mass["result"]["revision"],
            {**session, "final_measurements": {"co2_fraction": 0.5}},
        )
        (final_row,) = finished["batch"]["carbonations"]
        self.assertEqual(
            (
                final_row["initial_co2_fraction"],
                final_row["target_co2_fraction"],
                final_row["final_measurements"]["co2_fraction"],
            ),
            (0.25, 0.75, 0.5),
        )
        edited = {**final_row, "initial_co2_fraction": 0, "target_vols": 2.2}
        edited.pop("forced_co2")
        edited.pop("target_co2_fraction")
        edited["final_measurements"] = {
            "pressure_bar": 1,
            "temperature_c": 4,
            "co2_fraction": 0,
        }
        changed = await self._command(
            "save",
            namespace="carbonation",
            batch_id=batch_id,
            session_id="juice",
            expected_revision=finished["revision"],
            session=edited,
        )
        self.assertTrue(changed["success"], changed)
        self.client = self._connect(admin=True)
        recovered = await self._command(
            "get", namespace="carbonation", batch_id=batch_id
        )
        self.assertEqual(
            recovered["result"]["final_estimate_reasons"],
            {"juice": "unqualified_juice"},
        )
        self.assertFalse(recovered["result"].get("final_estimates_vols"))
        (historical,) = recovered["result"]["batch"]["carbonations"]
        self.assertEqual(historical["forced_co2"], stored["forced_co2"])
        self.assertEqual(historical["forced_actual_mass_g"], 0)
        self.assertEqual(historical["final_measurements"]["co2_fraction"], 0)
        self.assertEqual(historical["initial_co2_fraction"], 0)
        self.assertNotIn("target_co2_fraction", historical)
        self.assertNotEqual(
            historical["target_vols"], historical["forced_co2"]["inputs"]["target_vols"]
        )

        unknown_readings = {**edited, "target_co2_fraction": 0}
        unknown_readings.pop("initial_co2_fraction")
        unknown_readings["final_measurements"] = {"pressure_bar": 1, "temperature_c": 4}
        unknown = await self._command(
            "save",
            namespace="carbonation",
            batch_id=batch_id,
            session_id="juice",
            expected_revision=recovered["result"]["revision"],
            session=unknown_readings,
        )
        self.assertTrue(unknown["success"], unknown)
        self.client = self._connect(admin=True)
        reread = await self._command("get", namespace="carbonation", batch_id=batch_id)
        (current,) = reread["result"]["batch"]["carbonations"]
        self.assertEqual(current["target_co2_fraction"], 0)
        self.assertNotIn("initial_co2_fraction", current)
        self.assertNotIn("co2_fraction", current["final_measurements"])
        self.assertEqual(current["forced_co2"], stored["forced_co2"])

        exported = await self._batch_command("export", batch_id=batch_id)
        self.assertTrue(exported["success"], exported)
        (recipe,) = json.loads(exported["result"]["document"])["beerjson"]["recipes"]
        self.assertEqual(recipe["type"], "soda")
        self.assertEqual(recipe["carbonation"], 2.5)
        self.assertEqual(recipe["batch_size"]["value"], 4.9)
        self.assertEqual(
            recipe["ingredients"]["water_additions"][0]["amount"]["value"], 2.5
        )
        self.assertEqual(
            recipe["ingredients"]["fermentable_additions"][0]["amount"]["value"], 2.4
        )
        self.assertIn("Finished mixture at 20 °C: 4.8 l.", recipe["notes"])
        self.assertNotIn("culture_additions", recipe["ingredients"])
        self.assertNotIn("original_gravity", recipe)
        reimported = await self._command(
            "import", document=exported["result"]["document"], position=0
        )
        self.assertTrue(reimported["success"], reimported)
        self.assertEqual(reimported["result"]["recipe"]["beerjson"], recipe)

        replanned = await self._batch_command(
            "create",
            recipe_id=reimported["result"]["recipe"]["id"],
            planned_at="2026-12-10T12:15:00Z",
            mash_water_volume=2.5,
            sparge_water_volume=0,
            sparge_water_reserve_volume=0.6,
            recipe_scale=1,
            expected_recipe_revision=1,
        )
        self.assertTrue(replanned["success"], replanned)
        planned_batch = replanned["result"]
        quote = await self._batch_command(
            "preview_water_plan",
            batch_id=planned_batch["batch"]["id"],
            expected_revision=planned_batch["revision"],
            calculation=plan,
        )
        self.assertTrue(quote["success"], quote)
        again = await self._batch_command(
            "accept_water_plan",
            batch_id=planned_batch["batch"]["id"],
            expected_revision=planned_batch["revision"],
            calculation=plan,
            confirmation=quote["result"]["confirmation"],
        )
        self.assertTrue(again["success"], again)
        self.assertEqual(
            again["result"]["batch"]["water_plan"]["salt_additions"],
            water_plan["salt_additions"],
        )
        read = await self._batch_command("get", batch_id=planned_batch["batch"]["id"])
        effective = read["result"]["effective_recipe"]["beerjson"]
        self.assertEqual(effective["batch_size"]["value"], 4.9)
        self.assertEqual(
            effective["ingredients"]["water_additions"][0]["amount"]["value"], 2.5
        )
        self.assertEqual(
            effective["ingredients"]["fermentable_additions"][0]["amount"]["value"], 2.4
        )

    async def test_schorle_nominal_import_and_catalog_export_agree(self):
        for nominal_l in (2, 5):
            source = json.loads(
                _FIXTURE.with_name("apple-schorle.beerjson.json").read_text()
            )
            recipe = source["beerjson"]["recipes"][0]
            recipe["batch_size"]["value"] = nominal_l
            invalid = await self._command(
                "import", document=json.dumps(source), position=0
            )
            self.assertFalse(invalid["success"], invalid)
            self.assertEqual(invalid["error"]["code"], "soda_nominal_volume")
            self.assertEqual(
                invalid["error"]["translation_placeholders"]["path"],
                "$.beerjson.recipes[0].batch_size",
            )

        for explicit in (True, False):
            source = json.loads(
                _FIXTURE.with_name("apple-schorle.beerjson.json").read_text()
            )
            recipe = source["beerjson"]["recipes"][0]
            recipe["batch_size"] = {"unit": "l", "value": 0.1 + 0.2}
            recipe["ingredients"]["fermentable_additions"][0]["amount"] = {
                "unit": "ml",
                "value": 200,
            }
            water = recipe["ingredients"]["water_additions"][0]
            water.pop("amount")
            if explicit:
                water["amount"] = {"unit": "ml", "value": 100}
            imported = await self._command(
                "import", document=json.dumps(source), position=0
            )
            self.assertTrue(imported["success"], imported)
            recipe_id = imported["result"]["recipe"]["id"]
            planned = await self._batch_command(
                "preview_scaling",
                recipe_id=recipe_id,
                anchor="mash",
                enabled=True,
                mash=0.5,
                sparge=0,
                reserve=0,
                expected_recipe_revision=1,
            )
            self.assertTrue(planned["success"], planned)
            self.assertAlmostEqual(planned["result"]["recipe_scale"], 5)
            self.assertAlmostEqual(
                planned["result"]["effective"]["beerjson"]["batch_size"]["value"], 1.5
            )
            exported = await self._command("export", recipe_id=recipe_id)
            self.assertTrue(exported["success"], exported)
            reimported = await self._command(
                "import", document=exported["result"]["document"], position=0
            )
            self.assertTrue(reimported["success"], reimported)
            recovered = reimported["result"]["recipe"]["beerjson"]
            self.assertEqual(recovered["batch_size"], recipe["batch_size"])
            self.assertEqual(
                recovered["ingredients"]["water_additions"][0].get("amount"),
                water.get("amount"),
            )
            self.assertEqual(
                recovered["ingredients"]["fermentable_additions"],
                recipe["ingredients"]["fermentable_additions"],
            )

    async def test_plain_ro_with_juice_and_only_water_measurement_is_unqualified(self):
        self.hass.config_entries.async_entries = lambda _domain: []
        self.hass.config_entries.async_wait_initialized = AsyncMock()
        dr.async_setup(self.hass)
        await dr.async_load(self.hass, load_empty=True)
        await er.async_load(self.hass, load_empty=True)
        source = json.loads(
            _FIXTURE.with_name("apple-schorle.beerjson.json").read_text()
        )
        source["beerjson"]["recipes"][0]["ingredients"].pop("water_additions")
        imported = await self._command(
            "import", document=json.dumps(source), position=0
        )
        created = await self._batch_command(
            "create",
            recipe_id=imported["result"]["recipe"]["id"],
            planned_at="2026-12-10T12:15:00Z",
            mash_water_volume=0.5,
            sparge_water_volume=0,
            sparge_water_reserve_volume=0,
            expected_recipe_revision=1,
        )
        batch_id = created["result"]["batch"]["id"]
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=created["result"]["revision"],
            expected_recipe_revision=1,
        )
        self.assertTrue(started["success"], started)
        revision = started["result"]["revision"]
        for action, values in (
            ("prepare_water", {}),
            ("prepare_container", {}),
            ("prepare_instruments", {}),
            ("start_mineralization", {}),
            ("measure_water_volume", {"value": 0.5, "temperature": 20}),
            ("start_mixing", {}),
            ("measure_mixture_volume", {"value": 0.5, "temperature": 20}),
            ("add_fermentable", {"recipe_addition_index": "0"}),
            ("finish_mixture", {}),
        ):
            reply = await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], reply)
            revision = reply["result"]["state"]["revision"]
            if action in {"measure_water_volume", "measure_mixture_volume"}:
                report = await self._command(
                    "report", namespace="brews", batch_id=batch_id
                )
                self.assertIsNone(report["result"]["soda_mixture"])
        snapshot = await self._command(
            "get", namespace="carbonation", batch_id=batch_id
        )
        self.assertTrue(snapshot["success"], snapshot)
        self.assertNotIn("prepared_mixture_l", snapshot["result"])
        self.assertNotIn("prepared_water_l", snapshot["result"])
        result = await self._command(
            "calculate",
            namespace="carbonation",
            batch_id=batch_id,
            target_vols=2.5,
            temperature_c=4,
            co2_fraction=1,
        )
        self.assertEqual(
            result["result"], {"recommendation_reason": "unqualified_juice"}
        )
        exported = await self._batch_command("export", batch_id=batch_id)
        (recipe,) = json.loads(exported["result"]["document"])["beerjson"]["recipes"]
        self.assertEqual(recipe["batch_size"], {"unit": "l", "value": 1})
        self.assertIn("Finished mixture at 20 °C was not measured", recipe["notes"])
