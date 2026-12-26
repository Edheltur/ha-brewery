import asyncio
import json
import sqlite3
from contextlib import closing
from typing import Any
from unittest.mock import patch

from homeassistant.components.websocket_api import (
    async_register_command,
)
from homeassistant.components.websocket_api.commands import handle_unsubscribe_events
from ws_support import _START_MASH, WebSocketTestCase

from custom_components.brewery.adapters.planning import active_brews
from custom_components.brewery.adapters.websocket import STORAGE
from scripts.catalog_validation.schemas import load_validators


class SubscriptionWebSocketTest(WebSocketTestCase):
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
