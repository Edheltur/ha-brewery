from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock, patch

from homeassistant import auth, loader
from homeassistant.auth.const import GROUP_ID_READ_ONLY
from homeassistant.bootstrap import async_load_base_functionality
from homeassistant.config_entries import SOURCE_USER, ConfigEntries
from homeassistant.core import Context, HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import (
    HomeAssistantError,
    ServiceValidationError,
    Unauthorized,
)
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.restore_state import RestoreStateData
from homeassistant.setup import async_setup_component

from custom_components.brewery import DOMAIN
from custom_components.brewery.number import SpundingSetpoint

COMPONENTS = Path(__file__).resolve().parents[1] / "custom_components"


class SpundingTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        directory = Path(self.enterContext(TemporaryDirectory()))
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
        with self.assertRaises(ServiceValidationError):
            await self.record(reading, 1.001)
        with self.assertRaises(ServiceValidationError):
            await self.set_pressure(setpoint, 1.001)

        await self.set_pressure(setpoint, 2.01, context=Context(user_id=owner.id))
        self.assertTrue(states.get(setpoint).attributes["above_declared_maximum"])
        await self.record(reading, 0)
        self.assertEqual(float(states.get(reading).state), 0)
        stamp = states.get(reading).attributes["measured_at"]

        devices = dr.async_get(self.hass)
        identity = (DOMAIN, first.subentry_id)
        device = devices.async_get_device_by_identifier(identity, self.entry.entry_id)
        self.assertNotEqual(
            device.id,
            devices.async_get_device_by_identifier(
                (DOMAIN, second.subentry_id), self.entry.entry_id
            ).id,
        )

        flows = self.hass.config_entries.subentries
        flow = await flows.async_init(
            (self.entry.entry_id, "spunding"),
            context={"source": "reconfigure", "subentry_id": first.subentry_id},
        )
        result = await flows.async_configure(flow["flow_id"], {"name": "Renamed"})
        self.assertEqual(result["type"], FlowResultType.ABORT)
        await self.hass.async_block_till_done()
        self.assertEqual(
            devices.async_get_device_by_identifier(identity, self.entry.entry_id).id,
            device.id,
        )
        self.assertEqual(
            devices.async_get_device_by_identifier(identity, self.entry.entry_id).name,
            "Renamed",
        )
        self.assertEqual(self.entities(first), (setpoint, reading))
        self.assertEqual(float(states.get(setpoint).state), 2.01)
        self.assertEqual(float(states.get(reading).state), 0)
        self.assertEqual(states.get(reading).attributes["measured_at"], stamp)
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
        self.assertEqual(float(states.get(setpoint).state), 2.01)
        self.assertEqual(float(states.get(reading).state), 0)
        self.assertEqual(states.get(reading).attributes["measured_at"], stamp)
        self.assertEqual(states.get(other_setpoint).state, "unknown")
        self.assertEqual(float(states.get(other_reading).state), 1.25)

        self.hass.config_entries.async_remove_subentry(self.entry, first.subentry_id)
        await self.hass.async_block_till_done()
        self.assertIsNone(states.get(setpoint))
        self.assertIsNone(states.get(reading))
        self.assertIsNotNone(states.get(other_reading))
        await self.hass.config_entries.async_remove(self.entry.entry_id)
        self.assertIsNone(states.get(other_reading))

    async def test_setting_fact_failure_precedes_publication(self):
        subentry = await self.add_valve(name="Valve", initial_setpoint=0)
        writer = AsyncMock(side_effect=HomeAssistantError("write failed"))
        number = SpundingSetpoint(subentry, writer)
        number.async_write_ha_state = Mock()

        with self.assertRaisesRegex(HomeAssistantError, "write failed"):
            await number.async_set_native_value(10)
        self.assertEqual(number.native_value, 0)
        number.async_write_ha_state.assert_not_called()

        async def record(device_id, kind, value, timestamp, context):
            self.assertEqual(
                (device_id, kind, value), (subentry.subentry_id, "setpoint", 10)
            )
            self.assertIsNotNone(timestamp.tzinfo)
            self.assertEqual(number.native_value, 0)
            number.async_write_ha_state.assert_not_called()

        writer.side_effect = record
        await number.async_set_native_value(10)
        self.assertEqual(number.native_value, 10)
        number.async_write_ha_state.assert_called_once_with()
