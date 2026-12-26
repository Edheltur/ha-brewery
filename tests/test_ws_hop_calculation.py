"""Read-only hop calculation and cancellation at the HA WS boundary."""

import asyncio
from threading import Event
from unittest.mock import patch

from homeassistant.auth.models import User
from homeassistant.components import websocket_api
from homeassistant.components.websocket_api.commands import handle_ping
from ws_support import WebSocketTestCase, receive

from custom_components.brewery.adapters import websocket
from custom_components.brewery.adapters.hop_calculation import calculate_hop_draft


class HopCalculationWebSocketTest(WebSocketTestCase):
    async def _draft(self):
        self.original["batch_size"] = {"unit": "l", "value": 25}
        self.original["original_gravity"] = {"unit": "sg", "value": 1.05}
        self.original["boil"] = {
            "boil_time": {"unit": "min", "value": 60},
            "pre_boil_size": {"unit": "l", "value": 28},
        }
        self.original["ingredients"]["hop_additions"] = [
            {
                "name": "A",
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 20},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 60}},
            }
        ]
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2026-07-14T10:00:00Z")
        updated = await self._batch_command(
            "patch_cooling",
            batch_id=batch_id,
            expected_revision=1,
            changes={"chiller_type": "plate"},
        )
        self.assertTrue(updated["success"], updated)
        passport = await self._command(
            "create",
            namespace="hop_packages",
            facts={
                "name": "B",
                "declared_aa_pct": 5,
                "observed_on": "2026-07-13",
                "purchased": {
                    "value": "2026-07-13",
                    "precision": "day",
                    "source": "label",
                },
                "industrial_packed": {
                    "value": "2026-01-01",
                    "precision": "day",
                    "source": "label",
                },
            },
        )
        self.assertTrue(passport["success"], passport)
        package = passport["result"]
        package_id = package["package"]["id"]
        return {
            "batch_id": batch_id,
            "expected_revision": updated["result"]["revision"],
            "expected_recipe_revision": 1,
            "refresh_aging": False,
            "package_revisions": {package_id: package["revision"]},
            "additions": [
                {
                    "recipe_addition_index": 0,
                    "grams": 31.5,
                    "variety": "B",
                    "package_id": package_id,
                    "in_correction_group": True,
                }
            ],
        }, recipe_id

    async def test_preview_and_search_are_read_only_and_save_never_searches(self):
        request, _ = await self._draft()
        self.client = self._connect(admin=False)
        storage = self.hass.data[websocket.STORAGE]

        async def read():
            return await storage.async_run(
                lambda store: store.read("batch", request["batch_id"])
            )

        before = await read()
        preview = await self._batch_command("preview_hop_calculation", **request)
        self.assertTrue(preview["success"], preview)
        self.assertEqual(preview["result"]["target"]["status"], "available")
        self.assertEqual(preview["result"]["current"]["status"], "available")
        self.assertNotIn("label", preview["result"])
        with patch(
            "custom_components.brewery.adapters.hop_calculation._SEARCH_EVALUATIONS", 0
        ):
            search = await self._batch_command("search_hop_calculation", **request)
        self.assertTrue(search["success"], search)
        self.assertEqual(search["result"]["label"]["status"], "budget")
        self.assertEqual(search["result"]["current"], preview["result"]["current"])
        self.assertEqual(await read(), before)
        with patch.object(websocket, "calculate_hop_draft", side_effect=AssertionError):
            save = await self._batch_command("save_hop_plan", **request)
        self.assertTrue(save["success"], save)
        plan = save["result"]["batch"]["hop_plan"]
        self.assertEqual(plan["unavailable_reason"], "manual_plan")
        self.assertNotIn("forecast", plan)
        stale = await self._batch_command("preview_hop_calculation", **request)
        self.assertEqual(stale["error"]["code"], "planning_conflict")

    async def test_cancelled_a_keeps_the_worker_slot_until_exit(self):
        request_a, recipe_id = await self._draft()
        batch_b = await self._create_batch_id(recipe_id, "2026-07-15T10:00:00Z")
        request_b = {**request_a, "batch_id": batch_b, "expected_revision": 1}
        websocket_api.async_register_command(self.hass, handle_ping)
        client_a = self._connect(admin=False)
        self.client = self._connect(admin=False)
        entered = asyncio.Event()
        unblock = Event()
        started = []
        handler_tasks = []
        loop = asyncio.get_running_loop()
        calculate = websocket._async_hop_calculation

        async def capture(*args):
            handler_tasks.append(asyncio.current_task())
            return await calculate(*args)

        def worker(draft, search):
            started.append(draft.batch_id)
            if draft.batch_id == request_a["batch_id"]:
                loop.call_soon_threadsafe(entered.set)
                if not unblock.wait(10):
                    raise AssertionError("A was not released")
            return calculate_hop_draft(draft, search)

        with (
            patch.object(websocket, "_async_hop_calculation", capture),
            patch.object(websocket, "calculate_hop_draft", worker),
        ):
            client_a.async_handle(
                {"id": 1, "type": "brewery/batches/search_hop_calculation", **request_a}
            )
            try:
                await entered.wait()
                live = self.hass.data[websocket._HOP_SEARCH]
                client_a.async_handle_close()
                handler_tasks[0].cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await handler_tasks[0]
                self.assertFalse(live.done())
                busy = await self._batch_command("search_hop_calculation", **request_b)
                self.assertEqual(busy["error"]["code"], "hop_calculation_busy")
                ping_id = self.client.last_id + 1
                self.client.async_handle({"id": ping_id, "type": "ping"})
                self.assertEqual(
                    await receive(self.replies), {"id": ping_id, "type": "pong"}
                )
                read = await self._batch_command("get", batch_id=batch_b)
                self.assertTrue(read["success"])
                self.assertFalse(live.done())
                self.assertEqual(started, [request_a["batch_id"]])
            finally:
                unblock.set()
            await live
            self.assertEqual(started, [request_a["batch_id"]])
            result = await self._batch_command("search_hop_calculation", **request_b)
            self.assertTrue(result["success"], result)
            self.assertEqual(started, [request_a["batch_id"], batch_b])

    async def test_late_result_conflicts_after_a_concurrent_batch_edit(self):
        request, _ = await self._draft()
        entered = asyncio.Event()
        unblock = Event()
        loop = asyncio.get_running_loop()
        original_client, original_replies = self.client, self.replies

        def worker(draft, search):
            loop.call_soon_threadsafe(entered.set)
            if not unblock.wait(10):
                raise AssertionError("A was not released")
            return calculate_hop_draft(draft, search)

        with patch.object(websocket, "calculate_hop_draft", worker):
            original_client.async_handle(
                {
                    "id": original_client.last_id + 1,
                    "type": "brewery/batches/preview_hop_calculation",
                    **request,
                }
            )
            try:
                await asyncio.wait_for(entered.wait(), 10)
                self.client = self._connect(admin=False)
                change = await self._batch_command(
                    "reschedule",
                    batch_id=request["batch_id"],
                    expected_revision=request["expected_revision"],
                    planned_at="2026-07-16T10:00:00Z",
                )
                self.assertTrue(change["success"], change)
            finally:
                unblock.set()
            late = await receive(original_replies)
            self.assertEqual(late["error"]["code"], "planning_conflict")

    async def test_kinetic_budget_refuses_preview_and_search_without_a_proof(self):
        request, _ = await self._draft()
        with patch(
            "custom_components.brewery.adapters.hop_calculation._KINETIC_WORK", 1
        ):
            for operation in ("preview", "search"):
                response = await self._batch_command(
                    f"{operation}_hop_calculation", **request
                )
                self.assertTrue(response["success"], response)
                result = response["result"]
                self.assertEqual(result["target"], {"status": "budget"})
                self.assertEqual(result["current"], {"status": "budget"})
                self.assertNotIn("label", result)

    async def test_expired_request_never_launches_or_retries(self):
        request, _ = await self._draft()
        with (
            patch.object(websocket, "_HOP_CALCULATION_TTL", 0),
            patch.object(websocket, "calculate_hop_draft") as calculate,
        ):
            expired = await self._batch_command("search_hop_calculation", **request)
            self.assertEqual(expired["error"]["code"], "hop_calculation_stale")
            calculate.assert_not_called()
        current = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(current["result"]["revision"], request["expected_revision"])

    async def test_result_is_discarded_after_session_credentials_change(self):
        request, _ = await self._draft()
        self.client = self._connect(admin=False)
        client = self.client
        changed = Event()
        loop = asyncio.get_running_loop()

        def renew_session():
            client.user = User(name="Another brewer", perm_lookup=None, is_active=True)
            changed.set()

        def worker(draft, search):
            loop.call_soon_threadsafe(renew_session)
            if not changed.wait(10):
                raise AssertionError("Session did not change")
            return calculate_hop_draft(draft, search)

        with patch.object(websocket, "calculate_hop_draft", worker):
            response = await self._batch_command("preview_hop_calculation", **request)
        self.assertEqual(response["error"]["code"], "hop_calculation_stale")
        current = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(current["result"]["revision"], request["expected_revision"])
