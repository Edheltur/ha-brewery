import json
import sqlite3
from contextlib import closing
from pathlib import Path
from sqlite3 import OperationalError
from typing import Any
from unittest.mock import AsyncMock, Mock, patch

from ws_support import _START_MASH, WebSocketTestCase, receive
from ws_support import WebSocketTestCase as CatalogWebSocketTest

from custom_components import brewery
from custom_components.brewery.adapters.planning import active_brews
from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.catalog_projection import (
    batch_summary,
)
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
)
from custom_components.brewery.serialization import strict_json

__all__ = ["_START_MASH", "CatalogWebSocketTest"]


class CatalogAndDeletionWebSocketTest(WebSocketTestCase):
    async def test_recipe_drink_changes_invalidate_live_catalog_after_commit(self):
        fixture = Path(__file__).with_name("fixtures") / "apple-schorle.beerjson.json"
        [source] = json.loads(fixture.read_text())["beerjson"]["recipes"]
        juice = source["ingredients"]["fermentable_additions"]
        source["ingredients"] = {"fermentable_additions": []}
        source.pop("carbonation", None)
        first = await self._command(
            "import", document=self._document(source), position=0
        )
        self.assertTrue(first["success"], first)
        recipe_id = first["result"]["recipe"]["id"]
        other_id = await self._import_plannable_recipe()
        admin, admin_replies = self.client, self.replies
        reader, reader_replies = self._connect(admin=False), self.replies
        reader.async_handle({"id": 1, "type": "brewery/catalog/subscribe"})
        self.assertTrue((await receive(reader_replies))["success"])

        async def catalog():
            queries = []

            def observe(*args, **kwargs):
                connection = connect(*args, **kwargs)
                connection.set_trace_callback(queries.append)
                connection.set_authorizer(
                    lambda action, table, column, *_: (
                        sqlite3.SQLITE_DENY
                        if (action, table, column)
                        == (sqlite3.SQLITE_READ, "documents", "payload")
                        else sqlite3.SQLITE_OK
                    )
                )
                return connection

            previous = self.client, self.replies
            self.client, self.replies = reader, reader_replies
            try:
                with (
                    patch.object(sqlite3, "connect", observe),
                    patch(
                        "custom_components.brewery.domain.storage.sqlite.strict_json.loads",
                        wraps=strict_json.loads,
                    ) as decode,
                ):
                    reply = await self._command("list")
                self.assertTrue(reply["success"], reply)
                [query] = [sql for sql in queries if sql.lstrip().startswith("SELECT")]
                self.assertIn("SELECT document_id, revision, summary", query)
                self.assertEqual(decode.call_count, 2)
                self.assertEqual(
                    [row["id"] for row in reply["result"]],
                    sorted((recipe_id, other_id)),
                )
                return next(row for row in reply["result"] if row["id"] == recipe_id)
            finally:
                self.client, self.replies = previous

        connect = sqlite3.connect
        self.client, self.replies = admin, admin_replies
        before = await catalog()
        self.assertEqual(before["glass"], "tumbler")
        self.assertNotIn("carbonated", before)
        source["ingredients"]["fermentable_additions"] = juice

        async def reimport(revision):
            return await self._command(
                "reimport",
                recipe_id=recipe_id,
                expected_revision=revision,
                document=self._document(source),
                position=0,
            )

        with self._denied_sqlite_commit(), self.assertLogs(self._logger, level="ERROR"):
            self.assertEqual((await reimport(1))["error"]["code"], "unknown_error")
        await self.hass.async_block_till_done()
        self.assertTrue(reader_replies.empty())
        self.assertEqual(await catalog(), before)

        for revision, expected in (
            (1, {"glass": "highball"}),
            (2, {"glass": "highball", "carbonated": True}),
            (3, {"glass": "highball", "carbonated": False}),
        ):
            if revision >= 2:
                source["carbonation"] = 2.5 if revision == 2 else 0
            saved = await reimport(revision)
            self.assertTrue(saved["success"], saved)
            event = await receive(reader_replies)
            self.assertEqual(
                (event["id"], event["type"], event["event"]),
                (1, "event", {"catalogs": ["recipes"]}),
            )
            self.assertEqual(
                await catalog(), {**before, **expected, "revision": revision + 1}
            )
        reader.async_handle_close()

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
            overwrite(
                recipe_id,
                "summary",
                json.dumps({**json.loads(recipe_json), "name": "External label"}),
            )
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
                    overwrite(
                        recipe_id,
                        "summary",
                        json.dumps(
                            {"drink": json.loads(recipe_json)["drink"], **invalid}
                        ),
                    )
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

        self.assertTrue((await receive(reader_replies))["success"])
        self.client, self.replies = admin, admin_replies
        with self._denied_sqlite_commit(), self.assertLogs(self._logger, level="ERROR"):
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
        event = await receive(reader_replies)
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
            self.assertLogs(self._logger, level="ERROR"),
        ):
            failed = await self._command(
                "delete", recipe_id=recipe_id, expected_revision=1
            )
        self.assertEqual(failed["error"]["code"], "unknown_error")
        self.assertTrue((await self._command("get", recipe_id=recipe_id))["success"])
