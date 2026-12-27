from asyncio import Event, create_task, wait_for
from datetime import timedelta
from functools import partial
from pathlib import Path
from unittest.mock import AsyncMock, patch

from homeassistant import auth, loader
from homeassistant.auth.const import GROUP_ID_READ_ONLY
from homeassistant.bootstrap import async_load_base_functionality
from homeassistant.components.recorder import get_instance
from homeassistant.components.recorder.history import get_significant_states
from homeassistant.config_entries import SOURCE_USER, ConfigEntries
from homeassistant.const import (
    CONF_UNIT_OF_MEASUREMENT,
    EVENT_HOMEASSISTANT_STARTED,
    EVENT_STATE_CHANGED,
    UnitOfPressure,
)
from homeassistant.core import Context, HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import (
    HomeAssistantError,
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
from custom_components.brewery.number import SpundingSetpoint
from custom_components.brewery.sensor import SpundingReading

COMPONENTS = Path(__file__).resolve().parents[1] / "custom_components"


class SpundingTest(WebSocketTestCase):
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

    async def test_repeated_readings_reach_sqlite_recorder(self):
        async_initialize_recorder(self.hass)
        self.assertTrue(
            await async_setup_component(
                self.hass, "recorder", {"recorder": {"commit_interval": 0}}
            )
        )
        self.hass.bus.async_fire(EVENT_HOMEASSISTANT_STARTED)
        valve = await self.add_valve(name="History")
        _, sensor = self.entities(valve)
        start = dt_util.utcnow()
        times = [start, start + timedelta(seconds=1)]
        with patch("custom_components.brewery.sensor.dt_util") as clock:
            clock.utcnow.side_effect = times
            await self.record(sensor, 1.25)
            await self.record(sensor, 1.25)
        await self.hass.async_block_till_done()
        recorder = get_instance(self.hass)
        await recorder.async_block_till_done()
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
