import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from homeassistant.exceptions import HomeAssistantError, Unauthorized
from homeassistant.util import slugify
from ws_support import _RECIPE_NOTES, _START_MASH, WebSocketTestCase

from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.batch_planning import (
    BatchPlanning,
    DirectWaterCalculation,
)
from custom_components.brewery.documents.catalog_projection import (
    batch_summary,
)
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.brew_context import (
    build_brew_context,
)
from custom_components.brewery.domain.calculations.recipe_scaling import scale_recipe
from custom_components.brewery.domain.calculations.water_volumes import (
    water_volume_defaults,
)
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    StoredDocument,
)
from scripts.catalog_validation.schemas import DATA, read_json


class PlanningWebSocketTest(WebSocketTestCase):
    async def test_non_grain_catalog_and_confirmed_mix_use_final_extraction_point(
        self,
    ) -> None:
        self.original["type"] = "extract"
        self.original.pop("boil", None)
        self.original["ingredients"]["fermentable_additions"] = [
            {
                "name": "Liquid extract",
                "type": "extract",
                "color": {"value": 10, "unit": "EBC"},
                "amount": {"value": 5, "unit": "l"},
                "yield": {"fine_grind": {"value": 75, "unit": "%"}},
            }
        ]
        recipe_id = await self._import_plannable_recipe()
        catalog = (await self._command("get", recipe_id=recipe_id))["result"]
        batch_id = await self._create_batch_id(recipe_id, "2026-07-12T21:30:00Z")
        planned = (await self._batch_command("get", batch_id=batch_id))["result"]
        accepted = await self._batch_command(
            "confirm_process",
            batch_id=batch_id,
            expected_revision=planned["revision"],
            expected_recipe_revision=planned["recipe_revision"],
            mode="mix",
        )
        self.assertTrue(accepted["success"], accepted)
        confirmed = (await self._batch_command("get", batch_id=batch_id))["result"]
        for result in (catalog, planned, confirmed):
            self.assertFalse(
                {"boil_time", "efficiency"}
                & {row["code"] for row in result["diagnostics"]}
            )
            points = [
                row["extract_points"]
                for row in result["diagnostics"]
                if row.get("extract_points")
            ]
            self.assertEqual(points, [["final"]])
        self.assertEqual(
            confirmed["non_grain_ratios"], {"initial": None, "final": None}
        )

    async def test_process_confirmation_follows_recipe_id_and_full_revision(
        self,
    ) -> None:
        self.original["type"] = "extract"
        self.original.pop("boil", None)
        a = await self._import_plannable_recipe()
        self.original["name"] += " B"
        b = await self._import_plannable_recipe()
        self.assertNotEqual(a, b)
        batch_id = await self._create_batch_id(a, "2026-07-12T21:30:00Z")
        storage = self.hass.data[STORAGE]

        async def read():
            return (await self._batch_command("get", batch_id=batch_id))["result"]

        async def recipe(recipe_id):
            return (await self._command("get", recipe_id=recipe_id))["result"]

        async def confirm(planned):
            reply = await self._batch_command(
                "confirm_process",
                batch_id=batch_id,
                expected_revision=planned["revision"],
                expected_recipe_revision=planned["recipe_revision"],
                mode="mix",
            )
            self.assertTrue(reply["success"], reply)
            return reply["result"]["batch"]

        async def relink(planned, recipe_id):
            return await storage.async_run(
                lambda store: BatchPlanning(store, DocumentLoader()).change_recipe(
                    batch_id, recipe_id, expected_revision=planned["revision"]
                )
            )

        async def assert_start_rejected(planned):
            before = await storage.async_run(
                lambda store: store.read("batch", batch_id)
            )
            reply = await self._batch_command(
                "start",
                batch_id=batch_id,
                expected_revision=planned["revision"],
                expected_recipe_revision=planned["recipe_revision"],
            )
            self.assertEqual(reply["error"]["code"], "process_unavailable")
            self.assertEqual(
                await storage.async_run(lambda store: store.read("batch", batch_id)),
                before,
            )

        unconfirmed = {"status": "confirmation_required", "mode": "mix"}
        a_recipe, b_recipe = await recipe(a), await recipe(b)
        self.assertEqual((a_recipe["revision"], b_recipe["revision"]), (1, 1))
        self.assertEqual(a_recipe["process_selection"], unconfirmed)
        planned = await read()
        self.assertEqual(planned["process_selection"], unconfirmed)
        self.assertNotIn("start_form", planned)

        accepted = await confirm(planned)
        same_recipe = await relink(await read(), a)
        self.assertEqual(
            same_recipe.payload["clarifications"]["process"],
            accepted["clarifications"]["process"],
        )
        self.assertEqual(
            (await read())["process_selection"],
            {"status": "ready", "mode": "mix"},
        )

        await relink(await read(), b)
        planned = await read()
        self.assertEqual(planned["recipe_revision"], b_recipe["revision"])
        self.assertEqual(planned["process_selection"], unconfirmed)
        self.assertNotIn("process", planned["batch"]["clarifications"])
        await assert_start_rejected(planned)
        await relink(planned, a)
        planned = await read()
        self.assertEqual(planned["process_selection"], unconfirmed)
        self.assertNotIn("process", planned["batch"]["clarifications"])

        await confirm(planned)
        updated = (
            await self._command(
                "set_water_targets",
                recipe_id=a,
                expected_revision=a_recipe["revision"],
                values={"calcium": 40},
            )
        )["result"]
        self.assertEqual(updated["recipe"]["beerjson"], a_recipe["recipe"]["beerjson"])
        self.assertGreater(updated["revision"], a_recipe["revision"])
        planned = await read()
        self.assertEqual(planned["recipe_revision"], updated["revision"])
        self.assertEqual(planned["process_selection"], unconfirmed)
        await assert_start_rejected(planned)

    async def test_manual_hop_plan_round_trip_and_planned_day_aging(self) -> None:
        def hop(name, value, unit, use, minutes):
            return {
                "name": name,
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": unit, "value": value},
                "timing": {"use": use, "time": {"unit": "min", "value": minutes}},
            }

        self.original["ingredients"]["hop_additions"] = [
            hop("A", 0.02, "kg", "add_to_boil", 60),
            hop("Extract", 3, "ifloz", "add_to_boil", 30),
            hop("C", 10, "g", "add_to_boil", 60),
            hop("D", 10, "g", "add_to_fermentation", 0),
        ]
        recipe_id = await self._import_plannable_recipe()
        self.hass.config.time_zone = "Asia/Yekaterinburg"
        batch_id = await self._create_batch_id(recipe_id, "2026-07-12T21:30:00Z")

        async def read():
            result = await self._batch_command("get", batch_id=batch_id)
            self.assertTrue(result["success"], result)
            return result["result"]

        before = await read()
        self.assertEqual(
            before["edit_form"]["data"]["planned_at"], "2026-07-13T02:30:00"
        )
        rows = before["hop_editor_rows"]
        self.assertEqual(
            [row["correctable"] for row in rows], [True, False, True, False]
        )
        additions = [row["dose"] for row in rows]
        self.assertEqual(
            [dose["in_correction_group"] for dose in additions],
            [True, False, True, False],
        )
        self.assertEqual(additions[0]["grams"], 20)
        self.assertEqual(
            additions[1]["unsupported_amount"], {"value": 3, "unit": "ifloz"}
        )

        passport = await self._command(
            "create",
            namespace="hop_packages",
            facts={
                "name": "B",
                "observed_on": "2026-07-13",
                "declared_aa_pct": 9,
                "purchased": {
                    "value": "2026-07-07",
                    "precision": "day",
                    "source": "reported",
                },
                "industrial_packed": {
                    "value": "2026-01",
                    "precision": "month",
                    "source": "reported",
                },
                "home_storage": {"temperature_c": 20, "packaging": "air"},
            },
        )
        self.assertTrue(passport["success"], passport)
        package_id = passport["result"]["package"]["id"]
        additions[0] = {
            **additions[0],
            "package_id": package_id,
            "variety": "B",
            "grams": 31.5,
        }
        additions[2] = {**additions[2], "package_id": package_id, "variety": "B"}
        args = {
            "batch_id": batch_id,
            "expected_revision": before["revision"],
            "expected_recipe_revision": before["recipe_revision"],
            "additions": additions,
            "package_revisions": {package_id: passport["result"]["revision"]},
        }

        preview = await self._batch_command("preview_hop_calculation", **args)
        self.assertTrue(preview["success"], preview)
        self.assertEqual(
            preview["result"]["draft"]["packages"][package_id]["evaluated_on"],
            "2026-07-13",
        )
        self.assertIn("aging", preview["result"]["draft"]["packages"][package_id])
        self.assertNotIn("hop_plan", (await read())["batch"])

        async def change_passport(revision, name, aa):
            updated = await self._command(
                "update",
                namespace="hop_packages",
                package_id=package_id,
                expected_revision=revision,
                facts={
                    **passport["result"]["package"]["facts"],
                    "name": name,
                    "declared_aa_pct": aa,
                },
            )
            self.assertTrue(updated["success"], updated)
            return updated["result"]["revision"]

        package_revision = await change_passport(
            passport["result"]["revision"], "C", 12
        )
        stale_preview = await self._batch_command("preview_hop_calculation", **args)
        self.assertEqual(stale_preview["error"]["code"], "hop_plan_passport_conflict")
        stale_save = await self._batch_command("save_hop_plan", **args)
        self.assertEqual(stale_save["error"]["code"], "hop_plan_passport_conflict")
        args["package_revisions"][package_id] = package_revision
        wrong_variety = await self._batch_command("save_hop_plan", **args)
        self.assertEqual(wrong_variety["error"]["code"], "hop_plan_passport_conflict")
        self.assertEqual(await read(), before)
        additions[0]["variety"] = "C"
        additions[2]["variety"] = "C"
        saved = await self._batch_command("save_hop_plan", **args)
        self.assertTrue(saved["success"], saved)
        initial_package = saved["result"]["batch"]["hop_plan"]["packages"][package_id]
        self.assertEqual(initial_package["evaluated_on"], "2026-07-13")
        self.assertEqual(initial_package["passport"]["facts"]["name"], "C")
        self.assertNotIn("forecast", saved["result"]["batch"]["hop_plan"])
        await change_passport(package_revision, "D", 13)
        # A reviewed batch revision does not turn a live selection into consent
        # to use a pinned snapshot. Reject the old selection even with the same name.
        collision = {
            **args,
            "expected_revision": saved["result"]["revision"],
            "package_revisions": {package_id: passport["result"]["revision"]},
        }
        for command in ("preview_hop_calculation", "save_hop_plan"):
            refused = await self._batch_command(command, **collision)
            self.assertEqual(refused["error"]["code"], "hop_plan_passport_conflict")
            self.assertEqual(
                refused["error"]["translation_placeholders"]["package_id"], package_id
            )
        self.assertEqual((await read())["revision"], saved["result"]["revision"])
        args["package_revisions"] = {}
        retry = await self._batch_command("save_hop_plan", **args)
        self.assertEqual(retry["error"]["code"], "planning_conflict")
        ready = await read()
        projected = ready["effective_recipe"]["beerjson"]["ingredients"][
            "hop_additions"
        ]
        self.assertEqual(projected[0]["name"], "C")
        self.assertEqual(projected[0]["amount"], {"unit": "g", "value": 31.5})
        self.assertEqual(projected[0]["alpha_acid"], {"unit": "%", "value": 12})

        moved = await self._batch_command(
            "reschedule",
            batch_id=batch_id,
            expected_revision=ready["revision"],
            planned_at="2026-07-20T21:30:00Z",
        )
        self.assertTrue(moved["success"], moved)
        self.assertEqual(
            moved["result"]["batch"]["hop_plan"], ready["batch"]["hop_plan"]
        )
        args["expected_revision"] = moved["result"]["revision"]
        preview = await self._batch_command("preview_hop_calculation", **args)
        self.assertTrue(preview["success"], preview)
        self.assertEqual(
            preview["result"]["draft"]["packages"][package_id]["evaluated_on"],
            "2026-07-21",
        )
        self.assertEqual(preview["result"]["draft"]["additions"], additions)
        self.assertLess(
            preview["result"]["draft"]["packages"][package_id]["aging"]["factor"],
            ready["batch"]["hop_plan"]["packages"][package_id]["aging"]["factor"],
        )
        self.assertEqual(
            (await read())["batch"]["hop_plan"], ready["batch"]["hop_plan"]
        )
        saved = await self._batch_command("save_hop_plan", **args)
        self.assertTrue(saved["success"], saved)
        self.assertEqual(
            saved["result"]["batch"]["hop_plan"], preview["result"]["draft"]
        )
        self.assertEqual((await read())["hop_editor_rows"][0]["original"]["name"], "A")

        async def export_hop():
            exported = await self._batch_command("export", batch_id=batch_id)
            self.assertTrue(exported["success"], exported)
            beerjson = json.loads(exported["result"]["document"])["beerjson"]
            return beerjson["recipes"][0]["ingredients"]["hop_additions"][0]

        before_start = await export_hop()
        self.assertEqual(
            (before_start["name"], before_start["amount"]),
            ("C", {"unit": "g", "value": 31.5}),
        )
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=saved["result"]["revision"],
            expected_recipe_revision=before["recipe_revision"],
        )
        self.assertTrue(started["success"], started)
        history = started["result"]["batch"]
        self.assertEqual(history["hop_plan_at_start"], "plan")
        self.assertEqual(
            history["brew"]["recipe"]["beerjson"]["ingredients"]["hop_additions"][0][
                "name"
            ],
            "A",
        )
        self.assertEqual(await export_hop(), before_start)
        self.assertNotIn("hop_editor_rows", await read())

    async def test_manual_hop_plan_rechecks_recipe_revision_after_draft(self) -> None:
        self.original["ingredients"]["hop_additions"] = [
            {
                "name": "A",
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 20},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 30}},
            }
        ]
        self.original["ibu_estimate"] = {
            "method": "Tinseth",
            "value": {"unit": "IBUs", "value": 30},
        }
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2026-06-30T10:00:00Z")
        args = {
            "batch_id": batch_id,
            "expected_revision": 1,
            "expected_recipe_revision": 1,
            "package_revisions": {},
            "additions": [
                {
                    "recipe_addition_index": 0,
                    "grams": 31,
                    "variety": "A",
                    "in_correction_group": True,
                }
            ],
        }
        accepted = await self._batch_command("save_hop_plan", **args)
        self.assertTrue(accepted["success"], accepted)
        batch = accepted["result"]
        args["expected_revision"] = batch["revision"]
        args["additions"][0]["grams"] = 33
        accept = BatchPlanning.accept_hop_plan

        def reimport_before_write(planning, draft):
            beer = planning._recipe(recipe_id)["beerjson"]
            beer["ibu_estimate"] = {
                "method": "Tinseth",
                "value": {"unit": "IBUs", "value": 35},
            }
            planning._catalog.reimport(
                recipe_id, self._document(beer), 0, expected_revision=1
            )
            return accept(planning, draft)

        with patch.object(BatchPlanning, "accept_hop_plan", reimport_before_write):
            conflict = await self._batch_command("save_hop_plan", **args)
        self.assertEqual(conflict["error"]["code"], "planning_conflict")
        after = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(after["recipe_revision"], 2)
        self.assertEqual(after["revision"], batch["revision"])
        self.assertEqual(after["batch"]["hop_plan"], batch["batch"]["hop_plan"])
        self.assertFalse(after["hop_plan_outdated"])

    async def test_manual_hop_group_orders_relative_steps_on_one_boil_clock(
        self,
    ) -> None:
        self.original["boil"] = {
            "boil_time": {"unit": "min", "value": 60},
            "boil_steps": [
                {
                    "name": name,
                    "ramp_time": {"unit": "min", "value": 0},
                    "step_time": {"unit": "min", "value": 30},
                }
                for name in ("First", "Second")
            ],
        }
        self.original["ingredients"]["hop_additions"] = [
            {
                "name": name,
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 20},
                "timing": {
                    "use": "add_to_boil",
                    "time": {"unit": "min", "value": minutes},
                    **extra,
                },
            }
            for name, minutes, extra in [
                ("First", 5, {"step": 1}),
                ("Second", 10, {"step": 2}),
                ("Same moment", 35, {}),
                ("By pH", 60, {"pH": {"unit": "pH", "value": 5.2}}),
                ("By gravity", 60, {"specific_gravity": {"unit": "sg", "value": 1.05}}),
            ]
        ]
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2026-06-30T10:00:00Z")
        loaded = await self._batch_command("get", batch_id=batch_id)
        self.assertTrue(loaded["success"], loaded)
        rows = loaded["result"]["hop_editor_rows"]
        self.assertEqual(
            [row["dose"]["in_correction_group"] for row in rows],
            [True, False, True, False, False],
        )
        self.assertTrue(all(row["correctable"] for row in rows))

    async def test_start_rejects_recipe_fallback_for_current_hop_plan(self) -> None:
        self.original["ingredients"]["hop_additions"] = [
            {
                "name": "A",
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 20},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 60}},
            }
        ]
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2026-12-07T10:00:00Z")
        storage = self.hass.data[STORAGE]

        def accept_plan(store: DocumentStore):
            planning = BatchPlanning(store, DocumentLoader())
            return planning.accept_hop_plan(
                planning.draft_hop_plan(
                    batch_id,
                    [
                        {
                            "recipe_addition_index": 0,
                            "variety": "B",
                            "grams": 30,
                            "in_correction_group": False,
                        }
                    ],
                    expected_revision=1,
                )
            )

        accepted = await storage.async_run(accept_plan)
        args = {
            "batch_id": batch_id,
            "expected_revision": accepted.revision,
            "expected_recipe_revision": 1,
        }
        refused = await self._batch_command("start", **args, use_recipe_hops=True)
        self.assertEqual(refused["error"]["code"], "invalid_planning")
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)),
            accepted,
        )
        started = await self._batch_command("start", **args)
        self.assertTrue(started["success"], started)
        self.assertEqual(started["result"]["batch"]["hop_plan_at_start"], "plan")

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
            # Use the shipped Russian catalog as the oracle, independently of HA
            # language selection and the sender's template loading and rendering.
            templates = read_json(DATA / "locales" / "ru.json")["tasks"]["preparation"]
            ice_item = templates[ice].format(recipe_name=name)
            water_item = templates[water].format(recipe_name=name)
            water_payload = {
                "entity_id": entity_id,
                "item": water_item,
                "description": "26,13 л",
            }
            self.assertEqual(
                plan["preparation_tasks"],
                [
                    {"kind": ice, "recipe_name": name},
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
                            "item": ice_item,
                        },
                    ),
                    (
                        "todo",
                        "add_item",
                        water_payload,
                    ),
                ],
            )
            self.assertTrue(
                all(call.kwargs["blocking"] for call in add.await_args_list)
            )
            self.assertEqual(
                persisted,
                [
                    ice_item,
                    water_item,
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
            add.assert_awaited_once()
            self.assertEqual(
                add.await_args.args,
                ("todo", "add_item", {**water_payload, "entity_id": renamed}),
            )
            self.assertTrue(add.await_args.kwargs["blocking"])
            self.assertEqual(persisted.count(ice_item), 1)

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
            self.assertEqual(
                read["preparation_tasks"][0], {"kind": ice, "recipe_name": name}
            )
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
        with (
            patch(
                "custom_components.brewery.documents.batch_planning.scale_recipe",
                wraps=scale_recipe,
            ) as scale_call,
            patch(
                "custom_components.brewery.adapters.planning.water_volume_defaults",
                wraps=water_volume_defaults,
            ) as water_call,
            patch(
                "custom_components.brewery.domain.calculations.recipe_scaling.water_volume_defaults",
                wraps=water_volume_defaults,
            ) as scaling_defaults,
            patch(
                "custom_components.brewery.adapters.recipe_diagnostics.water_volume_defaults",
                wraps=water_volume_defaults,
            ) as diagnostic_defaults,
        ):
            current = (await self._batch_command("get", batch_id=batch_id))["result"]
            scale_call.assert_called_once()
            water_call.assert_called_once()
            scaling_defaults.assert_not_called()
            diagnostic_defaults.assert_not_called()
        self.assertEqual(current["effective_recipe"], preview["effective"])
        self.assertEqual(current["edit_form"]["data"]["sparge_water_volume"], sparge)
        self.assertTrue(current["edit_form"]["data"]["scale_recipe"])
        self.assertFalse(current["scaling_outdated"])
        style = {"edition": 2021, "code": "18A", "name": "Blonde Ale"}
        self.assertEqual(current["bjcp_style"], style)
        with patch(
            "custom_components.brewery.documents.batch_planning.scale_recipe",
            wraps=scale_recipe,
        ) as scale_call:
            exported = (await self._batch_command("export", batch_id=batch_id))[
                "result"
            ]
            scale_call.assert_called_once()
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

    async def test_non_grain_batch_and_catalog_style_checks_family_and_edition(self):
        lager = {
            "type": "beer",
            "style_guide": "BJCP 2021",
            "category": "Standard American Beer",
            "category_number": 1,
            "style_letter": "A",
            "name": "American Light Lager",
        }
        polish = {
            "type": "mead",
            "style_guide": "BJCP Mead 2026",
            "category": "Specialty Mead",
            "category_number": 4,
            "style_letter": "C",
            "name": "Polish Mead",
        }
        for kind, style, expected in (
            ("mead", lager, None),
            ("mead", {**lager, "type": "mead"}, None),
            ("mead", {**polish, "type": "beer"}, None),
            ("mead", polish, "M4C"),
            ("extract", lager, "1A"),
        ):
            with self.subTest(kind=kind, style=style):
                self.original.update(
                    type=kind,
                    style=style,
                    original_gravity={"value": 1.15, "unit": "sg"},
                )
                recipe_id = await self._import_plannable_recipe()
                batch_id = await self._create_batch_id(
                    recipe_id, "2090-02-01T10:00:00Z"
                )
                reply = await self._batch_command("get", batch_id=batch_id)
                self.assertTrue(reply["success"], reply)
                plan = reply["result"]
                listed = await self._command("list")
                self.assertTrue(listed["success"], listed)
                row = next(item for item in listed["result"] if item["id"] == recipe_id)
                if expected is None:
                    self.assertNotIn("bjcp_style", plan)
                else:
                    self.assertEqual(plan["bjcp_style"]["code"], expected)
                if kind == "mead":
                    self.assertNotIn("glass", plan)
                    self.assertEqual(row["glass"], "pint")
                    self.assertFalse(
                        any(item["code"] == "bjcp" for item in plan["diagnostics"])
                    )
                else:
                    self.assertEqual(plan["glass"], row["glass"])
                    self.assertNotEqual(row["glass"], "pint")

    async def test_legacy_recipe_summary_checks_recipe_family_without_rewriting(self):
        for kind in ("mead", "all grain"):
            self.original.update(
                type=kind,
                style={
                    "type": "beer",
                    "style_guide": "BJCP 2021",
                    "category": "Standard American Beer",
                    "category_number": 1,
                    "style_letter": "A",
                    "name": "American Light Lager",
                },
            )
            recipe_id = await self._import_plannable_recipe()

            def remove_family(store: DocumentStore, recipe_id: str = recipe_id) -> dict:
                document = store.read("recipe", recipe_id)
                assert document is not None
                _, _, summary = next(
                    row for row in store.list_summaries("recipe") if row[0] == recipe_id
                )
                assert isinstance(summary, dict)
                del summary["style"]["bjcp_family"]
                with store.transaction():
                    store.update(
                        "recipe",
                        recipe_id,
                        document.payload,
                        summary=summary,
                        expected_revision=document.revision,
                    )
                return summary

            storage = self.hass.data[STORAGE]
            legacy = await storage.async_run(remove_family)
            response = await self._command("list")
            self.assertTrue(response["success"], response)
            row = next(item for item in response["result"] if item["id"] == recipe_id)
            self.assertEqual(row["glass"] == "pint", kind == "mead")
            unchanged = await storage.async_run(
                lambda store, recipe_id=recipe_id: next(
                    item
                    for item in store.list_summaries("recipe")
                    if item[0] == recipe_id
                )
            )
            self.assertEqual(unchanged, (recipe_id, row["revision"], legacy))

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
        self.assertEqual(started_read.pop("fermenter_target_l"), 20)
        self.assertEqual(started_read.pop("planned_kettle_post_boil_l"), 20)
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
        self.assertEqual(
            [task["kind"] for task in loaded["preparation_tasks"]].count(
                "freeze_prechiller_ice"
            ),
            1,
        )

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
        self.assertEqual(
            [task["kind"] for task in no_chiller["preparation_tasks"]].count(
                "freeze_prechiller_ice"
            ),
            0,
        )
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
        self.assertEqual(
            [task["kind"] for task in unspecified["preparation_tasks"]].count(
                "freeze_prechiller_ice"
            ),
            0,
        )

        self.assertTrue(
            (await save(3, chiller_type="immersion", use_prechiller=True))["success"]
        )
        before_start = await read()
        self.assertEqual(
            [task["kind"] for task in before_start["preparation_tasks"]].count(
                "freeze_prechiller_ice"
            ),
            1,
        )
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
        self.assertEqual(final_plan, replacement["expected_water_plan"])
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
