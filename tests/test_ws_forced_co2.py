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
        mixed = {
            **CLOSED,
            "initial_co2_fraction": 0.4,
            "residual_source": "manual_measurement",
            "residual_vols": 0,
        }
        result = await self.preview(mixed)
        self.assertEqual(result["residual_vols"], 0)
        self.assertAlmostEqual(result["liquid_delta_g"], 127.5912)
        # 40% of 2.01325 bar absolute at 285.15 K, versus pure CO₂
        # at the target equilibrium pressure and 277.15 K, both in 5 L.
        self.assertAlmostEqual(result["gas_delta_g"], 8.9933796506)
        self.assertAlmostEqual(result["required_g"], 136.5845796506)
        self.assertEqual(result["excess_g"], 0)
        for missing in (
            "headspace_initial_l",
            "initial_co2_fraction",
            "initial_pressure_bar",
        ):
            with self.subTest(missing=missing):
                incomplete = dict(mixed)
                del incomplete[missing]
                result = await self.preview(incomplete)
                self.assertEqual(result["reason"], "unknown_headspace")
                self.assertAlmostEqual(result["liquid_delta_g"], 127.5912)
                for key in ("gas_delta_g", "required_g", "excess_g"):
                    self.assertNotIn(key, result)
        self.assertEqual(
            (await self.preview({**CLOSED, "initial_co2_fraction": 0.4}))["reason"],
            "unknown_residual",
        )

    async def test_model_boundaries(self):
        for changes in (
            {"target_vols": 3.21},
            {"initial_temperature_c": -0.01},
            {"initial_temperature_c": 25.01},
            {"target_temperature_c": -0.01},
            {"target_temperature_c": 25.01},
            {"initial_pressure_bar": -0.01},
            {"initial_pressure_bar": 3.51},
            {"target_temperature_c": 0, "target_vols": 1.5},
            {"initial_temperature_c": 0, "initial_pressure_bar": 0.99},
        ):
            with self.subTest(changes=changes):
                self.assertEqual(
                    await self.preview({**CLOSED, **changes}),
                    {
                        "model": "forced-co2-v1",
                        "limited_estimate": False,
                        "reason": "outside_model",
                    },
                )
        limited = await self.preview(
            {
                **CLOSED,
                "initial_temperature_c": 25,
                "initial_pressure_bar": 0,
                "target_temperature_c": 0,
            }
        )
        self.assertTrue(limited["limited_estimate"])
        self.assertAlmostEqual(limited["residual_vols"], 0.7250981845)
        self.assertIn("required_g", limited)
        boundary = await self.preview(
            {
                **CLOSED,
                "initial_temperature_c": 0,
                "initial_pressure_bar": 3.5,
                "target_temperature_c": 25,
                "residual_source": "manual_measurement",
                "residual_vols": 2,
            }
        )
        self.assertIn("required_g", boundary)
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
            "ended_at": "2026-12-26T16:00:00+00:00",
            "facts": [
                {
                    "id": "addition",
                    "kind": "co2_added",
                    "at": "2026-12-26T14:15:00+00:00",
                    "pressure_after_bar": 1,
                },
                {
                    "id": "reading",
                    "kind": "pressure_reading",
                    "at": "2026-12-26T15:00:00+00:00",
                    "pressure_bar": 0.9,
                },
            ],
        }
        legacy = {"id": "legacy", "method": "forced", "target_vols": 2.1}
        batch["carbonations"] = [session, legacy]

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
        for platform, key, unique_id in (
            ("gas_management", "fill_level", "fill"),
            ("template", "gas_remaining", "foreign"),
        ):
            lookalike = registry.async_get_or_create(
                "sensor",
                platform,
                unique_id,
                suggested_object_id=f"{unique_id}_gas_remaining",
                translation_key=key,
            )
            self.hass.states.async_set(
                lookalike.entity_id, "1234", {"unit_of_measurement": "g"}
            )
        for state, unit, expected in (
            ("0.0105", "kg", 10.5),
            ("10.5", "g", 10.5),
            ("0", "g", 0),
            ("unknown", "g", None),
            ("unavailable", "kg", None),
            ("garbage", "g", None),
            ("nan", "kg", None),
            ("inf", "g", None),
            ("-1", "g", None),
            ("10.5", "mg", None),
        ):
            with self.subTest(state=state, unit=unit):
                self.hass.states.async_set(
                    cylinder.entity_id, state, {"unit_of_measurement": unit}
                )
                inventory = (
                    []
                    if expected is None
                    else [{"entity_id": cylinder.entity_id, "mass_g": expected}]
                )
                self.assertEqual((await read())["gas_inventory"], inventory)

        self.hass.states.async_set(
            cylinder.entity_id, "0.0105", {"unit_of_measurement": "kg"}
        )
        with patch.object(
            type(self.hass.states), "async_all", wraps=self.hass.states.async_all
        ) as states:
            initial = await read()
            states.assert_called_once_with("sensor")  # Gas inventory only.
        original_rows = initial["batch"]["carbonations"]
        self.assertEqual(original_rows, [session, legacy])
        preview = await self.preview(CLOSED)
        with patch.object(
            type(self.client.user.permissions), "check_entity", return_value=False
        ) as permission:
            self.assertEqual((await read())["gas_inventory"], [])
            reply = await save(session, initial["revision"], forced_co2_inputs=CLOSED)
            self.assertTrue(reply["success"], reply)
            self.assertEqual(reply["result"]["gas_inventory"], [])
            self.assertEqual(
                permission.call_args_list,
                [
                    ((cylinder.entity_id, POLICY_READ), {}),
                    ((cylinder.entity_id, POLICY_READ), {}),
                ],
            )
        accepted = {"inputs": CLOSED, "calculation": preview}
        expected = {**session, "forced_co2": accepted}
        snapshot = await read()
        self.assertEqual(snapshot["batch"]["carbonations"], [expected, legacy])

        replacement = {**CLOSED, "initial_temperature_c": 20}
        stale = await save(expected, initial["revision"], forced_co2_inputs=replacement)
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        self.assertEqual(await read(), snapshot)

        forged = {"inputs": replacement, "calculation": {**preview, "required_g": 999}}
        for candidate, actual in (
            ({**expected, "forced_co2": forged}, 42),
            (
                session,
                0,
            ),  # Omit the accepted snapshot while correcting the actual mass.
        ):
            reply = await save(
                {**candidate, "forced_actual_mass_g": actual}, snapshot["revision"]
            )
            self.assertTrue(reply["success"], reply)
            snapshot = await read()
            expected["forced_actual_mass_g"] = actual
            self.assertEqual(snapshot["batch"]["carbonations"], [expected, legacy])

        reply = await save(
            expected, snapshot["revision"], forced_co2_inputs=replacement
        )
        self.assertTrue(reply["success"], reply)
        expected["forced_co2"] = {
            "inputs": replacement,
            "calculation": await self.preview(replacement),
        }
        snapshot = await read()
        partial = {
            **CLOSED,
            "target_vols": 1.8,
            "headspace_initial_l": 1e-7,
        }
        del partial["headspace_target_l"]
        calculation = await self.preview(partial)
        self.assertEqual(calculation["reason"], "unknown_headspace")
        self.assertLess(calculation["liquid_delta_g"], 0)
        self.assertNotIn("required_g", calculation)
        candidate = {**expected, "forced_actual_mass_g": 1e-7}
        stale = await save(
            candidate, snapshot["revision"] - 1, forced_co2_inputs=partial
        )
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        self.assertEqual(await read(), snapshot)
        reply = await save(candidate, snapshot["revision"], forced_co2_inputs=partial)
        self.assertTrue(reply["success"], reply)
        expected = {
            **candidate,
            "forced_co2": {"inputs": partial, "calculation": calculation},
        }
        self.assertEqual((await read())["batch"]["carbonations"], [expected, legacy])
        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        self.assertTrue(await brewery.async_setup_entry(self.hass, self.entry))
        self.assertEqual((await read())["batch"]["carbonations"], [expected, legacy])
        self.assertEqual(self.hass.states.get(cylinder.entity_id).state, "0.0105")

    async def test_water_gas_fields_are_rejected_for_beer_and_mead(self):
        self.hass.config_entries.async_entries = lambda _domain: []
        session = {
            "id": "forced",
            "method": "forced",
            "started_at": "2026-12-26T14:00:00+00:00",
        }
        for beverage in ("all grain", "mead"):
            with self.subTest(beverage=beverage):
                await self._exercise_water_gas_boundary(beverage, session)

    async def _exercise_water_gas_boundary(self, beverage, session):
        batch = completed_brew_batch()
        batch["id"] = "gas-boundary-" + beverage.replace(" ", "-")
        batch["brew"]["recipe"]["beerjson"]["type"] = beverage
        batch["carbonations"] = [session]

        def insert(store):
            with store.transaction():
                store.insert("batch", batch["id"], batch, summary=batch_summary(batch))

        await self.hass.data[STORAGE].async_run(insert)

        async def command(name, **kwargs):
            return await self._command(
                name, namespace="carbonation", batch_id=batch["id"], **kwargs
            )

        async def save(row, revision, **kwargs):
            return await command(
                "save",
                session_id=session["id"],
                session=row,
                expected_revision=revision,
                **kwargs,
            )

        read = await command("get")
        self.assertTrue(read["success"], read)
        before = read["result"]
        expected = await command("forced_co2_preview", inputs=CLOSED)
        self.assertTrue(expected["success"], expected)
        self.assertAlmostEqual(expected["result"]["required_g"], 11.087145339)
        accepted = await save(session, before["revision"], forced_co2_inputs=CLOSED)
        self.assertTrue(accepted["success"], accepted)
        historical = (await command("get"))["result"]
        (stored,) = historical["batch"]["carbonations"]
        self.assertEqual(
            stored["forced_co2"],
            {
                "inputs": CLOSED,
                "calculation": expected["result"],
            },
        )
        water_inputs = {**CLOSED, "target_co2_fraction": 0}
        rejected = await command("forced_co2_preview", inputs=water_inputs)
        self.assertEqual(rejected["error"]["code"], "invalid_carbonation")
        rejected = await save(
            stored, historical["revision"], forced_co2_inputs=water_inputs
        )
        self.assertEqual(rejected["error"]["code"], "invalid_carbonation")
        for fields in (
            {"initial_co2_fraction": 0},
            {"target_co2_fraction": 0},
            {
                "ended_at": "2026-12-26T16:00:00+00:00",
                "final_measurements": {"co2_fraction": 0},
            },
        ):
            rejected = await save({**stored, **fields}, historical["revision"])
            self.assertEqual(rejected["error"]["code"], "invalid_carbonation")
        self.assertEqual((await command("get"))["result"], historical)
