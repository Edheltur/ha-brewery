"""Directed spunding history through registered Home Assistant WebSocket commands."""

from datetime import UTC, datetime, timedelta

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
        saved = await save(spunding, revision)
        self.assertTrue(saved["success"], saved)
        self.assertEqual(
            (await save(spunding, revision))["error"]["code"], "revision_conflict"
        )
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
        saved = await save(forced, saved["result"]["revision"])
        self.assertTrue(saved["success"], saved)
        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        self.assertTrue(await brewery.async_setup_entry(self.hass, self.entry))
        self.client = self._connect(admin=True)
        recovered = await command("get")
        self.assertEqual(
            recovered["result"]["batch"]["carbonations"], [legacy, spunding, forced]
        )
