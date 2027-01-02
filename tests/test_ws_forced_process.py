"""Directed forced transitions through the registered Home Assistant WebSocket."""

from copy import deepcopy
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from brew_fixtures import completed_brew_batch
from homeassistant.auth.const import GROUP_ID_READ_ONLY
from homeassistant.auth.models import Group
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

    def availability(self, snapshot, *names, warn=False):
        self.assertEqual(
            snapshot["forced_processes"]["portion"]["commands"],
            [
                {"name": name, "skipped_actions": ["check_pressure"] if warn else []}
                for name in names
            ],
        )

    async def add_facts(self, snapshot, *facts):
        row = self.portion(snapshot)
        result = await self.save(
            snapshot, {**row, "facts": [*row.get("facts", ()), *facts]}
        )
        self.assertTrue(result["success"], result)
        return result["result"]

    async def warn(self, snapshot, *commands):
        for command in commands:
            reply = await self.execute(snapshot, command)
            self.assertEqual(reply["error"]["code"], "confirmation_required")
        current = await self.read()
        self.assertEqual(current["revision"], snapshot["revision"])
        self.assertEqual(current["batch"], snapshot["batch"])

    def assert_pinned_snapshots(self, batch):
        for field in (
            "first_skip",
            "effect_kind",
            "effect_time",
            "effect_missing",
            "final_on_transition",
            "final_kind",
            "final_entry",
            "final_time",
        ):
            with self.subTest(field=field):
                candidate = deepcopy(batch)
                entries = candidate["carbonations"][-1]["process_execution"]["entries"]
                final = entries[-1]["final_fact"]
                if field == "first_skip":
                    entries[0]["skipped"] = ["check_pressure"]
                elif field == "effect_kind":
                    entries[1]["effect_fact"]["kind"] = "co2_added"
                elif field == "effect_time":
                    entries[1]["effect_fact"]["at"] = entries[0]["at"]
                elif field == "effect_missing":
                    entries[2]["effect_fact"] = entries[1]["effect_fact"]
                elif field == "final_on_transition":
                    entries[-2]["final_fact"] = final
                elif field == "final_kind":
                    final["kind"] = "temperature_reading"
                elif field == "final_entry":
                    final["stage_entry_id"] = entries[0]["id"]
                else:
                    final["at"] = entries[0]["at"]
                with self.assertRaises(ValueError):
                    packaged_loader().batch_payload(candidate)

    async def test_read_only_client_can_read_but_cannot_save_or_execute(self):
        initial = await self.read()
        self.client = self._connect(admin=False)
        self.client.user.groups = [Group("Read-only", {}, id=GROUP_ID_READ_ONLY)]
        self.assertEqual(await self.read(), initial)

        with patch.object(self.hass.config_entries, "async_entries") as entries:
            denied_save = await self.save(initial, self.legacy)
            denied_execute = await self.execute(
                initial,
                "start_continuous",
                {"session": {"id": "portion", "method": "forced"}},
            )
            entries.assert_not_called()

        for reply in (denied_save, denied_execute):
            self.assertFalse(reply["success"])
            self.assertEqual(
                reply["error"],
                {
                    "code": "unauthorized",
                    "message": "Batch changes require write access",
                },
            )
        self.assertEqual(await self.read(), initial)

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
        self.availability(started, "connect", "switch_periodic", "finish_early")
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

        connected = await self.add_facts(
            connected,
            {
                "id": "beer-temp",
                "kind": "temperature_reading",
                "temperature_c": 4,
                "at": "2026-12-28T00:11:00Z",
            },
            {
                "id": "changed-setting",
                "kind": "regulator_setting",
                "pressure_bar": 0.4,
                "at": "2026-12-28T00:12:00Z",
            },
        )
        checking = await self.step(connected, "check")
        portion = self.portion(checking)
        entry = portion["process_execution"]["entries"][-1]
        bad = await self.save(checking, {**portion, "ended_at": entry["at"]})
        self.assertFalse(bad["success"], bad)
        self.availability(
            checking, "continue_saturation", "switch_periodic", "finish", warn=True
        )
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
        self.availability(measured, "continue_saturation", "switch_periodic", "finish")
        removed = await self.save(measured, portion)
        self.assertTrue(removed["success"], removed)
        self.availability(
            removed["result"],
            "continue_saturation",
            "switch_periodic",
            "finish",
            warn=True,
        )
        await self.warn(
            removed["result"], "continue_saturation", "switch_periodic", "finish"
        )
        measured = await self.add_facts(removed["result"], first)
        self.assertEqual(
            (await self.execute(checking, "continue_saturation", confirm=True))[
                "error"
            ]["code"],
            "revision_conflict",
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
        self.assert_pinned_snapshots(completed["batch"])
        self.assertEqual(
            completed["regulator_intervals"]["portion"],
            [
                {
                    "started_at": "2026-12-28T00:10:00+00:00",
                    "ended_at": "2026-12-28T00:12:00+00:00",
                    "pressure_bar": 0,
                },
                {
                    "started_at": "2026-12-28T00:12:00+00:00",
                    "ended_at": terminal["at"],
                    "pressure_bar": 0.4,
                },
            ],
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
        adjusted = await self.save(
            corrected["result"],
            {
                **self.portion(corrected["result"]),
                "final_measurements": {"pressure_bar": 0.7},
            },
        )
        self.assertTrue(adjusted["success"], adjusted)
        self.assertEqual(
            self.portion(adjusted["result"])["process_execution"],
            final["process_execution"],
        )
        self.assertEqual(
            packaged_loader().batch_payload(adjusted["result"]["batch"]),
            adjusted["result"]["batch"],
        )
        malformed = await self.execute(
            adjusted["result"],
            "start_continuous",
            {
                "session": {"id": "bad", "method": "forced", "facts": [None]},
            },
            session_id="bad",
        )
        self.assertEqual(malformed["error"]["code"], "invalid_carbonation")
        forged = deepcopy(self.portion(adjusted["result"]))
        forged["process_execution"]["entries"][0]["id"] = "forged"
        invalid = await self.save(adjusted["result"], forged)
        self.assertEqual(invalid["error"]["code"], "invalid_carbonation")
        reactivation = await self.save(
            adjusted["result"],
            {key: value for key, value in final.items() if key != "ended_at"},
        )
        self.assertFalse(reactivation["success"], reactivation)
        self.client = self._connect(admin=True)
        self.assertEqual(await self.read(), adjusted["result"])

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
        refused = await self.execute(
            state, "charge", {"from_entry_id": "obsolete", "supply": "disconnected"}
        )
        self.assertEqual(refused["error"]["code"], "invalid_carbonation")
        unchanged = await self.read()
        self.assertEqual(unchanged["revision"], state["revision"])
        self.assertEqual(unchanged["batch"], state["batch"])
        state = await self.step(
            state,
            "charge",
            {
                "pressure_before_bar": 0,
                "pressure_after_bar": 1.1,
                "supply": "disconnected",
            },
        )
        state = await self.step(state, "check")
        self.availability(
            state,
            "continue_rest",
            "repeat_charge",
            "switch_continuous",
            "finish",
            warn=True,
        )
        await self.warn(
            state, "continue_rest", "repeat_charge", "switch_continuous", "finish"
        )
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
            timedelta(minutes=45),
        )
        self.assertEqual(
            [row["supply"] for row in charged], ["disconnected", "unknown"]
        )
        self.assertNotIn("pressure_after_bar", portion["facts"][1])
        self.assertEqual(
            [entry["supply"] for entry in portion["process_execution"]["entries"][-2:]],
            ["unknown", "connected"],
        )
        self.assertNotIn("final_measurements", portion)
        state = await self.exercise_supply(state)
        state = await self.step(state, "charge")
        state = await self.step(state, "check")
        entry = self.portion(state)["process_execution"]["entries"][-1]
        state = await self.native_reading(state, entry)
        self.availability(
            state, "continue_rest", "repeat_charge", "switch_continuous", "finish"
        )
        state = await self.step(state, "finish")
        self.assertEqual(
            self.portion(state)["final_measurements"],
            {"pressure_bar": 1.1, "temperature_c": 4},
        )
        self.assertEqual(
            self.portion(state)["process_execution"]["entries"][-1]["final_fact"][
                "stage_entry_id"
            ],
            entry["id"],
        )
        self.assertEqual(state["batch"]["carbonations"][0], existing)

        early = await self.step(state, "finish_early", session_id="legacy")
        self.assertEqual(early["batch"]["carbonations"][0]["final_measurements"], {})

    async def exercise_supply(self, state):
        row = self.portion(state)
        entries = row["process_execution"]["entries"]
        self.assertEqual(
            state["supply_observations"]["portion"],
            {
                "state": "connected",
                "at": entries[-1]["at"],
            },
        )
        previous = state["batch"]["carbonations"][0]
        for target in ("disconnected", "unknown", "connected"):
            entry = self.portion(state)["process_execution"]["entries"][-1]
            at = datetime.fromisoformat(entry["at"])
            manual_at = (at + timedelta(minutes=2)).isoformat()
            tie = (at + timedelta(minutes=5)).isoformat()
            prior = state.get("regulator_intervals", {}).get("portion", [])
            state = await self.add_facts(
                state,
                {
                    "id": target,
                    "kind": "regulator_setting",
                    "pressure_bar": 0.6,
                    "at": manual_at,
                },
                {
                    "id": target + "-tie",
                    "kind": "regulator_setting",
                    "pressure_bar": 0.9,
                    "at": tie,
                },
            )
            state = await self.step(state, "switch_continuous", {"supply": target})
            self.assertEqual(
                state["supply_observations"]["portion"], {"state": target, "at": tie}
            )
            self.assertEqual(
                state["regulator_intervals"]["portion"],
                [
                    *prior,
                    {"started_at": manual_at, "ended_at": tie, "pressure_bar": 0.6},
                ],
            )
            state = await self.step(state, "connect")
            self.assertEqual(
                state["supply_observations"]["portion"],
                {
                    "state": "connected",
                    "at": self.portion(state)["process_execution"]["entries"][-1]["at"],
                },
            )
            self.assertNotIn(
                "effect_fact", self.portion(state)["process_execution"]["entries"][-1]
            )
            state = await self.step(state, "switch_periodic", {"supply": "unknown"})
        self.assertEqual(state["batch"]["carbonations"][0], previous)
        return state

    async def native_reading(self, state, entry):
        row = self.portion(state)
        at = datetime.fromisoformat(entry["at"])
        candidate = {
            **row,
            "spunding_assignments": [
                {
                    "id": "checking-valve",
                    "source_id": "valve",
                    "started_at": entry["at"],
                },
            ],
        }
        with patch(
            "custom_components.brewery.adapters.websocket_carbonation._spunding_devices",
            return_value={"valve": {"id": "valve", "name": "Valve"}},
        ):
            saved = await self.save(state, candidate)
            self.assertTrue(saved["success"], saved)

        def record(store):
            CarbonationSessions(store, packaged_loader()).record_pressure(
                "valve",
                "reading",
                1.1,
                at,
                clock=lambda: at,
            )

        await self.hass.data[STORAGE].async_run(record)
        measured = await self.read()
        native = self.portion(measured)["facts"][-1]
        self.assertEqual(native["stage_entry_id"], entry["id"])
        self.assertEqual(native["spunding_assignment_id"], "checking-valve")
        self.assertEqual(native["pressure_bar"], 1.1)
        return await self.add_facts(
            measured,
            {
                "id": "periodic-P-T",
                "kind": "pressure_reading",
                "pressure_bar": 1.1,
                "temperature_c": 4,
                "at": entry["at"],
            },
        )
