"""Directed spunding history through registered Home Assistant WebSocket commands."""

import asyncio
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from brew_fixtures import completed_brew_batch
from ws_support import WebSocketTestCase

from custom_components import brewery
from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.documents.schema_loader import packaged_loader


class SpundingSessionTest(WebSocketTestCase):
    async def test_spunding_pressure_is_independent_and_history_survives_reconnect(
        self,
    ):
        self.hass.config_entries.async_entries = lambda _domain: []
        for temperature, expected in ((12, 1.234381), (20, 1.874149), (25, 2.340503)):
            reply = await self._command(
                "calculate",
                namespace="carbonation",
                temperature_c=temperature,
                target_vols=2.4,
            )
            self.assertTrue(reply["success"], reply)
            self.assertAlmostEqual(
                reply["result"]["recommended_pressure_bar"], expected, places=6
            )

        batch = completed_brew_batch()
        transfer = next(
            row for row in batch["brew"]["journal"] if row["type"] == "transfer"
        )
        transfer["fermentation_entry_id"] = "linked-fermentation"
        before = datetime.now(UTC) - timedelta(minutes=10)
        transfer["occurred_at"] = (before - timedelta(minutes=1)).isoformat()
        started = before.isoformat()
        cooled = (before + timedelta(minutes=2)).isoformat()
        finished = (before + timedelta(minutes=4)).isoformat()
        legacy = {"id": "legacy", "method": "spunding"}
        batch["carbonations"] = [
            legacy,
            {
                "id": "portion-A",
                "method": "spunding",
                "started_at": started,
                "target_vols": 2.4,
                "volume_l": 15,
                "fermentation_anchor_id": transfer["id"],
                "facts": [],
            },
        ]

        def insert(store):
            with store.transaction():
                store.insert("batch", batch["id"], batch, summary=batch_summary(batch))

        await self.hass.data[STORAGE].async_run(insert)

        async def command(name, **values):
            return await self._command(
                name, namespace="carbonation", batch_id=batch["id"], **values
            )

        async def save(session, revision):
            return await command(
                "save",
                session_id=session["id"],
                session=session,
                expected_revision=revision,
            )

        snapshot = await command("get")
        self.assertTrue(snapshot["success"], snapshot)
        revision = snapshot["result"]["revision"]
        spunding = {
            "id": "portion-A",
            "method": "spunding",
            "started_at": started,
            "target_vols": 2.4,
            "volume_l": 15,
            "facts": [
                {
                    "id": "warm",
                    "at": started,
                    "kind": "temperature_reading",
                    "temperature_c": 20,
                },
                {
                    "id": "manual",
                    "at": started,
                    "kind": "gravity_reading",
                    "sg_20_20": 1.021,
                },
                {
                    "id": "cold",
                    "at": cooled,
                    "kind": "temperature_reading",
                    "temperature_c": 12,
                },
                {
                    "id": "gauge",
                    "at": cooled,
                    "kind": "pressure_reading",
                    "pressure_bar": 1.1,
                },
            ],
        }

        async def start(session, name="start_spunding"):
            return await command(
                "execute",
                session_id=session["id"],
                command=name,
                payload={"session": session},
                expected_revision=revision,
                confirm_skips=False,
            )

        for candidate, name, reason in (
            (
                {
                    **spunding,
                    "id": "invalid-anchor",
                    "fermentation_anchor_id": "another-batch",
                },
                "start_spunding",
                "Expected a linked fermentation of this batch",
            ),
            (
                {**spunding, "id": "invalid-forced", "method": "forced"},
                "start_continuous",
                "Manual gravity belongs to a spunding session",
            ),
        ):
            with self.subTest(candidate=candidate["id"]):
                rejected = await start(candidate, name)
                self.assertEqual(
                    rejected["error"]["code"], "invalid_carbonation", rejected
                )
                self.assertEqual(rejected["error"]["message"], reason)
                self.assertEqual((await command("get"))["result"], snapshot["result"])
        spunding["fermentation_anchor_id"] = transfer["id"]
        started_reply = await start(
            {**spunding, "id": "linked-portion", "facts": spunding["facts"][:2]}
        )
        self.assertTrue(started_reply["success"], started_reply)
        linked = started_reply["result"]["batch"]["carbonations"][-1]
        self.assertEqual(linked["fermentation_anchor_id"], transfer["id"])
        self.assertEqual(linked["facts"], spunding["facts"][:2])
        self.assertEqual(
            linked["process_execution"]["entries"][0]["stage"], "setting_spunding"
        )
        self.assertEqual(started_reply["result"]["revision"], revision + 1)
        revision = started_reply["result"]["revision"]
        empty = {**spunding, "facts": []}
        created = await save(empty, revision)
        self.assertTrue(created["success"], created)
        empty_snapshot = created["result"]
        revision = empty_snapshot["revision"]
        for invalid in (
            {**empty, "started_at": (before - timedelta(minutes=2)).isoformat()},
            {**empty, "fermentation_anchor_id": "different"},
            {**empty, "facts": [{**spunding["facts"][1], "sg_20_20": 2}]},
            *(
                {
                    **empty,
                    "facts": [{"id": kind, "at": started, "kind": kind, **values}],
                }
                for kind, values in (
                    ("regulator_setting", {"pressure_bar": 1}),
                    ("regulator_disconnected", {}),
                    ("co2_added", {"pressure_after_bar": 1}),
                )
            ),
        ):
            rejected = await save(invalid, revision)
            self.assertEqual(rejected["error"]["code"], "invalid_carbonation")
            self.assertEqual((await command("get"))["result"], empty_snapshot)
        edited = await save({**empty, "started_at": transfer["occurred_at"]}, revision)
        self.assertTrue(edited["success"], edited)
        revision = edited["result"]["revision"]
        saved = await save(spunding, revision)
        self.assertTrue(saved["success"], saved)
        self.assertEqual(
            (await save(spunding, revision))["error"]["code"], "revision_conflict"
        )
        # Keep a second reading in the same display minute while deleting its peer.
        revision = saved["result"]["revision"]
        gauge = spunding["facts"][-1]
        second = {**gauge, "id": "second-gauge", "pressure_bar": 0.9}
        with_second = {**spunding, "facts": [*spunding["facts"], second]}
        saved = await save(with_second, revision)
        self.assertTrue(saved["success"], saved)
        store = self.hass.data[STORAGE]
        run = store.async_run
        entered = asyncio.Event()
        release = asyncio.Event()

        async def hold(*args, **kwargs):
            entered.set()
            await release.wait()
            return await run(*args, **kwargs)

        with patch.object(type(store), "async_run", side_effect=hold):
            async with asyncio.TaskGroup() as group:
                stale = group.create_task(save(spunding, revision))
                try:
                    await asyncio.wait_for(entered.wait(), 2)
                    self.assertFalse(stale.done())
                finally:
                    release.set()
        self.assertEqual(stale.result()["error"]["code"], "revision_conflict")
        self.assertEqual((await command("get"))["result"], saved["result"])
        revision = saved["result"]["revision"]
        saved = await save(spunding, revision)
        self.assertTrue(saved["success"], saved)
        readback = (await command("get"))["result"]
        self.assertEqual(readback["revision"], revision + 1)
        self.assertEqual(readback["batch"]["carbonations"], [legacy, spunding, linked])

        revision = saved["result"]["revision"]
        spunding["ended_at"] = finished
        spunding["final_measurements"] = {"note": "Cooled before switching CO₂ source"}
        saved = await save(spunding, revision)
        self.assertTrue(saved["success"], saved)
        forced = {
            "id": "top-up",
            "method": "forced",
            "started_at": finished,
            "target_vols": 2.4,
        }
        saved = await command(
            "execute",
            session_id=forced["id"],
            command="start_continuous",
            payload={"session": forced},
            expected_revision=saved["result"]["revision"],
            confirm_skips=False,
        )
        self.assertTrue(saved["success"], saved)
        forced = saved["result"]["batch"]["carbonations"][-1]
        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        self.assertTrue(await brewery.async_setup_entry(self.hass, self.entry))
        self.client = self._connect(admin=True)
        recovered = await command("get")
        self.assertEqual(
            recovered["result"]["batch"]["carbonations"],
            [legacy, spunding, linked, forced],
        )

    async def test_spunding_check_evidence_is_local_to_each_entry(self):
        self.hass.config_entries.async_entries = lambda _domain: []
        batch = completed_brew_batch()
        batch["carbonations"] = [
            {
                "id": "legacy-active",
                "method": "spunding",
                "started_at": (datetime.now(UTC) - timedelta(minutes=5)).isoformat(),
                "facts": [],
            }
        ]
        await self.hass.data[STORAGE].async_run(
            lambda store: store.insert(
                "batch", batch["id"], batch, summary=batch_summary(batch)
            )
        )

        async def command(name, **values):
            return await self._command(
                name, namespace="carbonation", batch_id=batch["id"], **values
            )

        snapshot = (await command("get"))["result"]
        legacy = snapshot["batch"]["carbonations"][0]
        self.assertEqual(
            snapshot["spunding_processes"]["legacy-active"]["commands"],
            [
                {
                    "name": "adopt_spunding",
                    "stages": ["setting_spunding", "spunding", "checking"],
                }
            ],
        )

        async def execute(
            name, entry, payload=None, *, confirm=False, error=None, revision=None
        ):
            nonlocal snapshot
            parameters = {
                "session_id": "portion",
                "command": name,
                "payload": {"entry_id": entry, **(payload or {})},
                "expected_revision": snapshot["revision"]
                if revision is None
                else revision,
                "confirm_skips": confirm,
            }
            reply = await command("execute", **parameters)
            if error is not None:
                self.assertEqual(reply["error"]["code"], error, reply)
                self.assertEqual((await command("get"))["result"], snapshot)
                return
            self.assertTrue(reply["success"], reply)
            snapshot = reply["result"]
            self.assertEqual(snapshot["batch"]["carbonations"][0], legacy)

        async def refuse_save(candidate, reason):
            rejected = await command(
                "save",
                session_id=candidate["id"],
                expected_revision=snapshot["revision"],
                session=candidate,
            )
            self.assertEqual(rejected["error"]["code"], "invalid_carbonation", rejected)
            self.assertEqual(rejected["error"]["message"], reason)
            self.assertEqual((await command("get"))["result"], snapshot)

        await refuse_save(
            {"id": "portion", "method": "spunding", "started_at": legacy["started_at"]},
            "Start the carbonation process through execute",
        )
        await execute(
            "start_spunding",
            "setup",
            {
                "session": {
                    "id": "portion",
                    "method": "spunding",
                    "target_vols": 2.4,
                }
            },
        )
        self.assertEqual(
            snapshot["spunding_processes"]["portion"]["commands"],
            [{"name": "confirm_spunding", "skipped_actions": []}],
        )
        setup_revision = snapshot["revision"]
        await execute(
            "confirm_spunding",
            "holding",
            {"from_entry_id": "setup", "pressure_bar": -1},
            error="invalid_format",
        )
        await execute(
            "confirm_spunding",
            "holding",
            {"from_entry_id": "setup", "pressure_bar": 0, "note": "unexpected"},
            error="invalid_carbonation",
        )
        setting_payload = {"from_entry_id": "setup", "pressure_bar": 0}
        await execute("confirm_spunding", "holding", setting_payload)
        await execute(
            "confirm_spunding",
            "holding",
            setting_payload,
            revision=setup_revision,
            error="revision_conflict",
        )
        await execute(
            "confirm_spunding", "holding", setting_payload, error="invalid_carbonation"
        )
        portion = snapshot["batch"]["carbonations"][1]
        setting = portion["facts"][0]
        self.assertEqual(
            (setting["kind"], setting["pressure_bar"]), ("spunding_setting", 0)
        )
        holding = portion["process_execution"]["entries"][-1]
        self.assertEqual(holding["effect_fact"], setting)
        self.assertEqual(holding["at"], setting["at"])

        await refuse_save(
            {**portion, "started_at": legacy["started_at"]},
            "The process owns the session timeline",
        )
        forged = deepcopy(portion)
        forged["process_execution"]["entries"][0]["id"] = "forged"
        await refuse_save(
            forged, "The carbonation process can only change through execute"
        )

        await execute("check", "check-1", {"from_entry_id": "holding"})
        skips = [
            {"name": name, "skipped_actions": ["check_pressure"]}
            for name in ("continue_spunding", "finish")
        ]
        self.assertEqual(snapshot["spunding_processes"]["portion"]["commands"], skips)
        for name in ("continue_spunding", "finish"):
            await execute(
                name,
                "rejected",
                {"from_entry_id": "check-1"},
                error="confirmation_required",
            )
        await execute(
            "continue_spunding", "holding-2", {"from_entry_id": "check-1"}, confirm=True
        )
        await execute("check", "check-2", {"from_entry_id": "holding-2"})
        await execute(
            "finish",
            "rejected",
            {"from_entry_id": "check-1"},
            confirm=True,
            error="invalid_carbonation",
        )

        portion = snapshot["batch"]["carbonations"][1]
        reading = {
            "id": "current-gauge",
            "kind": "pressure_reading",
            "at": portion["process_execution"]["entries"][-1]["at"],
            "pressure_bar": 0,
            "temperature_c": 4,
        }
        saved = await command(
            "save",
            session_id="portion",
            expected_revision=snapshot["revision"],
            session={**portion, "facts": [setting, reading]},
        )
        self.assertTrue(saved["success"], saved)
        snapshot = saved["result"]
        self.assertEqual(
            snapshot["spunding_processes"]["portion"]["commands"],
            [
                {"name": name, "skipped_actions": []}
                for name in ("continue_spunding", "finish")
            ],
        )
        await execute("continue_spunding", "holding-3", {"from_entry_id": "check-2"})
        continued = snapshot["batch"]["carbonations"][1]["process_execution"][
            "entries"
        ][-1]
        self.assertEqual(
            continued["check_fact"], {**reading, "stage_entry_id": "check-2"}
        )
        await execute("check", "check-3", {"from_entry_id": "holding-3"})
        self.assertEqual(snapshot["spunding_processes"]["portion"]["commands"], skips)

        portion = snapshot["batch"]["carbonations"][1]
        final = {
            **reading,
            "id": "final-gauge",
            "at": portion["process_execution"]["entries"][-1]["at"],
        }
        saved = await command(
            "save",
            session_id="portion",
            expected_revision=snapshot["revision"],
            session={**portion, "facts": [*portion["facts"], final]},
        )
        self.assertTrue(saved["success"], saved)
        snapshot = saved["result"]
        await execute(
            "finish", "done", {"from_entry_id": "check-3", "note": "Recorded"}
        )
        portion = snapshot["batch"]["carbonations"][1]
        self.assertEqual(
            portion["final_measurements"],
            {"note": "Recorded", "pressure_bar": 0, "temperature_c": 4},
        )
        terminal = portion["process_execution"]["entries"][-1]
        self.assertEqual(terminal["final_fact"], {**final, "stage_entry_id": "check-3"})
        self.assertEqual(terminal["at"], portion["ended_at"])
        self.assertEqual((await command("get"))["result"], snapshot)
        saved = await command(
            "save",
            session_id="portion",
            expected_revision=snapshot["revision"],
            session={**portion, "facts": [setting]},
        )
        self.assertTrue(saved["success"], saved)
        self.assertEqual(
            (await command("get"))["result"]["batch"]["carbonations"][1][
                "process_execution"
            ],
            portion["process_execution"],
        )

        reloaded = (await command("get"))["result"]["batch"]
        loader = packaged_loader()
        self.assertEqual(loader.batch_payload(reloaded), reloaded)
        self.assertEqual(reloaded["carbonations"][1]["facts"], [setting])
        for entry_id, fact_key, patch_values, skipped, reason in (
            (
                "holding",
                "effect_fact",
                {"kind": "pressure_reading"},
                [],
                "Invalid carbonation transition effect",
            ),
            (
                "holding",
                "effect_fact",
                {"at": legacy["started_at"]},
                [],
                "Invalid carbonation transition effect",
            ),
            (
                "holding",
                "effect_fact",
                {"stage_entry_id": "setup"},
                [],
                "Invalid carbonation transition effect",
            ),
            (
                "holding-3",
                "check_fact",
                {"stage_entry_id": "check-1"},
                [],
                "Invalid carbonation check evidence",
            ),
            (
                "holding-3",
                "check_fact",
                {"at": legacy["started_at"]},
                [],
                "Invalid carbonation check evidence",
            ),
            (
                "holding-3",
                "check_fact",
                {"kind": "spunding_setting"},
                [],
                "Invalid carbonation check evidence",
            ),
            (
                "holding-3",
                "check_fact",
                {},
                ["check_pressure"],
                "Invalid carbonation check evidence",
            ),
        ):
            with self.subTest(entry=entry_id, patch=patch_values, skipped=skipped):
                corrupt = deepcopy(reloaded)
                entry = next(
                    item
                    for item in corrupt["carbonations"][1]["process_execution"][
                        "entries"
                    ]
                    if item["id"] == entry_id
                )
                entry[fact_key].update(patch_values)
                entry["skipped"] = skipped
                with self.assertRaisesRegex(ValueError, reason):
                    loader.batch_payload(corrupt)

        adopted = await command(
            "execute",
            session_id=legacy["id"],
            command="adopt_spunding",
            payload={"stage": "checking", "entry_id": "resumed"},
            confirm_skips=False,
            expected_revision=saved["result"]["revision"],
        )
        self.assertTrue(adopted["success"], adopted)
        snapshot = adopted["result"]
        resumed = snapshot["batch"]["carbonations"][0]
        self.assertEqual(resumed["facts"], [])
        self.assertEqual(len(resumed["process_execution"]["entries"]), 1)
        self.assertEqual(
            snapshot["spunding_processes"][legacy["id"]]["commands"], skips
        )
        finished = await command(
            "execute",
            session_id=legacy["id"],
            command="finish",
            payload={"from_entry_id": "resumed"},
            confirm_skips=True,
            expected_revision=snapshot["revision"],
        )
        self.assertTrue(finished["success"], finished)
        closed = finished["result"]["batch"]["carbonations"][0]
        self.assertEqual(closed["final_measurements"], {})
        self.assertNotIn("final_fact", closed["process_execution"]["entries"][-1])
