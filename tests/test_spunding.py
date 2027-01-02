import json
from asyncio import Event, create_task, gather, get_running_loop, wait_for
from contextlib import closing
from copy import deepcopy
from datetime import timedelta
from functools import partial
from pathlib import Path
from threading import Event as ThreadEvent
from unittest.mock import AsyncMock, patch

from homeassistant import auth, loader
from homeassistant.auth.const import GROUP_ID_READ_ONLY
from homeassistant.bootstrap import async_load_base_functionality
from homeassistant.components.recorder import get_instance
from homeassistant.components.recorder.history import get_significant_states
from homeassistant.components.recorder.tasks import SynchronizeTask
from homeassistant.config_entries import SOURCE_USER, ConfigEntries
from homeassistant.const import (
    CONF_UNIT_OF_MEASUREMENT,
    EVENT_HOMEASSISTANT_STARTED,
    EVENT_STATE_CHANGED,
    UnitOfPressure,
)
from homeassistant.core import Context, HomeAssistant, callback
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import (
    HomeAssistantError,
    ServiceNotSupported,
    ServiceValidationError,
    Unauthorized,
)
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.recorder import async_initialize_recorder
from homeassistant.helpers.restore_state import RestoreStateData
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util
from homeassistant.util.unit_conversion import PressureConverter
from ws_support import WebSocketTestCase, receive

from custom_components.brewery import DOMAIN
from custom_components.brewery.adapters.spunding import SpundingHistory
from custom_components.brewery.documents.carbonation_sessions import (
    AssignmentConflict,
    CarbonationSessions,
)
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.documents.schema_loader import _SCHEMAS, DocumentLoader
from custom_components.brewery.number import SpundingSetpoint
from custom_components.brewery.sensor import SpundingReading

COMPONENTS = Path(__file__).resolve().parents[1] / "custom_components"


class _SpundingTestCase(WebSocketTestCase):
    with_recorder = False

    async def _start(self) -> None:
        directory = Path(self.directory)
        (directory / "custom_components").symlink_to(
            COMPONENTS,
            target_is_directory=True,
        )
        await self.start_core(directory)
        flow = await self.hass.config_entries.flow.async_init(
            DOMAIN, context={"source": SOURCE_USER}
        )
        result = await self.hass.config_entries.flow.async_configure(
            flow["flow_id"], {}
        )
        self.entry = result["result"]
        self.client = self._connect(admin=True)

    async def start_core(self, directory: Path) -> None:
        self.hass = HomeAssistant(str(directory))
        self.hass.config.skip_pip = True
        self.addAsyncCleanup(self.hass.async_stop, force=True)
        self.hass.config_entries = ConfigEntries(self.hass, {})
        loader.async_setup(self.hass)
        self.assertTrue(await async_load_base_functionality(self.hass))
        self.hass.auth = await auth.auth_manager_from_config(self.hass, [], [])
        self.enterContext(
            patch("custom_components.brewery.async_register_card", AsyncMock())
        )
        self.enterContext(
            patch(
                "homeassistant.components.http.async_get_source_ip",
                AsyncMock(return_value="127.0.0.1"),
            )
        )
        if self.with_recorder:
            async_initialize_recorder(self.hass)
            self.assertTrue(
                await async_setup_component(
                    self.hass, "recorder", {"recorder": {"commit_interval": 0}}
                )
            )
            self.hass.bus.async_fire(EVENT_HOMEASSISTANT_STARTED)
        self.assertTrue(await async_setup_component(self.hass, DOMAIN, {}))

    async def add_valve(self, **data):
        flows = self.hass.config_entries.subentries
        flow = await flows.async_init(
            (self.entry.entry_id, "spunding"), context={"source": SOURCE_USER}
        )
        result = await flows.async_configure(flow["flow_id"], data)
        self.assertEqual(result["type"], FlowResultType.CREATE_ENTRY, result)
        await self.hass.async_block_till_done()
        return list(self.entry.subentries.values())[-1]

    async def rename_valve(self, subentry):
        flows = self.hass.config_entries.subentries
        flow = await flows.async_init(
            (self.entry.entry_id, "spunding"),
            context={"source": "reconfigure", "subentry_id": subentry.subentry_id},
        )
        result = await flows.async_configure(flow["flow_id"], {"name": "Renamed"})
        self.assertEqual(result["type"], FlowResultType.ABORT)
        await self.hass.async_block_till_done()

    def entities(self, subentry):
        registry = er.async_get(self.hass)
        return tuple(
            registry.async_get_entity_id(
                domain, DOMAIN, f"{subentry.subentry_id}_{key}"
            )
            for domain, key in (("number", "setpoint"), ("sensor", "reading"))
        )

    async def set_pressure(self, entity_id, pressure, *, context=None):
        await self.hass.services.async_call(
            "number",
            "set_value",
            {"entity_id": entity_id, "value": pressure},
            blocking=True,
            context=context,
        )

    async def record(self, entity_id, pressure, *, context=None):
        await self.hass.services.async_call(
            DOMAIN,
            "record_spunding_pressure",
            {"entity_id": entity_id, "pressure": pressure},
            blocking=True,
            context=context,
        )


class SpundingTest(_SpundingTestCase):
    async def test_hop_catalog_reload_discards_held_read_and_recovers_count(self):
        from sqlite3 import connect

        from ws_support import DelayedStorageReply

        from custom_components.brewery.adapters.websocket import STORAGE

        entity_id = "sensor.brewery_hop_packages_count"
        await self.hass.async_block_till_done()
        self.assertEqual(self.hass.states.get(entity_id).state, "0")
        with self.assertRaises(ServiceNotSupported):
            await self.record(entity_id, 0.5)

        socket = self._connect(admin=False)
        events = self.replies
        self.addCleanup(socket.async_handle_close)
        socket.async_handle({"id": 1, "type": "brewery/hop_packages/subscribe"})
        self.assertTrue((await receive(events))["success"])
        self.assertEqual((await receive(events))["event"]["packages"], [])
        self.client = self._connect(admin=True)
        facts = {"name": "Northern Brewer", "observed_on": "2026-12-30"}
        valid = (await self._command("create", namespace="hop_packages", facts=facts))[
            "result"
        ]
        self.assertEqual((await receive(events))["event"]["packages"], [valid])
        invalid = (
            await self._command("create", namespace="hop_packages", facts=facts)
        )["result"]
        self.assertCountEqual(
            (await receive(events))["event"]["packages"], [valid, invalid]
        )
        await self.hass.async_block_till_done()
        self.assertEqual(self.hass.states.get(entity_id).state, "2")

        path = Path(self.directory) / ".storage" / DOMAIN / "brewery.sqlite3"
        obsolete = deepcopy(invalid["package"])
        obsolete["facts"]["purchased"] = {
            "precision": "month",
            "value": "2026-12",
            "source": "reported",
        }

        def put_payload(payload):
            with closing(connect(path)) as db, db:
                db.execute(
                    "UPDATE documents SET payload = ? "
                    "WHERE document_type = 'hop_package' AND document_id = ?",
                    (json.dumps(payload), invalid["package"]["id"]),
                )

        old = self.entry.runtime_data
        captured, release = Event(), Event()
        delayed = DelayedStorageReply(old.async_run, captured, release)
        with patch.object(old, "async_run", side_effect=delayed.hold_reply):
            old.hop_catalog.invalidate()
            try:
                await wait_for(captured.wait(), 5)
                self.assertTrue(
                    await self.hass.config_entries.async_unload(self.entry.entry_id)
                )
                self.assertEqual(
                    (await receive(events))["event"],
                    {"packages": None, "error": "hop_packages_unavailable"},
                )
                gap = self.hass.states.get(entity_id)
                self.assertTrue(gap is None or gap.state == "unavailable")
            finally:
                release.set()
            await self.hass.async_block_till_done()
            self.assertTrue(events.empty())

        forward = self.hass.config_entries.async_forward_entry_setups

        async def forward_without_registry(entry, platforms):
            self.assertNotIn(STORAGE, self.hass.data)
            await forward(entry, platforms)
            self.assertEqual(self.hass.states.get(entity_id).state, "2")

        with patch.object(
            self.hass.config_entries,
            "async_forward_entry_setups",
            forward_without_registry,
        ):
            self.assertTrue(
                await self.hass.config_entries.async_setup(self.entry.entry_id)
            )
        self.assertCountEqual(
            (await receive(events))["event"]["packages"], [valid, invalid]
        )
        self.assertEqual(self.hass.states.get(entity_id).state, "2")
        self.assertTrue(events.empty())

        await self.hass.async_add_executor_job(put_payload, obsolete)
        self.assertTrue(
            await self.hass.config_entries.async_unload(self.entry.entry_id)
        )
        self.assertEqual(
            (await receive(events))["event"]["error"], "hop_packages_unavailable"
        )
        self.assertTrue(await self.hass.config_entries.async_setup(self.entry.entry_id))
        self.assertEqual(
            (await receive(events))["event"],
            {"packages": None, "error": "invalid_storage"},
        )
        self.assertEqual(self.hass.states.get(entity_id).state, "unavailable")
        self.assertTrue(events.empty())

        await self.hass.async_add_executor_job(put_payload, invalid["package"])
        readback = await self._command("list", namespace="hop_packages")
        self.assertCountEqual(readback["result"], [valid, invalid])
        self.assertCountEqual(
            (await receive(events))["event"]["packages"], readback["result"]
        )
        await self.hass.async_block_till_done()
        self.assertEqual(self.hass.states.get(entity_id).state, "2")
        self.assertTrue(events.empty())

        package_id = valid["package"]["id"]
        socket.async_handle(
            {
                "id": 2,
                "type": "brewery/hop_packages/delete",
                "package_id": package_id,
                "expected_revision": 1,
            }
        )
        self.assertEqual((await receive(events))["error"]["code"], "unauthorized")
        await self.hass.async_block_till_done()
        self.assertTrue(events.empty())
        self.assertEqual(self.hass.states.get(entity_id).state, "2")

        with self._denied_sqlite_commit():
            failed = await self._command(
                "create", namespace="hop_packages", facts=facts
            )
        self.assertEqual(failed["error"]["code"], "unknown_error")
        await self.hass.async_block_till_done()
        self.assertTrue(events.empty())
        self.assertEqual(self.hass.states.get(entity_id).state, "2")

        updated = (
            await self._command(
                "update",
                namespace="hop_packages",
                package_id=package_id,
                expected_revision=1,
                facts={**facts, "notes": "updated"},
            )
        )["result"]
        self.assertCountEqual(
            (await receive(events))["event"]["packages"], [updated, invalid]
        )
        await self.hass.async_block_till_done()
        self.assertEqual(self.hass.states.get(entity_id).state, "2")
        deleted = await self._command(
            "delete",
            namespace="hop_packages",
            package_id=package_id,
            expected_revision=2,
        )
        self.assertTrue(deleted["success"])
        self.assertEqual((await receive(events))["event"]["packages"], [invalid])
        await self.hass.async_block_till_done()
        self.assertEqual(self.hass.states.get(entity_id).state, "1")
        self.assertTrue(events.empty())

    async def test_native_lifecycle_and_permissions(self):
        first = await self.add_valve(name="First", max_pressure=2, initial_setpoint=0)
        second = await self.add_valve(name="Second", initial_reading=1.25)
        setpoint, reading = self.entities(first)
        other_setpoint, other_reading = self.entities(second)
        states = self.hass.states

        self.assertEqual(states.get(setpoint).state, "0.0")
        self.assertEqual(states.get(reading).state, "unknown")
        self.assertEqual(states.get(other_setpoint).state, "unknown")
        self.assertEqual(float(states.get(other_reading).state), 1.25)
        self.assertNotIn("state_class", states.get(reading).attributes)
        self.assertFalse("recorder" in self.hass.config.components)

        owner = await self.hass.auth.async_create_user("Owner")
        reader = await self.hass.auth.async_create_user(
            "Reader", group_ids=[GROUP_ID_READ_ONLY]
        )
        read_only = Context(user_id=reader.id)
        with self.assertRaises(Unauthorized):
            await self.set_pressure(setpoint, 4, context=read_only)
        with self.assertRaises(Unauthorized):
            await self.record(reading, 4, context=read_only)
        for entity_id, write in ((setpoint, self.set_pressure), (reading, self.record)):
            await write(entity_id, 0, context=Context(user_id=owner.id))
            self.assertEqual(float(states.get(entity_id).state), 0)
            self.assertFalse(states.get(entity_id).attributes["above_declared_maximum"])
            await write(entity_id, 10)
            previous = states.get(entity_id)
            self.assertEqual(float(previous.state), 10)
            self.assertTrue(previous.attributes["above_declared_maximum"])
            for invalid in (float("nan"), float("inf"), -0.01, 10.01, 1.001):
                with self.subTest(entity=entity_id, invalid=invalid):
                    with self.assertRaises((ServiceValidationError, ValueError)):
                        await write(entity_id, invalid)
                    self.assertIs(states.get(entity_id), previous)

        await self.record(reading, 2.25)
        stamp = states.get(reading).attributes["measured_at"]
        er.async_get(self.hass).async_update_entity_options(
            reading, "sensor", {CONF_UNIT_OF_MEASUREMENT: UnitOfPressure.PSI}
        )
        await self.hass.async_block_till_done()
        psi = PressureConverter.convert(2.25, UnitOfPressure.BAR, UnitOfPressure.PSI)

        def assert_restored_reading():
            restored = self.hass.states.get(reading)
            self.assertAlmostEqual(float(restored.state), psi, places=2)
            self.assertEqual(
                restored.attributes[CONF_UNIT_OF_MEASUREMENT], UnitOfPressure.PSI
            )
            self.assertEqual(restored.attributes["measured_at"], stamp)

        devices = dr.async_get(self.hass)
        identity = (DOMAIN, first.subentry_id)
        device = devices.async_get_device_by_identifier(identity, self.entry.entry_id)
        self.assertNotEqual(
            device.id,
            devices.async_get_device_by_identifier(
                (DOMAIN, second.subentry_id), self.entry.entry_id
            ).id,
        )

        await self.rename_valve(first)

        self.assertEqual(
            devices.async_get_device_by_identifier(identity, self.entry.entry_id).id,
            device.id,
        )
        self.assertEqual(
            devices.async_get_device_by_identifier(identity, self.entry.entry_id).name,
            "Renamed",
        )
        self.assertEqual(self.entities(first), (setpoint, reading))
        self.assertEqual(float(states.get(setpoint).state), 10)
        assert_restored_reading()
        self.assertNotIn("declared_maximum_bar", states.get(setpoint).attributes)
        self.assertEqual(float(states.get(other_reading).state), 1.25)

        entry_id = self.entry.entry_id
        directory = Path(self.hass.config.config_dir)
        await RestoreStateData.async_save_persistent_states(self.hass)
        await self.hass.config_entries.async_unload(entry_id)
        await self.hass.async_stop(force=True)
        await self.start_core(directory)
        self.entry = self.hass.config_entries.async_get_known_entry(entry_id)
        await self.hass.async_block_till_done()
        states = self.hass.states
        self.assertEqual(self.entities(first), (setpoint, reading))
        self.assertEqual(float(states.get(setpoint).state), 10)
        assert_restored_reading()
        self.assertEqual(states.get(other_setpoint).state, "unknown")
        self.assertEqual(float(states.get(other_reading).state), 1.25)

        self.hass.config_entries.async_remove_subentry(self.entry, first.subentry_id)
        await self.hass.async_block_till_done()
        self.assertIsNone(states.get(setpoint))
        self.assertIsNone(states.get(reading))
        self.assertEqual(self.entities(first), (None, None))
        devices = dr.async_get(self.hass)
        self.assertIsNone(devices.async_get_device_by_identifier(identity, entry_id))
        self.assertIsNotNone(
            devices.async_get_device_by_identifier(
                (DOMAIN, second.subentry_id), entry_id
            )
        )
        self.assertEqual(self.entities(second), (other_setpoint, other_reading))
        self.assertIsNotNone(states.get(other_reading))
        await self.hass.config_entries.async_remove(self.entry.entry_id)
        self.assertIsNone(states.get(other_reading))

    async def test_open_websocket_tracks_changes_after_spunding_reload(self):
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]
        recipe_id = started["batch"]["brew"]["recipe"]["id"]
        socket = self._connect(admin=True)
        replies = self.replies
        self.addCleanup(socket.async_handle_close)
        socket.async_handle({"id": 1, "type": "brewery/brews/subscribe_active"})
        self.assertTrue((await receive(replies))["success"])
        self.assertEqual(
            (await receive(replies))["event"]["brews"][0]["batch_id"], batch_id
        )
        socket.async_handle({"id": 2, "type": "brewery/catalog/subscribe"})
        self.assertTrue((await receive(replies))["success"])
        self.client = self._connect(admin=True)

        async def check_reloaded_membership():
            events = []
            while not replies.empty():
                events.append(await receive(replies))
            self.assertTrue(events)
            self.assertTrue(all(event["id"] == 1 for event in events))
            self.assertEqual(events[-1]["event"]["brews"][0]["batch_id"], batch_id)

        first = await self.add_valve(name="First")
        await check_reloaded_membership()
        second = await self.add_valve(name="Second", initial_setpoint=1)
        await check_reloaded_membership()
        await self.rename_valve(first)
        await check_reloaded_membership()
        self.hass.config_entries.async_remove_subentry(self.entry, first.subentry_id)
        await self.hass.async_block_till_done()
        await check_reloaded_membership()
        setpoint, _ = self.entities(second)
        self.assertEqual(float(self.hass.states.get(setpoint).state), 1)
        recipes = await self._command("list")
        self.assertIn(recipe_id, {item["id"] for item in recipes["result"]})

        cancelled = await self._command(
            "execute",
            namespace="brews",
            batch_id=batch_id,
            action="cancel_brew",
            expected_revision=started["revision"],
        )
        self.assertEqual(cancelled["result"]["outcome"], "applied")
        events = {
            event["id"]: event["event"]
            for event in [await receive(replies), await receive(replies)]
        }
        self.assertEqual(events[1], {"brews": []})
        self.assertIn("batches", events[2]["catalogs"])

    async def test_live_fact_failure_keeps_state_and_success_serializes(self):
        entered, release = Event(), Event()
        writer = AsyncMock(side_effect=HomeAssistantError("write failed"))
        with (
            patch(
                "custom_components.brewery.number.SpundingSetpoint",
                partial(SpundingSetpoint, write_fact=writer),
            ),
            patch(
                "custom_components.brewery.sensor.SpundingReading",
                partial(SpundingReading, write_fact=writer),
            ),
        ):
            valve = await self.add_valve(
                name="Valve", initial_setpoint=0, initial_reading=1
            )
        number, sensor = self.entities(valve)
        owner = await self.hass.auth.async_create_user("Owner")
        for entity_id, write in ((number, self.set_pressure), (sensor, self.record)):
            before = self.hass.states.get(entity_id)
            with self.assertRaisesRegex(HomeAssistantError, "write failed"):
                await write(entity_id, 10, context=Context(user_id=owner.id))
            self.assertIs(self.hass.states.get(entity_id), before)

        writer.reset_mock()
        queued = Event()
        before = self.hass.states.get(sensor)
        first = Context(user_id=owner.id)
        second = Context(user_id=owner.id)
        published = []

        @callback
        def observe(event):
            if event.data["entity_id"] == sensor:
                state = event.data["new_state"]
                published.append((float(state.state), state.context.id))

        self.addCleanup(self.hass.bus.async_listen(EVENT_STATE_CHANGED, observe))

        async def record(device_id, kind, value, timestamp, context):
            self.assertEqual((device_id, kind), (valve.subentry_id, "reading"))
            self.assertIsNotNone(timestamp.tzinfo)
            if value == 2:
                self.assertIs(self.hass.states.get(sensor), before)
                self.assertEqual(context.id, first.id)
                entered.set()
                await release.wait()
            else:
                self.assertEqual(float(self.hass.states.get(sensor).state), 2)
                self.assertEqual(context.id, second.id)

        writer.side_effect = record
        original = SpundingReading.async_record_pressure

        async def track(entity, pressure):
            if pressure == 3:
                queued.set()
            await original(entity, pressure)

        with patch.object(SpundingReading, "async_record_pressure", track):
            task = create_task(self.record(sensor, 2, context=first))
            concurrent = None
            try:
                await wait_for(entered.wait(), 5)
                concurrent = create_task(self.record(sensor, 3, context=second))
                await wait_for(queued.wait(), 5)
                self.assertEqual(writer.await_count, 1)
                self.assertEqual(published, [])
            finally:
                release.set()
                await task
                if concurrent is not None:
                    await concurrent
        await self.hass.async_block_till_done()
        self.assertEqual(writer.await_count, 2)
        self.assertEqual(published, [(2, first.id), (3, second.id)])

    async def _complete_for_carbonation(self, batch_id, *, legacy_sessions=None):
        def make_completed(store):
            with store.transaction():
                current = store.read("batch", batch_id)
                batch = current.payload
                batch["brew"]["process"]["initial_stage"] = "completed"
                if legacy_sessions is not None:
                    batch["carbonations"] = legacy_sessions
                return store.replace(
                    "batch",
                    batch_id,
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=current.revision,
                )

        return await self.entry.runtime_data.async_run(make_completed)

    async def test_native_pressure_orders_with_finish_swap_and_deletion(self):
        first = await self._start_brew_for_ws()
        second = await self._start_brew_for_ws()
        batch_a, batch_b = first["batch"]["id"], second["batch"]["id"]
        for batch in (batch_a, batch_b):
            await self._complete_for_carbonation(batch)

        async def read(batch):
            result = await self._command("get", namespace="carbonation", batch_id=batch)
            self.assertTrue(result["success"], result)
            return result["result"]

        async def save(batch, session_id, candidate=None):
            data = await read(batch)
            payload = {} if candidate is None else {"session": candidate}
            result = await self._command(
                "save",
                namespace="carbonation",
                batch_id=batch,
                session_id=session_id,
                expected_revision=data["revision"],
                **payload,
            )
            self.assertTrue(result["success"], result)
            return result["result"]

        def assigned(source, name, started_at):
            return {
                "id": name,
                "method": "forced",
                "started_at": started_at,
                "spunding_assignments": [
                    {
                        "id": name + "-valve",
                        "source_id": source,
                        "started_at": started_at,
                    }
                ],
            }

        original_record = CarbonationSessions.record_pressure
        for change in ("finish", "swap", "delete", "backdated", "free_to_equal"):
            with self.subTest(change=change):
                valve = await self.add_valve(
                    name=change, initial_setpoint=1, initial_reading=1.5
                )
                number, sensor = self.entities(valve)
                first_id, second_id = change + "-a", change + "-b"
                active = assigned(
                    valve.subentry_id, first_id, dt_util.utcnow().isoformat()
                )
                if change != "free_to_equal":
                    # Keep coverage of native races for pre-EFSM active sessions.
                    existing = (await read(batch_a))["batch"].get("carbonations", [])
                    await self._complete_for_carbonation(
                        batch_a, legacy_sessions=[*existing, active]
                    )
                barrier = ThreadEvent()
                entered = {kind: Event() for kind in ("setpoint", "reading")}
                loop = get_running_loop()

                def blocked(
                    store,
                    source,
                    kind,
                    value,
                    submitted_at,
                    *,
                    _loop=loop,
                    _entered=entered,
                    _barrier=barrier,
                    **kwargs,
                ):
                    _loop.call_soon_threadsafe(_entered[kind].set)
                    if not _barrier.wait(10):
                        raise RuntimeError("Timed out waiting for assignment change")
                    return original_record(
                        store, source, kind, value, submitted_at, **kwargs
                    )

                submitted = dt_util.utcnow()
                with patch.object(CarbonationSessions, "record_pressure", blocked):
                    pending = [
                        create_task(self.set_pressure(number, 2)),
                        create_task(self.record(sensor, 2.5)),
                    ]
                    try:
                        with patch.object(dt_util, "utcnow", return_value=submitted):
                            await wait_for(
                                gather(*(event.wait() for event in entered.values())), 5
                            )
                        cutoff = dt_util.utcnow().isoformat()
                        if change in {"delete", "backdated"}:
                            await save(batch_a, first_id)
                        elif change != "free_to_equal":
                            closed = deepcopy(active)
                            closed["ended_at"] = cutoff
                            closed["spunding_assignments"][0]["ended_at"] = cutoff
                            await save(batch_a, first_id, closed)
                        if change != "finish":
                            if change == "backdated":
                                cutoff = (submitted - timedelta(seconds=1)).isoformat()
                            elif change in {"delete", "free_to_equal"}:
                                cutoff = submitted.isoformat()
                            saved = await self._command(
                                "execute",
                                namespace="carbonation",
                                batch_id=batch_b,
                                session_id=second_id,
                                expected_revision=(await read(batch_b))["revision"],
                                command="start_continuous",
                                confirm_skips=False,
                                payload={
                                    "session": assigned(
                                        valve.subentry_id, second_id, cutoff
                                    )
                                },
                            )
                            self.assertTrue(saved["success"], saved)
                        self.assertEqual(float(self.hass.states.get(number).state), 1)
                        self.assertEqual(float(self.hass.states.get(sensor).state), 1.5)
                    finally:
                        barrier.set()
                        outcomes = await gather(*pending, return_exceptions=True)

                a = (await read(batch_a))["batch"].get("carbonations", [])
                b = (await read(batch_b))["batch"].get("carbonations", [])
                self.assertTrue(all(not row.get("facts") for row in [*a, *b]))
                self.assertTrue(
                    all(
                        isinstance(result, ServiceValidationError)
                        for result in outcomes
                    ),
                    outcomes,
                )
                self.assertEqual(float(self.hass.states.get(number).state), 1)
                self.assertEqual(float(self.hass.states.get(sensor).state), 1.5)
                await self.rename_valve(valve)
                self.assertEqual(float(self.hass.states.get(number).state), 1)
                self.assertEqual(float(self.hass.states.get(sensor).state), 1.5)

                if change == "finish":
                    await self.set_pressure(number, 2)
                    await self.record(sensor, 2.5)
                    a = (await read(batch_a))["batch"]["carbonations"]
                    self.assertTrue(all(not row.get("facts") for row in a))
                    await self.rename_valve(valve)
                    self.assertEqual(float(self.hass.states.get(number).state), 2)
                    self.assertEqual(float(self.hass.states.get(sensor).state), 2.5)

    async def test_reservations_are_atomic_across_batches(self):
        first = await self._start_brew_for_ws()
        second = await self._start_brew_for_ws()
        ids = [first["batch"]["id"], second["batch"]["id"]]
        valve = await self.add_valve(name="Concurrent")
        revisions = [await self._complete_for_carbonation(batch_id) for batch_id in ids]
        storage = self.entry.runtime_data
        boundary = dt_util.parse_datetime("2026-12-26T07:00:00Z")
        self.assertIsNotNone(boundary)
        earlier_start = "2026-12-26T06:59:59Z"
        active = {
            "id": "session",
            "method": "forced",
            "started_at": earlier_start,
            "spunding_assignments": [
                {
                    "id": "assignment",
                    "source_id": valve.subentry_id,
                    "started_at": boundary.isoformat(),
                }
            ],
        }

        async def save(index, candidate):
            return await storage.async_run(
                lambda store: CarbonationSessions(store, DocumentLoader()).save(
                    ids[index],
                    candidate["id"],
                    candidate,
                    expected_revision=revisions[index],
                )
            )

        async def start(index):
            return await storage.async_run(
                lambda store: CarbonationSessions(store, DocumentLoader()).execute(
                    ids[index],
                    active["id"],
                    "start_continuous",
                    {"session": active},
                    expected_revision=revisions[index],
                    clock=dt_util.utcnow,
                )
            )

        outcomes = await gather(
            *(start(index) for index in range(2)),
            return_exceptions=True,
        )
        self.assertEqual(
            sum(isinstance(result, AssignmentConflict) for result in outcomes), 1
        )
        loser = next(
            index
            for index, result in enumerate(outcomes)
            if isinstance(result, AssignmentConflict)
        )
        winner = 1 - loser
        self.assertEqual(outcomes[winner].revision, revisions[winner] + 1)

        async def read(index):
            return await storage.async_run(
                lambda store: store.read("batch", ids[index])
            )

        unchanged = await read(loser)
        self.assertEqual(unchanged.revision, revisions[loser])
        self.assertFalse(unchanged.payload.get("carbonations"))
        historical = deepcopy(active)
        earlier = (boundary - timedelta(hours=2)).isoformat()
        historical["started_at"] = earlier
        historical["ended_at"] = "2026-12-26T12:00:00+05:00"
        historical["spunding_assignments"][0].update(
            started_at=earlier, ended_at=historical["ended_at"]
        )
        saved = await save(loser, historical)
        revisions[loser] = saved.revision
        revisions[winner] = outcomes[winner].revision
        overlapping = deepcopy(outcomes[winner].payload["carbonations"][0])
        overlapping["spunding_assignments"][0]["started_at"] = earlier_start
        with self.assertRaises(AssignmentConflict):
            await save(winner, overlapping)
        self.assertEqual(await read(winner), outcomes[winner])
        historical["ended_at"] = "2026-12-26T12:00:01+05:00"
        historical["spunding_assignments"][0]["ended_at"] = historical["ended_at"]
        with self.assertRaises(AssignmentConflict):
            await save(loser, historical)
        self.assertEqual((await read(loser)).payload, saved.payload)

    async def test_legacy_sessions_are_readable_but_can_only_be_deleted(self):
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]
        valve = await self.add_valve(name="Legacy valve", initial_setpoint=1.5)
        number, _ = self.entities(valve)
        legacy = [
            {"id": "legacy-a", "method": "forced"},
            {
                "id": "legacy-b",
                "method": "forced",
                "ended_at": "2026-12-26T12:00:00+05:00",
            },
        ]
        revision = await self._complete_for_carbonation(
            batch_id, legacy_sessions=legacy
        )

        async def command(name, **values):
            return await self._command(
                name, namespace="carbonation", batch_id=batch_id, **values
            )

        before = (await command("get"))["result"]
        self.assertEqual(before["batch"]["carbonations"], legacy)
        self.assertNotIn("occupied_by", before["devices"][0])
        begins = dt_util.utcnow().isoformat()
        active = {
            "id": "live",
            "method": "forced",
            "started_at": begins,
            "spunding_assignments": [
                {
                    "id": "live assignment",
                    "source_id": valve.subentry_id,
                    "started_at": begins,
                }
            ],
        }
        start = await command(
            "execute",
            session_id="live",
            command="start_continuous",
            payload={"session": active},
            expected_revision=revision,
            confirm_skips=False,
        )
        self.assertTrue(start["success"], start)
        await self.set_pressure(number, 2)
        live = (await command("get"))["result"]
        active = live["batch"]["carbonations"][-1]
        self.assertEqual(active["facts"][0]["pressure_bar"], 2)
        live_revision = live["revision"]
        for row in legacy:
            altered = {**row, "started_at": "2026-12-26T06:00:00Z"}
            for candidate in (row, altered):
                rejected = await command(
                    "save",
                    session_id=row["id"],
                    session=candidate,
                    expected_revision=live_revision,
                )
                self.assertEqual(rejected["error"]["code"], "invalid_carbonation")
        stale = await command("save", session_id="legacy-a", expected_revision=revision)
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        self.assertEqual((await command("get"))["result"], live)

        previous_state = self.hass.states.get(number)
        for index, row in enumerate(legacy):
            removed = (
                await command(
                    "save", session_id=row["id"], expected_revision=live_revision
                )
            )["result"]
            self.assertEqual(removed["revision"], live_revision + 1)
            self.assertEqual(
                removed["batch"]["carbonations"], [*legacy[index + 1 :], active]
            )
            self.assertEqual(removed["devices"], live["devices"])
            self.assertIs(self.hass.states.get(number), previous_state)
            live_revision = removed["revision"]

    async def test_forced_without_equipment_keeps_a_disconnected_regulator_gap(self):
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]
        revision = await self._complete_for_carbonation(batch_id)
        monday = dt_util.utcnow() - timedelta(days=4)
        tuesday = monday + timedelta(days=1)
        wednesday = tuesday + timedelta(days=1)
        thursday = wednesday + timedelta(days=1)
        friday = thursday + timedelta(minutes=5)
        dates = [
            value.isoformat()
            for value in (monday, tuesday, wednesday, thursday, friday)
        ]
        session = {
            "id": "forced",
            "method": "forced",
            "target_vols": 2.4,
            "started_at": dates[0],
            "ended_at": dates[-1],
            "facts": [
                {
                    "id": "temp",
                    "at": dates[0],
                    "kind": "temperature_reading",
                    "temperature_c": 4,
                },
                {
                    "id": "draw",
                    "at": dates[0],
                    "kind": "regulator_setting",
                    "pressure_bar": 1.2,
                },
                {"id": "off", "at": dates[1], "kind": "regulator_disconnected"},
                {
                    "id": "gas",
                    "at": dates[2],
                    "kind": "co2_added",
                    "pressure_after_bar": 0.9,
                },
                {
                    "id": "on",
                    "at": dates[3],
                    "kind": "regulator_setting",
                    "pressure_bar": 0,
                },
            ],
            "final_measurements": {"pressure_bar": 0.8, "temperature_c": 4},
        }
        command = {
            "namespace": "carbonation",
            "batch_id": batch_id,
            "session_id": "forced",
        }
        result = await self._command(
            "save", **command, session=session, expected_revision=revision
        )
        self.assertTrue(result["success"], result)
        self.assertEqual(result["result"]["devices"], [])
        self.assertEqual(result["result"]["batch"]["carbonations"], [session])
        expected = [
            {"started_at": dates[0], "ended_at": dates[1], "pressure_bar": 1.2},
            {"started_at": dates[3], "ended_at": dates[-1], "pressure_bar": 0},
        ]
        self.assertEqual(result["result"]["regulator_intervals"]["forced"], expected)
        corrected = deepcopy(session)
        corrected["facts"][2]["at"] = dates[2]
        changed = await self._command(
            "save",
            **command,
            session=corrected,
            expected_revision=result["result"]["revision"],
        )
        expected[0]["ended_at"] = dates[2]
        self.assertEqual(changed["result"]["regulator_intervals"]["forced"], expected)
        self.assertEqual(
            changed["result"]["batch"]["carbonations"][0]["facts"][3],
            session["facts"][3],
        )

        calculation = await self._command(
            "calculate",
            namespace="carbonation",
            temperature_c=4,
            target_vols=2.4,
            pressure_bar=0.8,
        )
        self.assertTrue(calculation["success"], calculation)
        self.assertGreater(calculation["result"]["recommended_pressure_bar"], 0)
        self.assertGreater(calculation["result"]["equilibrium_estimate_vols"], 1.5)
        series = await self._command(
            "calculate",
            namespace="carbonation",
            target_vols=2.4,
            temperatures_c=[4, -1],
        )
        self.assertEqual(
            series["result"]["pressure_series_bar"],
            [calculation["result"]["recommended_pressure_bar"], None],
        )
        self.assertEqual(
            changed["result"]["final_estimates_vols"]["forced"],
            calculation["result"]["equilibrium_estimate_vols"],
        )

    async def test_conflicting_carbonation_save_can_retry_without_the_valve(self):
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]
        valve = await self.add_valve(name="Occupied valve", initial_setpoint=1)
        revision = await self._complete_for_carbonation(batch_id)
        begins = dt_util.utcnow().isoformat()
        owner = {
            "id": "owner",
            "method": "spunding",
            "started_at": begins,
            "spunding_assignments": [
                {
                    "id": "owner-valve",
                    "source_id": valve.subentry_id,
                    "started_at": begins,
                }
            ],
        }

        async def command(name, **values):
            return await self._command(
                name, namespace="carbonation", batch_id=batch_id, **values
            )

        async def start(session, revision):
            return await command(
                "execute",
                session_id=session["id"],
                payload={"session": session},
                command="start_spunding",
                confirm_skips=False,
                expected_revision=revision,
            )

        created = await start(owner, revision)
        self.assertTrue(created["success"], created)
        revision = created["result"]["revision"]
        draft = {
            **owner,
            "id": "draft",
            "spunding_assignments": [
                {**owner["spunding_assignments"][0], "id": "draft-valve"}
            ],
        }
        refused = await start(draft, revision)
        self.assertEqual(refused["error"]["code"], "spunding_assignment_conflict")
        snapshot = (await command("get"))["result"]
        self.assertEqual(snapshot["revision"], revision)
        self.assertEqual(
            [row["id"] for row in snapshot["batch"]["carbonations"]], ["owner"]
        )

        saved = await start({**draft, "spunding_assignments": []}, revision)
        self.assertTrue(saved["success"], saved)
        readback = (await command("get"))["result"]
        self.assertEqual(readback["revision"], revision + 1)
        original, corrected = readback["batch"]["carbonations"]
        self.assertEqual(
            original["spunding_assignments"], owner["spunding_assignments"]
        )
        self.assertEqual(corrected["id"], "draft")
        self.assertFalse(corrected.get("spunding_assignments"))

    async def test_recovers_committed_pressure_only_for_current_assignment(self):
        self.original["carbonation"] = 2.4
        started = await self._start_brew_for_ws()
        valve = await self.add_valve(name="Recovery", initial_setpoint=1)
        setpoint, reading = self.entities(valve)
        batch_id = started["batch"]["id"]
        began = dt_util.utcnow() - timedelta(minutes=10)
        session = {
            "id": "spunding",
            "method": "spunding",
            "target_vols": 2.1,
            "started_at": began.isoformat(),
            "spunding_assignments": [
                {
                    "id": "assignment",
                    "source_id": valve.subentry_id,
                    "started_at": began.isoformat(),
                }
            ],
        }

        async def change(candidate, revision):
            return await self.entry.runtime_data.async_run(
                lambda store: CarbonationSessions(store, DocumentLoader()).save(
                    batch_id, session["id"], candidate, expected_revision=revision
                )
            )

        revision = await self._complete_for_carbonation(batch_id)
        result = await self._command(
            "execute",
            namespace="carbonation",
            batch_id=batch_id,
            session_id=session["id"],
            expected_revision=revision,
            command="start_spunding",
            payload={"session": session},
            confirm_skips=False,
        )
        self.assertTrue(result["success"], result)
        request = {
            "batch_id": batch_id,
            "session_id": session["id"],
            "assignment_id": "assignment",
            "source_id": valve.subentry_id,
            "expected_revision": result["result"]["revision"],
            "fact_id": "card-action",
            "kind": "setpoint",
            "pressure_bar": 1.5,
        }
        self.client.user = await self.hass.auth.async_create_user("Owner")
        schema_reads = []
        read_text = Path.read_text

        def observe_read(path, *args, **kwargs):
            if path.is_relative_to(_SCHEMAS):
                schema_reads.append(path.name)
            return read_text(path, *args, **kwargs)

        context = Context(user_id=self.client.user.id)
        with (
            patch.object(Path, "read_text", observe_read),
            patch.object(
                type(self.client), "context", return_value=context
            ) as get_context,
        ):
            published = await self._command(
                "pressure", namespace="carbonation", **request
            )
            self.assertTrue(published["success"], published)
            state = self.hass.states.get(setpoint)
            self.assertEqual(float(state.state), 1.5)
            self.assertEqual(state.context.id, context.id)
            self.assertEqual(get_context.call_args.args[0]["id"], published["id"])
            history = SpundingHistory(self.entry.runtime_data)
            restored = await history.async_restore(
                valve.subentry_id, "setpoint", dt_util.utcnow()
            )
            self.assertIsNotNone(restored)
            self.assertEqual(restored["pressure_bar"], 1.5)
        self.assertEqual(schema_reads, [])
        stale = await self._command("pressure", namespace="carbonation", **request)
        self.assertFalse(stale["success"], stale)
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        readback = await self._command(
            "get", namespace="carbonation", batch_id=batch_id
        )
        self.assertEqual(
            [
                row["id"]
                for row in readback["result"]["batch"]["carbonations"][0]["facts"]
            ],
            ["card-action"],
        )

        before_setup = readback["result"]["batch"]["carbonations"][0]
        setup = before_setup["process_execution"]["entries"][-1]
        self.assertEqual(setup["stage"], "setting_spunding")
        for transition, source, target, pressure in (
            ("confirm_spunding", setup["id"], "holding", {"pressure_bar": 0.8}),
            ("check", "holding", "native-check", {}),
        ):
            moved = await self._command(
                "execute",
                namespace="carbonation",
                batch_id=batch_id,
                session_id=session["id"],
                expected_revision=readback["result"]["revision"],
                command=transition,
                payload={"from_entry_id": source, "entry_id": target, **pressure},
                confirm_skips=False,
            )
            self.assertTrue(moved["success"], moved)
            readback = moved
            if pressure:
                changed = moved["result"]["batch"]["carbonations"][0]
                entry = changed["process_execution"]["entries"][-1]
                fact = changed["facts"][-1]
                self.assertEqual(changed["facts"][:-1], before_setup["facts"])
                self.assertEqual(entry["effect_fact"], fact)
                self.assertEqual(
                    (
                        fact["at"],
                        fact["kind"],
                        fact["pressure_bar"],
                        fact["spunding_assignment_id"],
                    ),
                    (entry["at"], "spunding_setting", 0.8, "assignment"),
                )
                self.assertEqual(float(self.hass.states.get(setpoint).state), 1.5)

        native = await self._command(
            "pressure",
            namespace="carbonation",
            **{
                **request,
                "kind": "reading",
                "fact_id": "native-reading",
                "pressure_bar": 1.1,
                "expected_revision": readback["result"]["revision"],
            },
        )
        self.assertTrue(native["success"], native)
        self.assertEqual(float(self.hass.states.get(reading).state), 1.1)
        self.assertEqual(float(self.hass.states.get(setpoint).state), 1.5)
        projection = (
            await self._command("get", namespace="carbonation", batch_id=batch_id)
        )["result"]
        candidate = projection["batch"]["carbonations"][0]
        self.assertEqual(
            projection["spunding_processes"][session["id"]]["commands"],
            [
                {"name": name, "skipped_actions": []}
                for name in ("continue_spunding", "finish")
            ],
        )
        self.assertEqual(candidate["facts"][-1]["stage_entry_id"], "native-check")
        candidate["facts"].append(
            {
                "id": "manual-reading",
                "kind": "pressure_reading",
                "at": dt_util.utcnow().isoformat(),
                "pressure_bar": 0.9,
            }
        )
        manual = await self._command(
            "save",
            namespace="carbonation",
            batch_id=batch_id,
            session_id=session["id"],
            session=candidate,
            expected_revision=projection["revision"],
        )
        self.assertTrue(manual["success"], manual)
        self.assertEqual(float(self.hass.states.get(reading).state), 1.1)
        self.assertEqual(
            [
                (fact["kind"], fact.get("spunding_assignment_id"), fact["pressure_bar"])
                for fact in (
                    await self._command(
                        "get", namespace="carbonation", batch_id=batch_id
                    )
                )["result"]["batch"]["carbonations"][0]["facts"]
            ],
            [
                ("spunding_setting", "assignment", 1.5),
                ("spunding_setting", "assignment", 0.8),
                ("pressure_reading", "assignment", 1.1),
                ("pressure_reading", None, 0.9),
            ],
        )

        restore_path = Path(self.hass.config.path(".storage", "core.restore_state"))
        await RestoreStateData.async_save_persistent_states(self.hass)
        before_crash = await self.hass.async_add_executor_job(restore_path.read_bytes)

        with (
            patch.object(
                SpundingSetpoint,
                "async_write_ha_state",
                side_effect=HomeAssistantError("publication failed"),
            ),
            self.assertRaisesRegex(HomeAssistantError, "publication failed"),
        ):
            await self.set_pressure(setpoint, 2)
        self.assertEqual(float(self.hass.states.get(setpoint).state), 1.5)

        async def restart(native_cache=None):
            entry_id = self.entry.entry_id
            directory = Path(self.hass.config.config_dir)
            if native_cache is None:
                await RestoreStateData.async_save_persistent_states(self.hass)
            await self.hass.config_entries.async_unload(entry_id)
            await self.hass.async_stop(force=True)
            if native_cache is not None:
                # Restore the cache from before the failed publication. A normal
                # unload may persist the newer in-memory value despite the failure.
                await self.hass.async_add_executor_job(
                    restore_path.write_bytes, native_cache
                )
            await self.start_core(directory)
            self.entry = self.hass.config_entries.async_get_known_entry(entry_id)
            await self.hass.async_block_till_done()

        async def read():
            return await self.entry.runtime_data.async_run(
                lambda store: store.read("batch", batch_id)
            )

        committed = await read()
        adjusted = deepcopy(committed.payload["carbonations"][0])
        adjusted["facts"][-1]["pressure_bar"] = 4
        await change(adjusted, committed.revision)
        committed = await read()
        self.assertEqual(len(committed.payload["carbonations"][0]["facts"]), 5)
        native_cache_values = []
        get_native_cache = SpundingSetpoint.async_get_last_number_data

        async def observe_native_cache(entity):
            cached = await get_native_cache(entity)
            native_cache_values.append(
                cached.native_value if cached is not None else None
            )
            return cached

        with (
            patch.object(
                SpundingSetpoint, "async_set_native_value", AsyncMock()
            ) as setter,
            patch.object(
                SpundingSetpoint, "async_get_last_number_data", observe_native_cache
            ),
        ):
            await restart(before_crash)
            setter.assert_not_awaited()
        self.assertEqual(native_cache_values, [1.5])
        self.assertEqual(float(self.hass.states.get(setpoint).state), 2)
        self.assertEqual(float(self.hass.states.get(reading).state), 1.1)
        self.assertEqual(await read(), committed)
        self.client = self._connect(admin=True)
        export = await self._batch_command("export", batch_id=batch_id)
        self.assertTrue(export["success"], export)
        [recipe] = json.loads(export["result"]["document"])["beerjson"]["recipes"]
        self.assertEqual(recipe["carbonation"], 2.4)
        self.assertNotIn("carbonations", recipe)

        replacement = await self.add_valve(name="Replacement", initial_setpoint=1)
        replacement_setpoint, replacement_reading = self.entities(replacement)

        async def transition(command, source, target, revision):
            reply = await self._command(
                "execute",
                namespace="carbonation",
                batch_id=batch_id,
                session_id=session["id"],
                expected_revision=revision,
                command=command,
                payload={"from_entry_id": source, "entry_id": target},
                confirm_skips=False,
            )
            self.assertTrue(reply["success"], reply)
            return reply["result"]

        resumed = await transition(
            "continue_spunding", "native-check", "holding-2", committed.revision
        )
        row = deepcopy(resumed["batch"]["carbonations"][0])
        history = deepcopy(row["process_execution"])
        swapped_at = dt_util.utcnow().isoformat()
        original = {**row["spunding_assignments"][0], "ended_at": swapped_at}
        row["spunding_assignments"] = [
            original,
            {
                "id": "replacement",
                "source_id": replacement.subentry_id,
                "started_at": swapped_at,
            },
        ]
        swapped = await change(row, resumed["revision"])
        await self.set_pressure(replacement_setpoint, 1.25)
        recorded = await read()
        row = recorded.payload["carbonations"][0]
        self.assertEqual(row["process_execution"], history)
        self.assertEqual(
            {
                key: row["spunding_assignments"][0][key]
                for key in ("id", "source_id", "started_at", "ended_at")
            },
            {
                key: original[key]
                for key in ("id", "source_id", "started_at", "ended_at")
            },
        )
        self.assertEqual(recorded.revision, swapped.revision + 1)
        self.assertEqual(
            (
                row["facts"][-1]["kind"],
                row["facts"][-1]["spunding_assignment_id"],
                row["facts"][-1]["pressure_bar"],
            ),
            ("spunding_setting", "replacement", 1.25),
        )
        checked = await transition(
            "check", "holding-2", "native-check-2", recorded.revision
        )
        await self.record(replacement_reading, 0.9)
        measured = await read()
        self.assertEqual(measured.revision, checked["revision"] + 1)
        self.assertEqual(
            measured.payload["carbonations"][0]["facts"][-1]["stage_entry_id"],
            "native-check-2",
        )

        finished = await self._command(
            "execute",
            namespace="carbonation",
            batch_id=batch_id,
            session_id=session["id"],
            expected_revision=measured.revision,
            command="finish",
            payload={"from_entry_id": "native-check-2"},
            confirm_skips=False,
        )
        self.assertTrue(finished["success"], finished)
        closed = finished["result"]["batch"]["carbonations"][0]
        self.assertEqual(
            closed["spunding_assignments"][1]["ended_at"], closed["ended_at"]
        )
        self.assertEqual(closed["final_measurements"], {"pressure_bar": 0.9})
        await self.set_pressure(setpoint, 3)
        closed["spunding_assignments"][0]["started_at"] = (
            began + timedelta(seconds=1)
        ).isoformat()
        closed["facts"][0]["pressure_bar"] = 4
        corrected = await change(closed, finished["result"]["revision"])
        await restart()
        self.assertEqual(float(self.hass.states.get(setpoint).state), 3)
        self.assertEqual((await read()).revision, corrected.revision)


class SpundingRecorderTest(_SpundingTestCase):
    with_recorder = True

    async def test_repeated_readings_reach_sqlite_recorder(self):
        valve = await self.add_valve(name="History")
        _, sensor = self.entities(valve)
        start = dt_util.utcnow()
        times = [start, start + timedelta(seconds=1)]
        with patch("custom_components.brewery.adapters.spunding.dt_util") as clock:
            clock.utcnow.side_effect = times
            await self.record(sensor, 1.25)
            await self.record(sensor, 1.25)
        await self.hass.async_block_till_done()
        recorder = get_instance(self.hass)
        # Queue a barrier even if the worker has just dequeued the last state.
        committed = get_running_loop().create_future()
        recorder.queue_task(SynchronizeTask(committed))
        await wait_for(committed, 5)
        read_history = partial(
            get_significant_states,
            self.hass,
            start,
            dt_util.utcnow() + timedelta(seconds=1),
            [sensor],
            include_start_time_state=False,
            significant_changes_only=False,
        )
        result = await recorder.async_add_executor_job(read_history)
        self.assertEqual(
            [
                (float(row.state), row.attributes["measured_at"])
                for row in result[sensor]
            ],
            [(1.25, time.isoformat()) for time in times],
        )
