"""Signed forced-carbonation balances through the registered HA commands."""

from unittest.mock import AsyncMock, patch

from brew_fixtures import completed_brew_batch
from homeassistant.auth.permissions.const import POLICY_READ
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from ws_support import WebSocketTestCase

from custom_components import brewery
from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.catalog_projection import batch_summary

CLOSED = {
    "liquid_initial_l": 27,
    "liquid_target_l": 27,
    "target_vols": 2.4,
    "initial_temperature_c": 12,
    "target_temperature_c": 4,
    "initial_pressure_bar": 1,
    "initial_co2_fraction": 1,
    "headspace_initial_l": 5,
    "headspace_target_l": 5,
    "residual_source": "equilibrium",
}


class ForcedCO2WebSocketTest(WebSocketTestCase):
    async def preview(self, inputs):
        reply = await self._command(
            "forced_co2_preview", namespace="carbonation", inputs=inputs
        )
        self.assertTrue(reply["success"], reply)
        return reply["result"]

    async def test_signed_balance_reference_cases(self):
        atmospheric = {
            **CLOSED,
            "liquid_initial_l": 15,
            "liquid_target_l": 15,
            "headspace_initial_l": 4,
            "headspace_target_l": 4,
            "initial_temperature_c": 20,
            "initial_pressure_bar": 0,
        }
        for inputs, expected in (
            (atmospheric, (0.842211150, 46.009293675, 5.855978996, 51.865272671)),
            (CLOSED, (2.149729817, 13.305113759, -2.217968420, 11.087145339)),
            (
                {**CLOSED, "initial_temperature_c": 20},
                (1.673408930, 38.627761051, -1.708042986, 36.919718065),
            ),
            (
                {**CLOSED, "liquid_target_l": 26.9, "headspace_target_l": 5.1},
                (2.149729817, 12.832553759, -1.888616186, 10.943937573),
            ),
        ):
            with self.subTest(inputs=inputs):
                result = await self.preview(inputs)
                for key, value in zip(
                    ("residual_vols", "liquid_delta_g", "gas_delta_g", "required_g"),
                    expected,
                    strict=True,
                ):
                    self.assertAlmostEqual(result[key], value, places=7)
        excess = await self.preview(
            {
                **atmospheric,
                "initial_temperature_c": 12,
                "initial_pressure_bar": 1.2343812895955983,
                "residual_source": "manual_measurement",
                "residual_vols": 2.4,
            }
        )
        self.assertEqual(excess["required_g"], 0)
        self.assertAlmostEqual(excess["excess_g"], 3.514665456, places=7)

    async def test_unknown_gas_and_independent_residual(self):
        incomplete = dict(CLOSED)
        del incomplete["headspace_initial_l"]
        result = await self.preview(incomplete)
        self.assertEqual(result["reason"], "unknown_headspace")
        self.assertAlmostEqual(result["liquid_delta_g"], 13.305114, places=6)
        self.assertNotIn("required_g", result)
        air = {**CLOSED, "initial_co2_fraction": 0.00042}
        self.assertEqual((await self.preview(air))["reason"], "unknown_residual")
        zero = await self.preview(
            {**air, "residual_source": "manual_measurement", "residual_vols": 0}
        )
        self.assertEqual(zero["residual_vols"], 0)
        self.assertAlmostEqual(zero["liquid_delta_g"], 127.5912)
        self.assertGreater(zero["required_g"], zero["liquid_delta_g"])
        self.assertEqual(
            (await self.preview({**CLOSED, "target_vols": 3.21}))["reason"],
            "outside_model",
        )
        reply = await self._command(
            "forced_co2_preview",
            namespace="carbonation",
            inputs={**CLOSED, "initial_co2_fraction": 1.1},
        )
        self.assertFalse(reply["success"])

    async def test_confirm_replace_actual_conflict_and_reload(self):
        self.hass.config_entries.async_entries = lambda _domain: []
        batch = completed_brew_batch()
        session = {
            "id": "forced",
            "method": "forced",
            "started_at": "2026-12-26T14:00:00+00:00",
        }
        batch["carbonations"] = [session]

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

        async def save(row, revision, **kwargs):
            return await self._command(
                "save",
                namespace="carbonation",
                batch_id=batch["id"],
                session_id=session["id"],
                session=row,
                expected_revision=revision,
                **kwargs,
            )

        self.hass.config_entries.async_wait_initialized = AsyncMock()
        dr.async_setup(self.hass)
        await dr.async_load(self.hass, load_empty=True)
        await er.async_load(self.hass, load_empty=True)
        registry = er.async_get(self.hass)
        cylinder = registry.async_get_or_create(
            "sensor",
            "gas_management",
            "renamed_gas_remaining",
            suggested_object_id="renamed",
            translation_key="gas_remaining",
        )
        unrelated = registry.async_get_or_create(
            "sensor",
            "gas_management",
            "other_fill_level",
            suggested_object_id="gas_remaining_lookalike",
            translation_key="fill_level",
        )
        self.hass.states.async_set(
            cylinder.entity_id, "0.0105", {"unit_of_measurement": "kg"}
        )
        self.hass.states.async_set(
            unrelated.entity_id, "1234", {"unit_of_measurement": "g"}
        )
        initial = await read()
        self.assertEqual(
            initial["gas_inventory"],
            [{"entity_id": cylinder.entity_id, "mass_g": 10.5}],
        )
        with patch.object(
            type(self.client.user.permissions), "check_entity", return_value=False
        ) as permission:
            self.assertEqual((await read())["gas_inventory"], [])
            permission.assert_called_once_with(cylinder.entity_id, POLICY_READ)
        revision = initial["revision"]
        preview = await self.preview(CLOSED)
        reply = await save(session, revision, forced_co2_inputs=CLOSED)
        self.assertTrue(reply["success"], reply)
        snapshot = await read()
        stored = snapshot["batch"]["carbonations"][0]
        self.assertEqual(
            stored["forced_co2"], {"inputs": CLOSED, "calculation": preview}
        )
        replacement = {**CLOSED, "initial_temperature_c": 20}
        stale = await save(stored, revision, forced_co2_inputs=replacement)
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        reply = await save({**stored, "forced_actual_mass_g": 0}, snapshot["revision"])
        self.assertTrue(reply["success"], reply)
        snapshot = await read()
        stored = snapshot["batch"]["carbonations"][0]
        self.assertEqual(stored["forced_actual_mass_g"], 0)
        self.assertEqual(stored["forced_co2"]["calculation"], preview)
        self.assertNotIn("facts", stored)
        reply = await save(stored, snapshot["revision"], forced_co2_inputs=replacement)
        self.assertTrue(reply["success"], reply)
        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        self.assertTrue(await brewery.async_setup_entry(self.hass, self.entry))
        stored = (await read())["batch"]["carbonations"][0]
        self.assertEqual(stored["forced_actual_mass_g"], 0)
        self.assertEqual(stored["forced_co2"]["inputs"], replacement)
        self.assertAlmostEqual(
            stored["forced_co2"]["calculation"]["required_g"], 36.919718, places=6
        )
        self.assertEqual(self.hass.states.get(cylinder.entity_id).state, "0.0105")
        self.assertEqual(self.hass.states.get(unrelated.entity_id).state, "1234")
