"""Directed spunding history through registered Home Assistant WebSocket commands."""

import asyncio
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from brew_fixtures import completed_brew_batch
from ws_support import WebSocketTestCase

from custom_components import brewery
from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.catalog_projection import batch_summary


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
        batch["carbonations"] = [legacy]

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
        unrelated = {**spunding, "fermentation_anchor_id": "another-batch"}
        self.assertEqual(
            (await save(unrelated, revision))["error"]["code"], "invalid_carbonation"
        )
        spunding["fermentation_anchor_id"] = transfer["id"]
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
        wrong_method = {
            "id": "invalid-forced",
            "method": "forced",
            "started_at": started,
            "facts": [spunding["facts"][1]],
        }
        self.assertEqual(
            (await save(wrong_method, revision))["error"]["code"], "invalid_carbonation"
        )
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
        self.assertEqual(readback["batch"]["carbonations"], [legacy, spunding])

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
            recovered["result"]["batch"]["carbonations"], [legacy, spunding, forced]
        )
