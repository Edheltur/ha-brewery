"""Priming through registered HA WebSocket commands and batch storage."""

from brew_fixtures import completed_brew_batch, tempered_volume_at
from ws_support import WebSocketTestCase

from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.catalog_projection import batch_summary

STARTED = "2026-12-26T14:00:00+00:00"
EVIDENCE = "2026-12-26T12:00:00+00:00"
ATMOSPHERIC = {
    "primer": "dextrose_monohydrate",
    "fermentation": "unknown",
    "source": "atmospheric",
    "temperature_c": 20,
    "source_at": EVIDENCE,
}


class PrimingWebSocketTest(WebSocketTestCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.hass.config_entries.async_entries = lambda _domain: []

    async def preview(self, priming, *, volume=15, target=2.4):
        reply = await self._command(
            "priming_preview",
            namespace="carbonation",
            priming=priming,
            started_at=STARTED,
            volume_l=volume,
            target_vols=target,
        )
        self.assertTrue(reply["success"], reply)
        return reply["result"]

    async def test_preview_uses_actual_portion_evidence_and_unrounded_dose(self):
        estimate = await self.preview(ATMOSPHERIC)
        self.assertAlmostEqual(estimate["residual_vols"], 0.842211, places=6)
        self.assertAlmostEqual(estimate["mass_g"], 103.59, places=2)
        self.assertTrue(estimate["limited_estimate"])
        self.assertAlmostEqual(
            (await self.preview(ATMOSPHERIC, volume=27))["mass_g"],
            estimate["mass_g"] * 27 / 15,
        )
        closed = {**ATMOSPHERIC, "source": "closed", "temperature_c": 12}
        self.assertNotIn("mass_g", await self.preview(closed, target=2.5))
        estimate = await self.preview({**closed, "pressure_bar": 1}, target=2.5)
        self.assertAlmostEqual(estimate["residual_vols"], 2.149730, places=6)
        self.assertAlmostEqual(estimate["mass_g"], 23.29, places=2)
        self.assertFalse(estimate["limited_estimate"])
        for changed, reason in (
            ({"source": "unknown"}, "missing_inputs"),
            ({"temperature_c": -1}, "outside_model"),
            ({"primer": "other"}, "other_primer"),
            ({"fermentation": "unfinished"}, "fermentation_unfinished"),
        ):
            with self.subTest(changed=changed):
                result = await self.preview({**ATMOSPHERIC, **changed})
                self.assertEqual(result["reason"], reason)
                self.assertNotIn("mass_g", result)
        manual = {**ATMOSPHERIC, "source": "manual_measurement"}
        for residual, reason in ((2.4, "target_reached"), (4, "target_exceeded")):
            result = await self.preview({**manual, "residual_vols": residual})
            self.assertEqual(result["mass_g"], 0)
            self.assertEqual(result["reason"], reason)
        self.assertEqual(
            (await self.preview({**manual, "residual_vols": 0.0}))["residual_vols"], 0
        )
        self.assertLess(
            (await self.preview({**manual, "residual_vols": 2.399}))["mass_g"], 1
        )
        for target in (1.5, 3.2):
            self.assertIn("mass_g", await self.preview(ATMOSPHERIC, target=target))
        for target in (1.499, 3.201):
            self.assertNotIn("mass_g", await self.preview(ATMOSPHERIC, target=target))

    async def test_preview_requires_dated_evidence_and_checks_all_primer_factors(self):
        for primer, factor in (
            ("sucrose", 3.828615),
            ("dextrose_anhydrous", 4.030118),
            ("dextrose_monohydrate", 4.433123),
        ):
            result = await self.preview(
                {
                    **ATMOSPHERIC,
                    "source": "manual_estimate",
                    "primer": primer,
                    "residual_vols": 0.0,
                }
            )
            self.assertEqual(result["factor"], factor)
            self.assertEqual(result["residual_vols"], 0)
            self.assertAlmostEqual(result["mass_g"], 36 * factor)
        priming = dict(ATMOSPHERIC)
        del priming["source_at"]
        self.assertNotIn("mass_g", await self.preview(priming))
        for at in (
            "bad",
            "2026-12-26T12:00:00",
            "2026-12-26X12:00:00+00:00",
            "2026-12-26T15:00:00Z",
            "2099-01-01T00:00:00Z",
        ):
            result = await self.preview({**priming, "source_at": at})
            self.assertNotIn("mass_g", result)
            self.assertEqual(result["reason"], "invalid_source_time")

    async def test_portions_keep_calculation_when_mass_is_entered_and_corrected(self):
        batch = completed_brew_batch()
        transfer = next(
            entry for entry in batch["brew"]["journal"] if entry["type"] == "transfer"
        )
        transfer["volume"] = tempered_volume_at(30, 20)
        legacy = {"id": "legacy", "method": "priming"}
        forced = {"id": "forced", "method": "forced", "started_at": STARTED}
        batch["carbonations"] = [legacy, forced]

        def insert(store):
            with store.transaction():
                store.insert("batch", batch["id"], batch, summary=batch_summary(batch))

        await self.hass.data[STORAGE].async_run(insert)

        async def read():
            reply = await self._command(
                "get", namespace="carbonation", batch_id=batch["id"]
            )
            self.assertTrue(reply["success"], reply)
            return reply["result"]

        async def save(session, revision):
            return await self._command(
                "save",
                namespace="carbonation",
                batch_id=batch["id"],
                session_id=session["id"],
                session=session,
                expected_revision=revision,
            )

        snapshot = await read()
        self.assertAlmostEqual(snapshot["transferred_volume_l"], 30)
        revision = snapshot["revision"]
        portion = {
            "id": "A",
            "method": "priming",
            "destination": "Same name",
            "started_at": STARTED,
            "volume_l": 15,
            "target_vols": 2.4,
            "priming": ATMOSPHERIC,
        }
        future = {
            **portion,
            "priming": {**ATMOSPHERIC, "source_at": "2026-12-26T15:00:00Z"},
        }
        self.assertEqual(
            (await save(future, revision))["error"]["code"], "invalid_carbonation"
        )
        saved = await save(portion, revision)
        self.assertTrue(saved["success"], saved)
        # Re-read with a new connection as after a lost acknowledgment.
        self.client = self._connect(admin=True)
        snapshot = await read()
        first = snapshot["batch"]["carbonations"][-1]
        calculation = first["priming"]["calculation"]
        self.assertEqual(calculation, await self.preview(ATMOSPHERIC))
        self.assertEqual(
            (await save(portion, revision))["error"]["code"], "revision_conflict"
        )
        revision = snapshot["revision"]
        second = await save({**portion, "id": "B"}, revision)
        self.assertTrue(second["success"], second)
        other = second["result"]["batch"]["carbonations"][-1]
        second = await save(
            {**other, "ended_at": STARTED}, second["result"]["revision"]
        )
        self.assertTrue(second["success"], second)
        revision = second["result"]["revision"]
        first["priming"]["actual_mass_g"] = 60
        added = await save(first, revision)
        self.assertTrue(added["success"], added)
        finished = await save(
            {**first, "ended_at": STARTED}, added["result"]["revision"]
        )
        self.assertTrue(finished["success"], finished)
        snapshot = await read()
        first = snapshot["batch"]["carbonations"][2]
        self.assertEqual(first["priming"]["actual_mass_g"], 60)
        first["priming"]["actual_mass_g"] = 61
        corrected = await save(first, snapshot["revision"])
        self.assertTrue(corrected["success"], corrected)
        snapshot = await read()
        old, existing_forced, first, second = snapshot["batch"]["carbonations"]
        self.assertEqual((old, existing_forced), (legacy, forced))
        self.assertEqual(first["priming"]["actual_mass_g"], 61)
        self.assertEqual(first["priming"]["calculation"], calculation)
        self.assertEqual(second["priming"]["calculation"], calculation)
        self.assertNotIn("actual_mass_g", second["priming"])
        self.assertNotIn("facts", first)
        attempted = await save({**first, "volume_l": 27}, snapshot["revision"])
        self.assertEqual(attempted["error"]["code"], "invalid_carbonation")

        zero_portion = {
            **portion,
            "id": "C",
            "priming": {
                "primer": "dextrose_monohydrate",
                "fermentation": "finished",
                "source": "manual_measurement",
                "residual_vols": 2.5,
                "source_at": "2026-12-26T14:00:17Z",
            },
        }
        late = await save(zero_portion, snapshot["revision"])
        self.assertEqual(late["error"]["code"], "invalid_carbonation")
        self.assertEqual((await read())["revision"], snapshot["revision"])

        zero_portion["priming"]["source_at"] = STARTED
        estimate = await self.preview(zero_portion["priming"])
        self.assertEqual(estimate["reason"], "target_exceeded")
        self.assertEqual(estimate["mass_g"], 0)
        saved = await save(zero_portion, snapshot["revision"])
        self.assertTrue(saved["success"], saved)
        self.client = self._connect(admin=True)
        persisted = (await read())["batch"]["carbonations"][-1]
        self.assertEqual(persisted["id"], "C")
        self.assertEqual(persisted["priming"]["calculation"], estimate)
