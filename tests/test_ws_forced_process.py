"""Directed forced transitions through the registered Home Assistant WebSocket."""

from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from brew_fixtures import completed_brew_batch
from ws_support import WebSocketTestCase

from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.carbonation_sessions import CarbonationSessions
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.documents.schema_loader import packaged_loader


class ForcedProcessTest(WebSocketTestCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.hass.config_entries.async_entries = lambda _domain: []
        at = datetime(2026, 12, 28, tzinfo=UTC)
        execute = CarbonationSessions.execute

        def clock():
            nonlocal at
            result = at
            at += timedelta(minutes=5)
            return result

        def execute_with_clock(sessions, *args, **kwargs):
            return execute(sessions, *args, **{**kwargs, "clock": clock})

        self.enterContext(
            patch.object(CarbonationSessions, "execute", execute_with_clock)
        )
        self.batch = completed_brew_batch()
        self.legacy = {
            "id": "legacy",
            "method": "forced",
            "started_at": "2026-12-27T12:00:00Z",
            "facts": [
                {
                    "id": "old-pressure",
                    "kind": "pressure_reading",
                    "at": "2026-12-27T12:01:00Z",
                    "pressure_bar": 0.8,
                }
            ],
        }
        self.batch["carbonations"] = [self.legacy]

        def insert(store):
            with store.transaction():
                store.insert(
                    "batch",
                    self.batch["id"],
                    self.batch,
                    summary=batch_summary(self.batch),
                )

        await self.hass.data[STORAGE].async_run(insert)

    async def command(self, name, **values):
        return await self._command(
            name, namespace="carbonation", batch_id=self.batch["id"], **values
        )

    async def execute(
        self, snapshot, name, payload=None, *, session_id="portion", confirm=False
    ):
        return await self.command(
            "execute",
            session_id=session_id,
            command=name,
            payload=payload or {},
            expected_revision=snapshot["revision"],
            confirm_skips=confirm,
        )

    async def step(
        self, snapshot, name, payload=None, *, session_id="portion", confirm=False
    ):
        reply = await self.execute(
            snapshot, name, payload, session_id=session_id, confirm=confirm
        )
        self.assertTrue(reply["success"], reply)
        return reply["result"]

    async def read(self):
        reply = await self.command("get")
        self.assertTrue(reply["success"], reply)
        return reply["result"]

    @staticmethod
    def portion(snapshot):
        return snapshot["batch"]["carbonations"][-1]

    async def save(self, snapshot, row):
        return await self.command(
            "save",
            session_id=row["id"],
            expected_revision=snapshot["revision"],
            session=row,
        )

    async def test_continuous_entry_identity_warn_and_atomic_finish(self):
        initial = await self.read()
        self.hass.states.async_set(
            "sensor.beer",
            "4",
            {"device_class": "temperature", "unit_of_measurement": "°C"},
        )
        row = {
            "id": "portion",
            "method": "forced",
            "temperature_assignments": [
                {
                    "id": "thermometer",
                    "source_id": "sensor.beer",
                    "started_at": "2026-12-28T00:00:00+00:00",
                }
            ],
        }
        started = await self.step(initial, "start_continuous", {"session": row})
        self.assertEqual(started["forced_processes"]["portion"]["stage"], "connecting")
        self.assertEqual(
            (await self.execute(started, "charge"))["error"]["code"],
            "invalid_carbonation",
        )
        invalid = await self.execute(started, "connect", {"pressure_bar": -1})
        self.assertFalse(invalid["success"], invalid)
        self.assertEqual(await self.read(), started)
        connected = await self.step(started, "connect", {"pressure_bar": 0})
        repeated = await self.execute(started, "connect", {"pressure_bar": 0})
        self.assertEqual(repeated["error"]["code"], "revision_conflict")
        self.assertEqual((await self.read())["batch"], connected["batch"])
        self.assertEqual(
            self.portion(connected)["facts"][0],
            {
                "id": self.portion(connected)["facts"][0]["id"],
                "kind": "regulator_setting",
                "at": "2026-12-28T00:10:00+00:00",
                "pressure_bar": 0,
            },
        )

        checking = await self.step(connected, "check")
        portion = self.portion(checking)
        entry = portion["process_execution"]["entries"][-1]
        bad = await self.save(checking, {**portion, "ended_at": entry["at"]})
        self.assertFalse(bad["success"], bad)
        refused = await self.execute(checking, "continue_saturation")
        self.assertEqual(refused["error"]["code"], "confirmation_required")
        reread = await self.read()
        self.assertEqual(reread["batch"], checking["batch"])
        self.assertEqual(reread["revision"], checking["revision"])
        first = {
            "id": "first",
            "kind": "pressure_reading",
            "at": entry["at"],
            "pressure_bar": 0.5,
        }
        read = await self.save(
            checking, {**portion, "facts": [*portion["facts"], first]}
        )
        self.assertTrue(read["success"], read)
        measured = read["result"]
        self.assertEqual(
            self.portion(measured)["facts"][-1]["stage_entry_id"], entry["id"]
        )
        saturating = await self.step(measured, "continue_saturation")
        checking = await self.step(saturating, "check")
        self.assertEqual(
            (await self.execute(checking, "finish"))["error"]["code"],
            "confirmation_required",
        )
        portion = self.portion(checking)
        second_entry = portion["process_execution"]["entries"][-1]
        self.assertNotEqual(second_entry["id"], entry["id"])
        second = {**first, "id": "second", "at": second_entry["at"], "pressure_bar": 0}
        earlier = {**second, "id": "same-instant-earlier", "pressure_bar": 0.9}
        result = await self.save(
            checking, {**portion, "facts": [*portion["facts"], earlier, second]}
        )
        self.assertTrue(result["success"], result)
        completed = await self.step(result["result"], "finish")
        final = self.portion(completed)
        self.assertEqual(final["final_measurements"], {"pressure_bar": 0})
        terminal = final["process_execution"]["entries"][-1]
        self.assertEqual(terminal["at"], final["ended_at"])
        self.assertEqual(
            final["temperature_assignments"],
            [{**row["temperature_assignments"][0], "ended_at": final["ended_at"]}],
        )
        self.assertEqual(terminal["final_fact"], final["facts"][-1])
        self.assertEqual(completed["forced_processes"]["portion"]["commands"], [])
        self.assertEqual(completed["batch"]["carbonations"][0], self.legacy)
        self.assertEqual(
            packaged_loader().batch_payload(completed["batch"]), completed["batch"]
        )
        corrected = await self.save(
            completed,
            {**final, "facts": final["facts"][:-1]},
        )
        self.assertTrue(corrected["success"], corrected)
        self.assertEqual(
            self.portion(corrected["result"])["process_execution"],
            final["process_execution"],
        )
        self.assertEqual(
            self.portion(corrected["result"])["final_measurements"], {"pressure_bar": 0}
        )
        reactivation = await self.save(
            corrected["result"],
            {key: value for key, value in final.items() if key != "ended_at"},
        )
        self.assertFalse(reactivation["success"], reactivation)
        self.client = self._connect(admin=True)
        self.assertEqual(await self.read(), corrected["result"])

    async def test_periodic_repeat_and_legacy_adoption(self):
        initial = await self.read()
        self.assertEqual(
            initial["forced_processes"]["legacy"]["commands"],
            [
                {
                    "name": "adopt_continuous",
                    "stages": ["connecting", "saturating", "checking"],
                },
                {
                    "name": "adopt_periodic",
                    "stages": ["charging", "resting", "checking"],
                },
            ],
        )
        legacy = await self.step(
            initial, "adopt_periodic", {"stage": "resting"}, session_id="legacy"
        )
        existing = self.portion(legacy)
        self.assertEqual({key: existing[key] for key in self.legacy}, self.legacy)
        self.assertEqual(len(existing["process_execution"]["entries"]), 1)
        row = {
            "id": "portion",
            "method": "forced",
            "started_at": self.legacy["started_at"],
        }
        state = await self.step(legacy, "start_periodic", {"session": row})
        state = await self.step(
            state, "charge", {"pressure_before_bar": 0, "pressure_after_bar": 1.1}
        )
        state = await self.step(state, "check")
        state = await self.step(state, "continue_rest", confirm=True)
        self.assertEqual(len(self.portion(state)["facts"]), 1)
        self.assertEqual(
            self.portion(state)["process_execution"]["entries"][-1]["skipped"],
            ["check_pressure"],
        )
        state = await self.step(state, "check")
        state = await self.step(state, "repeat_charge", confirm=True)
        state = await self.step(state, "charge", {"temperature_c": 4})
        state = await self.step(state, "switch_continuous", {"supply": "unknown"})
        state = await self.step(state, "switch_periodic", {"supply": "connected"})
        state = await self.step(state, "finish_early")
        portion = self.portion(state)
        self.assertEqual(
            [fact["kind"] for fact in portion["facts"]], ["co2_added", "co2_added"]
        )
        self.assertEqual(portion["facts"][0]["pressure_before_bar"], 0)
        charged = [
            row
            for row in portion["process_execution"]["entries"]
            if row["command"] == "charge"
        ]
        self.assertEqual(
            [row["at"] for row in charged],
            [portion["facts"][0]["at"], portion["facts"][1]["at"]],
        )
        self.assertEqual(
            datetime.fromisoformat(charged[1]["at"])
            - datetime.fromisoformat(charged[0]["at"]),
            timedelta(minutes=25),
        )
        self.assertNotIn("pressure_after_bar", portion["facts"][1])
        self.assertEqual(
            [
                entry["supply"]
                for entry in portion["process_execution"]["entries"][-3:-1]
            ],
            ["unknown", "connected"],
        )
        self.assertEqual(portion["final_measurements"], {})
        self.assertEqual(state["batch"]["carbonations"][0], existing)
