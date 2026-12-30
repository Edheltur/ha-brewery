import asyncio
import json
from dataclasses import asdict
from pathlib import Path
from shutil import copyfile, copytree
from unittest.mock import patch
from uuid import UUID

from ws_support import DelayedStorageReply, WebSocketTestCase, receive

from custom_components.brewery import async_setup_entry, async_unload_entry
from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.backup import async_post_backup, async_pre_backup
from custom_components.brewery.documents import hop_catalog
from custom_components.brewery.documents.hop_catalog import (
    hop_candidates,
    hop_card_details,
)
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from scripts.catalog_validation.schemas import DATA, SCHEMAS

_FACTS = {"name": "Northern Brewer", "observed_on": "2026-12-26"}


class HopPackageWebSocketTest(WebSocketTestCase):
    async def _package(self, command: str, **fields: object) -> dict:
        return await self._command(command, namespace="hop_packages", **fields)

    async def test_subscribers_follow_confirmed_writes_before_the_writer_ack(
        self,
    ) -> None:
        writer, writer_events = self.client, self.replies
        other = self._connect(admin=True)
        other_events = self.replies
        self.addCleanup(other.async_handle_close)
        for socket, events in ((writer, writer_events), (other, other_events)):
            socket.async_handle({"id": 1, "type": "brewery/hop_packages/subscribe"})
            self.assertTrue((await receive(events))["success"])
            self.assertEqual((await receive(events))["event"]["packages"], [])

        held_results = []
        send_result = type(writer).send_result

        def hold_create_ack(socket, msg_id, result=None):
            if socket is writer and msg_id == 2:
                held_results.append(result)
            else:
                send_result(socket, msg_id, result)

        with patch.object(type(writer), "send_result", hold_create_ack):
            writer.async_handle(
                {"id": 2, "type": "brewery/hop_packages/create", "facts": _FACTS}
            )
            rows = (await receive(other_events))["event"]["packages"]
            self.assertEqual((await receive(writer_events))["event"]["packages"], rows)
            self.assertEqual(held_results, rows)
            self.assertTrue(writer_events.empty())
            (row,) = rows
            package_id = row["package"]["id"]

            # A second authenticated session can modify the committed row while
            # the writer is still waiting for its own successful result.
            self.client, self.replies = other, other_events
            # Keep replies for commands separate from subscription events.
            other.subscriptions.pop(1)()
            conflict = await self._package(
                "delete", package_id=package_id, expected_revision=2
            )
            self.assertEqual(conflict["error"]["code"], "revision_conflict")
            await self.hass.async_block_till_done()
            self.assertTrue(writer_events.empty())
            updated = (
                await self._package(
                    "update",
                    package_id=package_id,
                    expected_revision=1,
                    facts={**_FACTS, "notes": "external"},
                )
            )["result"]
            self.assertEqual(
                (await receive(writer_events))["event"]["packages"], [updated]
            )
            self.assertTrue(
                (
                    await self._package(
                        "delete", package_id=package_id, expected_revision=2
                    )
                )["success"]
            )
            self.assertEqual((await receive(writer_events))["event"]["packages"], [])
            send_result(writer, 2, held_results[0])
            self.assertEqual((await receive(writer_events))["result"], row)
            self.assertTrue(writer_events.empty())

        writer.async_handle_close()
        self.assertFalse(writer.subscriptions)
        await self._package("create", facts=_FACTS)
        await self.hass.async_block_till_done()
        self.assertTrue(writer_events.empty())

    async def test_initial_and_reconnected_subscription_publish_only_latest_snapshot(
        self,
    ):
        storage = self.hass.data[STORAGE]
        expected = []
        for phase in ("initial", "reconnect"):
            with self.subTest(phase=phase):
                storage.hop_catalog.invalidate()
                reader = self._connect(admin=False)
                events = self.replies
                self.addCleanup(reader.async_handle_close)
                self.client = self._connect(admin=True)
                captured, release = asyncio.Event(), asyncio.Event()
                delayed = DelayedStorageReply(storage.async_run, captured, release)
                with patch.object(storage, "async_run", side_effect=delayed.hold_reply):
                    reader.async_handle(
                        {"id": 1, "type": "brewery/hop_packages/subscribe"}
                    )
                    self.assertTrue((await receive(events))["success"])
                    try:
                        await asyncio.wait_for(captured.wait(), 5)
                        self.assertTrue(events.empty())
                        expected.append(
                            (
                                await self._package(
                                    "create", facts={**_FACTS, "notes": phase}
                                )
                            )["result"]
                        )
                        self.assertCountEqual(
                            (await receive(events))["event"]["packages"], expected
                        )
                    finally:
                        release.set()
                    await self.hass.async_block_till_done()
                    self.assertTrue(events.empty())
                    self.assertEqual(list(reader.subscriptions), [1])
                reader.async_handle_close()
                self.assertFalse(reader.subscriptions)

    async def test_late_write_results_follow_newer_external_snapshots(self):
        for command, external in (
            ("create", "update"),
            ("update", "update"),
            ("update", "delete"),
            ("delete", "update_other"),
        ):
            with self.subTest(command=command, external=external):
                await self._late_write_result(command, external)

    async def _late_write_result(self, command, external):
        writer = self._connect(admin=True)
        events = self.replies
        self.addCleanup(writer.async_handle_close)
        self.client = self._connect(admin=True)
        original = (await self._package("create", facts=_FACTS))["result"]
        other_row = (await self._package("create", facts=_FACTS))["result"]
        writer.async_handle({"id": 1, "type": "brewery/hop_packages/subscribe"})
        self.assertTrue((await receive(events))["success"])
        await receive(events)

        send = type(writer).send_result
        held = []

        def send_or_hold(socket, msg_id, result=None):
            if socket is writer and msg_id == 2:
                held.append(result)
            else:
                send(socket, msg_id, result)

        msg = {"id": 2, "type": f"brewery/hop_packages/{command}"}
        if command != "create":
            msg.update(package_id=original["package"]["id"], expected_revision=1)
        if command != "delete":
            msg.update(facts={**_FACTS, "notes": "writer"})
        with patch.object(type(writer), "send_result", send_or_hold):
            writer.async_handle(msg)
            committed = (await receive(events))["event"]["packages"]
            self.assertEqual(len(held), 1)
            self.assertTrue(events.empty())
            target = other_row if external == "update_other" else held[0]
            args = {
                "package_id": target["package"]["id"],
                "expected_revision": target["revision"],
            }
            if external != "delete":
                args["facts"] = {**_FACTS, "notes": "external"}
            result = await self._package(external.split("_")[0], **args)
            self.assertTrue(result["success"])
            latest = [
                row for row in committed if row["package"]["id"] != args["package_id"]
            ]
            if external != "delete":
                latest.append(result["result"])
            self.assertCountEqual((await receive(events))["event"]["packages"], latest)
            send(writer, 2, held[0])
            self.assertEqual((await receive(events))["result"], held[0])
            self.assertTrue(events.empty())
        writer.async_handle_close()

    async def test_search_returns_distinct_explicit_catalog_keys(self) -> None:
        self.client = self._connect(admin=False)
        reply = await self._package("search", name="WFB135")
        self.assertTrue(reply["success"])
        candidates = reply["result"]
        self.assertEqual(len(candidates), 4)
        self.assertEqual(len({entry["key"]["slug"] for entry in candidates}), 4)
        self.assertTrue(all(entry["aa_pct"]["kind"] for entry in candidates))
        self.assertEqual((await self._package("list"))["result"], [])
        saved = await self._package(
            "create", facts=_FACTS, selection=candidates[2]["key"]
        )
        self.assertEqual(
            saved["result"]["package"]["catalog"]["key"], candidates[2]["key"]
        )

    async def test_preview_keeps_partial_facts_and_does_not_write(self) -> None:
        self.client = self._connect(admin=False)
        facts = {
            **_FACTS,
            "declared_aa_pct": 0,
            "industrial_packed": {
                "precision": "month",
                "value": "2026-10",
                "source": "reported",
            },
            "purchased": {
                "precision": "day",
                "value": "2026-12-13",
                "source": "reported",
            },
        }
        preview = (await self._package("preview", facts=facts))["result"]
        self.assertEqual(preview["evaluated_on"], facts["observed_on"])
        self.assertEqual(preview["aging"]["period_days"], [58, 0, 13])
        self.assertEqual(preview["aging"]["remaining_aa"], 0)

        facts["retail_repacked"] = {
            "precision": "month",
            "value": "2026-12",
            "source": "reported",
        }
        preview = (await self._package("preview", facts=facts))["result"]
        self.assertEqual(preview["passport"]["facts"], facts)
        self.assertEqual(preview["aging_version"], "garetz-1/purchase-day-1")
        self.assertEqual(preview["aging"]["retail"], "2026-12-07")
        self.assertEqual(preview["aging"]["purchase"], "2026-12-13")
        self.assertEqual(preview["aging"]["period_days"], [52, 6, 13])
        self.assertEqual(
            preview["aging"]["reported_intervals"][1],
            {"fact": "retail_repacked", "first": "2026-12-01", "last": "2026-12-31"},
        )

        facts["purchased"]["value"] = "2026-11-30"
        preview = (await self._package("preview", facts=facts))["result"]
        self.assertEqual(
            preview["unavailable_reason"], "retail_after_purchase_or_observation"
        )
        self.assertEqual((await self._package("list"))["result"], [])
        stored = (await self._package("create", facts=facts))["result"]
        self.assertEqual(stored["package"]["facts"], facts)
        stale = await self._package(
            "preview",
            facts=facts,
            package_id=stored["package"]["id"],
            expected_revision=2,
        )
        self.assertEqual(stale["error"]["code"], "revision_conflict")

    async def test_exact_purchase_bounds_the_repacking_interval(self) -> None:
        facts = {
            **_FACTS,
            "observed_on": "2026-12-10",
            "retail_repacked": {
                "precision": "month",
                "value": "2026-12",
                "source": "reported",
            },
        }
        for day, retail, home_days in (("05", "03", 5), ("10", "05", 0)):
            with self.subTest(purchase_day=day):
                entered = {
                    **facts,
                    "purchased": {
                        "precision": "day",
                        "value": f"2026-12-{day}",
                        "source": "reported",
                    },
                }
                preview = (await self._package("preview", facts=entered))["result"]
                self.assertEqual(preview["aging"]["purchase"], f"2026-12-{day}")
                self.assertEqual(preview["aging"]["retail"], f"2026-12-{retail}")
                self.assertEqual(preview["aging"]["period_days"][2], home_days)
                stored = (await self._package("create", facts=entered))["result"]
                readback = (
                    await self._package("get", package_id=stored["package"]["id"])
                )["result"]
                self.assertEqual(readback["package"]["facts"], entered)

        for month, purchase, diagnostic in (
            ("2027-01", "2026-12-05", "retail_after_purchase_or_observation"),
            ("2026-12", "2027-02-01", "brew_before_purchase"),
            ("2026-12", None, "missing_purchase"),
        ):
            with self.subTest(purchase=purchase, month=month):
                entered = {
                    **facts,
                    "observed_on": "2027-01-31",
                    "retail_repacked": {**facts["retail_repacked"], "value": month},
                }
                if purchase is not None:
                    entered["purchased"] = {
                        "precision": "day",
                        "value": purchase,
                        "source": "reported",
                    }
                preview = (await self._package("preview", facts=entered))["result"]
                self.assertEqual(preview["passport"]["facts"], entered)
                self.assertEqual(preview["unavailable_reason"], diagnostic)

    async def test_distinct_uuids_facts_and_permissions(self) -> None:
        self.client = self._connect(admin=False)
        self.assertEqual((await self._package("list"))["result"], [])
        facts = {
            **_FACTS,
            "declared_aa_pct": 0,
            "form": {
                "kind": "unsupported",
                "label": "CO₂ extract",
                "source": "reported",
            },
            "growing_origin": {"country_code": "DE"},
            "harvest_year": {"value": 2027, "source": "reported"},
            "industrial_packed": {
                "precision": "month",
                "value": "2027-01",
                "source": "reported",
            },
            "retail_repacked": {
                "precision": "month",
                "value": "2026-11",
                "source": "reported",
            },
            "home_storage": {"temperature_c": -18, "packaging": "vacuum"},
        }
        first, second = [
            (await self._package("create", facts=facts))["result"] for _ in range(2)
        ]
        package_id = first["package"]["id"]
        other_id = second["package"]["id"]
        self.assertEqual(UUID(package_id).version, 4)
        self.assertEqual(UUID(other_id).version, 4)
        self.assertNotEqual(package_id, other_id)
        self.assertEqual(first["package"]["facts"], facts)
        self.assertEqual(second["package"]["facts"], facts)
        self.assertNotIn("catalog", first["package"])
        self.assertEqual(
            (await self._package("get", package_id=package_id))["result"], first
        )
        self.assertCountEqual((await self._package("list"))["result"], [first, second])
        updated = (
            await self._package(
                "update", package_id=package_id, expected_revision=1, facts=_FACTS
            )
        )["result"]
        self.assertEqual(updated["revision"], 2)
        self.assertEqual(updated["package"]["facts"], _FACTS)
        self.assertEqual(
            updated["presets"],
            {
                "home_temperature_c": -18,
                "home_packaging": "vacuum",
                "retail_packaging": "vacuum",
            },
        )
        for invalid_revision in (True, 0, "2"):
            reply = await self._package(
                "update",
                package_id=package_id,
                expected_revision=invalid_revision,
                facts={**_FACTS, "notes": "Invalid revision"},
            )
            self.assertEqual(reply["error"]["code"], "invalid_format")
        self.assertEqual(
            (await self._package("get", package_id=package_id))["result"], updated
        )
        denied = await self._package(
            "delete", package_id=package_id, expected_revision=2
        )
        self.assertEqual(denied["error"]["code"], "unauthorized")
        self.client = self._connect(admin=True)
        conflict = await self._package(
            "delete", package_id=package_id, expected_revision=1
        )
        self.assertEqual(conflict["error"]["code"], "revision_conflict")
        self.assertTrue(
            (await self._package("delete", package_id=package_id, expected_revision=2))[
                "success"
            ]
        )
        missing = await self._package("get", package_id=package_id)
        self.assertEqual(missing["error"]["code"], "hop_package_not_found")
        self.assertEqual((await self._package("list"))["result"], [second])

    async def test_validation_preserves_passport_on_refusal(self) -> None:
        for changes in (
            {"name": " \t"},
            {"observed_on": "2026-02-29"},
            {"declared_aa_pct": True},
            {"declared_aa_pct": -1},
            {
                "purchased": {
                    "precision": "month",
                    "value": "2026-12",
                    "source": "reported",
                }
            },
            {
                "industrial_packed": {
                    "precision": "day",
                    "value": "2026-08-01",
                    "source": "retail_manufacture_assumption",
                }
            },
            {
                "purchased": {
                    "precision": "day",
                    "value": "2026-02-30",
                    "source": "reported",
                }
            },
            {"form": {"kind": "unsupported", "source": "label"}},
            {"growing_origin": {"country_code": "DE", "hemisphere": "south"}},
            {"growing_origin": {"country_code": "ZZ"}},
            {"growing_origin": {"country_code": "US", "hemisphere": "south"}},
            {"growing_origin": {"country_code": "CL", "hemisphere": "north"}},
            {
                "growing_origin": {
                    "place": "Yakima",
                    "source": "reported",
                    "hemisphere": "unknown",
                }
            },
            {"retail_storage": {"temperature_c": -18}},
            {"retail_storage": {"packaging": "air"}},
            {
                "purchased": {
                    "precision": "month",
                    "value": "2026-12",
                    "source": "label",
                }
            },
            {"remaining_aa_pct": 7},
            {"weight_g": 100},
            {"f": 0.9},
        ):
            with self.subTest(changes=changes):
                reply = await self._package("create", facts={**_FACTS, **changes})
                self.assertEqual(reply["error"]["code"], "invalid_hop_package")
        self.assertEqual((await self._package("list"))["result"], [])

    async def test_exact_card_snapshot_survives_catalog_changes(self) -> None:
        key = hop_candidates(name=_FACTS["name"])[0].key
        details = hop_card_details(key)
        selection = asdict(key)
        stale = {**selection, "version": "older"}
        refused = await self._package("create", facts=_FACTS, selection=stale)
        self.assertEqual(refused["error"]["code"], "hop_card_unavailable")
        result = (await self._package("create", facts=_FACTS, selection=selection))[
            "result"
        ]
        package = result["package"]
        self.assertEqual(package["catalog"], asdict(details))
        self.assertEqual(package["facts"], _FACTS)
        package_id = package["id"]
        with patch(
            "custom_components.brewery.documents.hop_packages.hop_card_details",
            return_value=None,
        ) as lookup:
            self.assertEqual(
                (await self._package("get", package_id=package_id))["result"], result
            )
            changed = {
                "package_id": package_id,
                "facts": {**_FACTS, "notes": "Label corrected"},
            }
            saved = (await self._package("update", **changed, expected_revision=1))[
                "result"
            ]
            self.assertEqual(saved["package"]["catalog"], package["catalog"])
            lookup.assert_not_called()
            reply = await self._package(
                "update", **changed, expected_revision=2, selection=stale
            )
            self.assertEqual(reply["error"]["code"], "hop_card_unavailable")
            self.assertEqual(
                (await self._package("get", package_id=package_id))["result"], saved
            )
            cleared = (
                await self._package(
                    "update", **changed, expected_revision=2, selection=None
                )
            )["result"]
            self.assertNotIn("catalog", cleared["package"])

        other_key = hop_candidates(name=_FACTS["name"])[1].key
        replacement = (
            await self._package(
                "update", **changed, expected_revision=3, selection=asdict(other_key)
            )
        )["result"]
        self.assertEqual(
            replacement["package"]["catalog"], asdict(hop_card_details(other_key))
        )
        self.assertEqual(replacement["package"]["facts"], changed["facts"])

    async def test_historical_snapshot_survives_live_schema_upgrade_and_restore(
        self,
    ) -> None:
        original_key = hop_candidates(name=_FACTS["name"])[0].key
        original = (
            await self._package("create", facts=_FACTS, selection=asdict(original_key))
        )["result"]
        package_id = original["package"]["id"]
        snapshot = original["package"]["catalog"]
        self.assertEqual(snapshot["ihgc"]["edition"], "2026")
        self.assertEqual(snapshot, asdict(hop_card_details(original_key)))

        root = Path(self.directory)
        path = root / ".storage" / "brewery" / "brewery.sqlite3"
        backup = root / "2026.sqlite3"
        await async_pre_backup(self.hass)
        try:
            copyfile(path, backup)
        finally:
            await async_post_backup(self.hass)

        schemas = root / "schemas-2027"
        copytree(SCHEMAS, schemas)
        schema_path = schemas / "hops.json"
        live_schema = json.loads(schema_path.read_text(encoding="utf-8"))
        live_schema["$defs"]["ihgc"]["properties"]["edition"]["const"] = "2027"
        live_schema["$defs"]["source"]["properties"]["ihgc_code_edition"]["const"] = (
            "2026"
        )
        schema_path.write_text(json.dumps(live_schema), encoding="utf-8")
        loader = DocumentLoader(schemas)
        archived_data = (DATA / "hops.json").read_text(encoding="utf-8")
        with self.assertRaises(DocumentValidationError):
            loader.hops(archived_data)
        new_data = json.loads(archived_data)
        new_data["ihgc"].update(edition="2027", sha256="1" * 64)
        new_data["source"].update(
            produced_at="2027-01-03T00:00:00Z",
            ihgc_code_edition="2026",
            sha256="2" * 64,
        )
        new_data["storage_conditions"] = "Updated test protocol"
        card = next(
            card for card in new_data["cards"] if card["slug"] == original_key.slug
        )
        card.update(
            aa_pct={"kind": "point", "value": 21}, ba_pct={"kind": "point", "value": 10}
        )
        card["storage"]["loss_pct"] = {"kind": "point", "value": 81}
        catalog_path = root / "hops-2027.json"
        catalog_path.write_text(json.dumps(new_data), encoding="utf-8")
        with self.assertRaises(DocumentValidationError):
            DocumentLoader().hops(catalog_path.read_text(encoding="utf-8"))

        hop_catalog._catalog.cache_clear()
        self.addCleanup(hop_catalog._catalog.cache_clear)
        with (
            patch.object(hop_catalog, "_DATA", catalog_path),
            patch(
                "custom_components.brewery.documents.schema_loader._packaged_loader",
                loader,
            ),
        ):
            self.assertIsNone(hop_card_details(original_key))
            new_key = next(
                item.key
                for item in hop_candidates(name=_FACTS["name"])
                if item.key.slug == original_key.slug
            )
            self.assertNotEqual(new_key, original_key)
            self.assertEqual(
                (await self._package("get", package_id=package_id))["result"], original
            )
            self.assertEqual((await self._package("list"))["result"], [original])

            facts = {**_FACTS, "notes": "Label amended in 2027"}
            updated = (
                await self._package(
                    "update", package_id=package_id, expected_revision=1, facts=facts
                )
            )["result"]
            self.assertEqual(updated["package"]["catalog"], snapshot)
            self.assertEqual((await self._package("list"))["result"], [updated])
            cleared = (
                await self._package(
                    "update",
                    package_id=package_id,
                    expected_revision=2,
                    facts=facts,
                    selection=None,
                )
            )["result"]
            self.assertNotIn("catalog", cleared["package"])

            self.assertTrue(await async_unload_entry(self.hass, self.entry))
            backup.replace(path)
            self.assertTrue(await async_setup_entry(self.hass, self.entry))
            self.assertEqual(
                (await self._package("get", package_id=package_id))["result"], original
            )
            self.assertEqual((await self._package("list"))["result"], [original])
            replaced = (
                await self._package(
                    "update",
                    package_id=package_id,
                    expected_revision=1,
                    facts=facts,
                    selection=asdict(new_key),
                )
            )["result"]
            self.assertEqual(
                replaced["package"]["catalog"],
                {
                    "key": asdict(new_key),
                    "card": card,
                    "source": new_data["source"],
                    "ihgc": new_data["ihgc"],
                    "storage_conditions": new_data["storage_conditions"],
                },
            )
            self.assertEqual(replaced["package"]["facts"], facts)
            self.assertEqual((await self._package("list"))["result"], [replaced])

        for section, field, value in (
            ("ihgc", "edition", "unknown"),
            ("ihgc", "sha256", "bad checksum"),
            ("card", "aa_pct", {"kind": "point", "value": 101}),
            ("source", "extra", "unexpected"),
        ):
            with self.subTest(section=section, field=field):
                invalid = {**snapshot, section: {**snapshot[section], field: value}}
                with self.assertRaises(DocumentValidationError):
                    loader.hop_package(
                        json.dumps({**original["package"], "catalog": invalid})
                    )

    async def test_update_and_delete_reject_missing_revision(self) -> None:
        original = (await self._package("create", facts=_FACTS))["result"]
        package_id = original["package"]["id"]
        for command, args in (("update", {"facts": _FACTS}), ("delete", {})):
            with self.subTest(command=command):
                reply = await self._package(command, package_id=package_id, **args)
                self.assertEqual(reply["error"]["code"], "invalid_format")
        self.assertEqual(
            (await self._package("get", package_id=package_id))["result"], original
        )

    async def test_conflicting_writers_and_rollback(self) -> None:
        original = (await self._package("create", facts=_FACTS))["result"]
        package_id = original["package"]["id"]
        with self._denied_sqlite_commit():
            for command, args in (
                ("create", {"facts": _FACTS}),
                (
                    "update",
                    {
                        "package_id": package_id,
                        "expected_revision": 1,
                        "facts": {**_FACTS, "declared_aa_pct": 0},
                    },
                ),
                ("delete", {"package_id": package_id, "expected_revision": 1}),
            ):
                with self.subTest(command=command):
                    reply = await self._package(command, **args)
                    self.assertEqual(reply["error"]["code"], "unknown_error")
        self.assertEqual((await self._package("list"))["result"], [original])

        response_queues = []
        for notes in ("first", "second"):
            client = self._connect(admin=False)
            response_queues.append(self.replies)
            client.async_handle(
                {
                    "id": 1,
                    "type": "brewery/hop_packages/update",
                    "package_id": package_id,
                    "expected_revision": 1,
                    "facts": {**_FACTS, "notes": notes},
                }
            )
        replies = await asyncio.gather(*(receive(queue) for queue in response_queues))
        (winner,) = (reply["result"] for reply in replies if reply["success"])
        (loser,) = (reply["error"] for reply in replies if not reply["success"])
        self.assertEqual(loser["code"], "revision_conflict")
        self.assertEqual(winner["revision"], 2)
        self.client = self._connect(admin=False)
        self.assertEqual(
            (await self._package("get", package_id=package_id))["result"], winner
        )

    async def test_legacy_recipe_and_batch_and_passport_restore_together(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2090-01-01T10:00:00+05:00")
        recipe_before = (await self._command("get", recipe_id=recipe_id))["result"]
        batch_before = (await self._batch_command("get", batch_id=batch_id))["result"]
        selection = asdict(hop_candidates(name=_FACTS["name"])[0].key)
        passport = (await self._package("create", facts=_FACTS, selection=selection))[
            "result"
        ]
        package_id = passport["package"]["id"]
        passport = (
            await self._package(
                "update",
                package_id=package_id,
                expected_revision=1,
                facts={**_FACTS, "declared_aa_pct": 0},
            )
        )["result"]
        root = Path(self.directory)
        path = root / ".storage" / "brewery" / "brewery.sqlite3"
        backup = root / "backup.sqlite3"
        await async_pre_backup(self.hass)
        try:
            copyfile(path, backup)
        finally:
            await async_post_backup(self.hass)
        self.assertTrue(
            (await self._package("delete", package_id=package_id, expected_revision=2))[
                "success"
            ]
        )
        self.assertEqual(
            (await self._command("get", recipe_id=recipe_id))["result"], recipe_before
        )
        self.assertEqual(
            (await self._batch_command("get", batch_id=batch_id))["result"],
            batch_before,
        )
        self.assertTrue(await async_unload_entry(self.hass, self.entry))
        backup.replace(path)
        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        self.assertEqual(
            (await self._package("get", package_id=package_id))["result"], passport
        )
        self.assertEqual(
            (await self._command("get", recipe_id=recipe_id))["result"], recipe_before
        )
        self.assertEqual(
            (await self._batch_command("get", batch_id=batch_id))["result"],
            batch_before,
        )
