"""Priming through registered HA WebSocket commands and batch storage."""

from copy import deepcopy
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from brew_fixtures import completed_brew_batch, tempered_volume_at
from ws_support import WebSocketTestCase

from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.carbonation_sessions import CarbonationSessions
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.documents.schema_loader import DocumentLoader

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
        legacy_active = {
            "id": "legacy-active",
            "method": "priming",
            "started_at": STARTED,
            "priming": {**ATMOSPHERIC, "actual_mass_g": 10},
        }
        batch["carbonations"] = [legacy, forced, legacy_active]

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

        at = datetime.fromisoformat(STARTED).astimezone(UTC)
        original_execute = CarbonationSessions.execute

        def execute_with_clock(sessions, *args, **kwargs):
            return original_execute(sessions, *args, **{**kwargs, "clock": lambda: at})

        self.enterContext(
            patch.object(CarbonationSessions, "execute", execute_with_clock)
        )

        async def execute(snapshot, session_id, command, entry_id, **payload):
            nonlocal at
            at += timedelta(minutes=5)
            row = snapshot["priming_processes"].get(session_id, {})
            if "stage" in row:
                session = next(
                    item
                    for item in snapshot["batch"]["carbonations"]
                    if item["id"] == session_id
                )
                payload.setdefault(
                    "from_entry_id", session["process_execution"]["entries"][-1]["id"]
                )
            return await self._command(
                "execute",
                namespace="carbonation",
                batch_id=batch["id"],
                session_id=session_id,
                expected_revision=snapshot["revision"],
                command=command,
                confirm_skips=False,
                payload={"entry_id": entry_id, **payload},
            )

        async def transition(snapshot, session_id, command, expected_stage, **payload):
            reply = await execute(snapshot, session_id, command, command, **payload)
            self.assertTrue(reply["success"], reply)
            result = reply["result"]
            self.assertEqual(
                result["priming_processes"][session_id]["stage"], expected_stage
            )
            return result

        snapshot = await read()
        self.assertAlmostEqual(snapshot["transferred_volume_l"], 30)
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
        for failure in (
            await save(portion, snapshot["revision"]),
            await execute(snapshot, "A", "start_priming", "too-late", session=future),
        ):
            self.assertEqual(failure["error"]["code"], "invalid_carbonation")
        self.assertEqual(await read(), snapshot)

        started = await transition(
            snapshot, "A", "start_priming", "adding_primer", session=portion
        )
        self.client = self._connect(admin=True)
        self.assertEqual(await read(), started)
        first = started["batch"]["carbonations"][-1]
        loader = DocumentLoader()
        for invalid, message in (
            (
                {**first, "priming": {**first["priming"], "actual_mass_g": 60}},
                "Primer mass requires a confirmed addition",
            ),
            (
                {**first, "final_measurements": {"note": "Ready"}},
                "Invalid priming process evidence",
            ),
        ):
            with self.assertRaisesRegex(ValueError, message):
                loader.batch_payload({**started["batch"], "carbonations": [invalid]})
        calculation = first["priming"]["calculation"]
        self.assertEqual(calculation, await self.preview(ATMOSPHERIC))
        self.assertNotIn("actual_mass_g", first["priming"])
        bad = await save(
            {**first, "priming": {**first["priming"], "actual_mass_g": 15}},
            started["revision"],
        )
        self.assertEqual(bad["error"]["code"], "invalid_carbonation")
        wrong = await execute(
            started, "A", "confirm_primer", "wrong", from_entry_id="wrong"
        )
        self.assertEqual(wrong["error"]["code"], "invalid_carbonation")
        self.assertEqual(await read(), started)

        second = {**portion, "id": "B", "priming": {**ATMOSPHERIC, "source": "unknown"}}
        second["priming"].pop("source_at")
        both = await transition(
            started, "B", "start_priming", "adding_primer", session=second
        )
        added = await transition(
            both, "A", "confirm_primer", "conditioning", actual_mass_g=0
        )
        added_entry = added["batch"]["carbonations"][-2]["process_execution"][
            "entries"
        ][-1]
        self.assertEqual(added_entry["at"], at.isoformat())
        self.assertEqual(
            added["batch"]["carbonations"][-2]["priming"]["actual_mass_g"], 0
        )
        self.assertEqual(
            (await execute(both, "A", "confirm_primer", "stale"))["error"]["code"],
            "revision_conflict",
        )
        self.assertEqual(await read(), added)

        repeated = await execute(
            added, "A", "confirm_primer", "repeat", actual_mass_g=82
        )
        self.assertEqual(repeated["error"]["code"], "invalid_carbonation")
        self.assertEqual(await read(), added)
        active = added["batch"]["carbonations"][-2]
        correction = await save(
            {**active, "priming": {**active["priming"], "actual_mass_g": 59}},
            added["revision"],
        )
        self.assertTrue(correction["success"], correction)
        added = correction["result"]
        self.assertEqual(
            added["batch"]["carbonations"][-2]["process_execution"],
            active["process_execution"],
        )
        self.assertEqual(
            added["batch"]["carbonations"][-2]["priming"]["actual_mass_g"], 59
        )

        checking = await transition(added, "A", "check", "checking")
        resumed = await transition(
            checking, "A", "continue_conditioning", "conditioning"
        )
        checked = await execute(resumed, "A", "check", "check-again")
        self.assertTrue(checked["success"], checked)
        completed = await transition(
            checked["result"], "A", "finish", "completed", note="Ready"
        )
        first = completed["batch"]["carbonations"][-2]
        self.assertEqual(first["ended_at"], at.isoformat())
        self.assertEqual(first["final_measurements"], {"note": "Ready"})
        self.assertEqual(
            [entry["command"] for entry in first["process_execution"]["entries"]],
            [
                "start_priming",
                "confirm_primer",
                "check",
                "continue_conditioning",
                "check",
                "finish",
            ],
        )
        self.assertEqual(first["process_execution"]["entries"][1], added_entry)
        self.assertNotEqual(first["ended_at"], added_entry["at"])
        forged = deepcopy(first)
        execution = forged["process_execution"]
        checking_stage = next(
            stage
            for stage in execution["process"]["stages"]
            if stage["name"] == "checking"
        )
        checking_stage["commands"].append(
            {"name": "return_to_primer", "to": "adding_primer"}
        )
        entries = execution["entries"]
        entries[3:3] = [
            {
                **entries[3],
                "id": "forged-return",
                "command": "return_to_primer",
                "stage": "adding_primer",
            },
            {**entries[3], "id": "forged-confirm", "command": "confirm_primer"},
            {
                **entries[3],
                "id": "forged-check",
                "command": "check",
                "stage": "checking",
            },
        ]
        with self.assertRaisesRegex(ValueError, "Invalid priming process graph"):
            loader.batch_payload({**completed["batch"], "carbonations": [forged]})
        corrected = await save(
            {**first, "priming": {**first["priming"], "actual_mass_g": 61}},
            completed["revision"],
        )
        self.assertTrue(corrected["success"], corrected)
        snapshot = await read()
        persisted = snapshot["batch"]["carbonations"][-2]
        self.assertEqual(
            persisted, {**first, "priming": {**first["priming"], "actual_mass_g": 61}}
        )
        self.assertEqual(persisted["priming"]["calculation"], calculation)
        self.assertNotIn("facts", persisted)
        self.assertEqual(loader.batch_payload(snapshot["batch"]), snapshot["batch"])

        snapshot = await transition(snapshot, "B", "confirm_primer", "conditioning")
        second = snapshot["batch"]["carbonations"][-1]
        self.assertNotIn("mass_g", second["priming"]["calculation"])
        self.assertNotIn("actual_mass_g", second["priming"])
        self.assertEqual(snapshot["batch"]["carbonations"][-2], persisted)
        self.assertEqual(
            snapshot["batch"]["carbonations"][:3], [legacy, forced, legacy_active]
        )
        adopted = await transition(
            snapshot,
            "legacy-active",
            "adopt_priming",
            "conditioning",
            stage="conditioning",
        )
        old = adopted["batch"]["carbonations"][2]
        self.assertEqual(old["priming"], legacy_active["priming"])
        self.assertEqual(
            [entry["command"] for entry in old["process_execution"]["entries"]],
            ["adopt_priming"],
        )
        self.assertEqual(await read(), adopted)
        self.assertEqual(loader.batch_payload(adopted["batch"]), adopted["batch"])

        historical = {
            **portion,
            "id": "historical",
            "ended_at": STARTED,
            "priming": {
                "primer": "dextrose_monohydrate",
                "fermentation": "finished",
                "source": "manual_measurement",
                "residual_vols": 2.5,
                "source_at": STARTED,
            },
        }
        reply = await save(historical, adopted["revision"])
        self.assertTrue(reply["success"], reply)
        snapshot = await read()
        loaded = snapshot["batch"]["carbonations"][-1]
        self.assertEqual(
            loaded["priming"]["calculation"], await self.preview(historical["priming"])
        )
        self.assertEqual(loaded["priming"]["calculation"]["mass_g"], 0)
        self.assertNotIn("process_execution", loaded)
        self.assertNotIn("historical", snapshot["priming_processes"])
