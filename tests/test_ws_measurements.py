import json
from datetime import datetime
from typing import Any
from unittest.mock import patch

from ws_support import _START_MASH, WebSocketTestCase

from custom_components.brewery import async_setup_entry, async_unload_entry
from custom_components.brewery.adapters.fermentation import _proposals
from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.catalog_projection import (
    batch_summary,
)
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    StoredDocument,
)
from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l
from scripts.catalog_validation.schemas import DATA


class MeasurementWebSocketTest(WebSocketTestCase):
    async def _start_portioned_mix(
        self, *, report_fixture=False, route="mix", water_plan=None
    ):
        started = await self._start_brew_for_ws(
            instruments=("hydrometer_sg_20c", "ph818")
        )
        batch_id = started["batch"]["id"]
        path = DATA / "processes" / "brewing" / f"{route}.json"

        def pin(store: DocumentStore) -> StoredDocument:
            with store.transaction():
                stored = store.read("batch", batch_id)
                assert stored is not None
                payload = stored.payload
                brew = payload["brew"]
                if water_plan is not None:
                    payload["water_plan"] = water_plan
                brew["recipe"]["beerjson"]["type"] = "extract"
                if report_fixture:
                    brew["recipe"]["beerjson"]["batch_size"] = {
                        "value": 20,
                        "unit": "l",
                    }
                if route == "boil":
                    brew["recipe"]["beerjson"]["ingredients"][
                        "fermentable_additions"
                    ].append(
                        {
                            "name": "Unconfirmed extract",
                            "type": "extract",
                            "color": {"value": 10, "unit": "EBC"},
                            "amount": {"value": 1, "unit": "kg"},
                            "yield": {"fine_grind": {"value": 75, "unit": "%"}},
                        }
                    )
                brew["process"] = json.loads(path.read_text(encoding="utf-8"))
                brew["process"]["initial_stage"] = "mixing"
                return store.update(
                    "batch",
                    batch_id,
                    payload,
                    summary=batch_summary(payload),
                    expected_revision=stored.revision,
                )

        stored = await self.hass.data[STORAGE].async_run(pin)
        return batch_id, stored.revision

    async def test_report_water_confirmation_closes_short_plan_at_pitch(self) -> None:
        await self._report_water_confirmation(12, 7, 0)

    async def test_report_counts_only_used_reserve(self) -> None:
        await self._report_water_confirmation(12, 7, 1, split=True)

    async def test_report_water_confirmation_can_establish_zero(self) -> None:
        await self._report_water_confirmation(0, 0, 0)

    async def _report_water_confirmation(self, main, dilution, reserve, *, split=False):
        def water(value):
            return {
                "volume": {"value": value, "unit": "l"},
                "temperature": {"value": 20, "unit": "C"},
            }

        batch_id, revision = await self._start_portioned_mix(
            report_fixture=True,
            water_plan={
                "mash_water_volume": water(12),
                "sparge_water_volume": water(8),
                "sparge_water_reserve_volume": water(2),
            },
        )
        execute, report = self._report_actions(batch_id, revision)
        state = await execute("register_portion", portion_name="A")
        portion = state["journal"][-1]["entries"][-1]["entry"]["id"]
        for _ in range(main // 2):
            await execute("add_main_water")
        for _ in range(dilution // 2):
            await execute("add_dilution_water")
        if dilution % 2:
            await execute(
                "add_top_up_water", portion_id=portion, volume=1, temperature=20
            )
        await execute("prepare_fermenter")
        await execute("finish_to_fermenter_preparation")
        self.assertIsNone((await report())["volumes"]["total_water_l"])
        await execute("confirm_og_basis", portion_id=portion, comparable=True)
        await execute(
            "add_gravity_ingredient", portion_id=portion, name="Extract", amount=500
        )
        await execute("observe_wort", portion_id=portion, value=19, temperature=20)
        await execute(
            "record_fermenter_preparation",
            portion_id=portion,
            name="A",
            yeast_index="0",
        )
        if split:
            state = await execute("register_portion", portion_name="A")
            second = state["journal"][-1]["entries"][-1]["entry"]["id"]
            await execute(
                "add_top_up_water",
                portion_id=second,
                volume=reserve,
                temperature=20,
                from_reserve=True,
            )
            self.assertIsNone((await report())["volumes"]["total_water_l"])
            await execute("confirm_og_basis", portion_id=second, comparable=True)
            await execute("observe_wort", portion_id=second, value=5, temperature=20)
            await execute(
                "record_fermenter_preparation",
                portion_id=second,
                name="A",
                yeast_index="0",
            )
        await execute("finish_brew")
        finished = await report()
        self.assertEqual(finished["stage"], "completed")
        self.assertEqual(
            finished["volumes"]["total_water_l"], main + dilution + reserve
        )
        self.assertEqual(finished["volumes"]["final_output_l"], 24 if split else 19)

    def _report_actions(self, batch_id, revision):
        async def execute(action, **values):
            nonlocal revision
            reply = await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], reply)
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        async def report():
            reply = await self._command("report", namespace="brews", batch_id=batch_id)
            self.assertTrue(reply["success"], reply)
            return reply["result"]

        return execute, report

    async def test_report_heat_separates_same_named_portions(self) -> None:
        batch_id, revision = await self._start_portioned_mix(route="heat")
        execute, report = self._report_actions(batch_id, revision)
        state = await execute("register_portion", portion_name="A")
        first = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("start_heating")
        await execute("finish_heating")
        await execute("observe_wort", portion_id=first, temperature=60)
        await execute("observe_wort", portion_id=first, temperature=50)
        self.assertIsNotNone((await report())["cooling_c_per_minute"])
        state = await execute("register_portion", portion_name="A")
        second = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("observe_wort", portion_id=second, temperature=20)
        for portion in (first, second, first):
            await execute(
                "measure_sample",
                portion_id=portion,
                hydrometer=1.060,
                hydrometer_temperature=20,
                ph=5.4,
            )
        result = await report()
        self.assertIsNone(result["cooling_c_per_minute"])
        self.assertEqual(set(result["mixed_series"]), {"cooling", "density", "ph"})
        self.assertEqual(result["volumes"]["thermal_stage"], "heating")
        self.assertEqual(len(result["cooling"]), 3)

    async def test_report_boil_measured_mass_survives_unknown_potential(self) -> None:
        batch_id, revision = await self._start_portioned_mix(route="boil")
        execute, report = self._report_actions(batch_id, revision)
        state = await execute("register_portion", portion_name="A")
        portion = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("start_boil_heating")
        state = await execute(
            "observe_wort", portion_id=portion, value=20, temperature=20
        )
        pre_volume = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute(
            "measure_sample",
            portion_id=portion,
            hydrometer=1.050,
            hydrometer_temperature=20,
        )
        await execute("start_boil")
        await execute(
            "measure_end_volume", portion_id=portion, value=18, temperature=20
        )
        await execute(
            "measure_end_sample",
            portion_id=portion,
            hydrometer=1.060,
            hydrometer_temperature=20,
        )
        await execute("finish_boil")
        result = await report()
        self.assertEqual(result["volumes"]["thermal_stage"], "boil")
        self.assertIn(
            {
                "conclusion": "efficiency",
                "point": "boil_start",
                "reason": "missing_fact",
                "subject": "fermentable_additions",
            },
            result["conclusion_issues"],
        )
        self.assertIsNone(result["extract"]["boil_start"]["potential_kg"])
        self.assertIsNone(result["extract"]["boil_end"]["potential_kg"])
        self.assertIsNotNone(result["extract"]["boil_start"]["mass_kg"])
        self.assertIsNotNone(result["extract"]["boil_end"]["mass_kg"])
        self.assertIsNone(result["extract"]["fermenters_estimate"]["density"])

        deleted = await self._command(
            "delete_entry",
            namespace="brews",
            batch_id=batch_id,
            expected_revision=result["revision"],
            entry_id=pre_volume,
        )
        self.assertTrue(deleted["success"], deleted)
        missing = await report()
        self.assertIsNone(missing["extract"]["boil_start"]["mass_kg"])
        self.assertIsNotNone(missing["extract"]["boil_end"]["mass_kg"])
        self.assertIn(
            {
                "conclusion": "boil_extract_balance",
                "point": "boil_end",
                "reason": "missing_fact",
                "subject": "boil_start_readings",
            },
            missing["conclusion_issues"],
        )

    async def test_report_does_not_fall_back_after_unusable_latest_volume(self) -> None:
        batch_id, revision = await self._start_portioned_mix(report_fixture=True)
        execute, report = self._report_actions(batch_id, revision)
        state = await execute("register_portion", portion_name="A")
        portion = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("prepare_fermenter")
        await execute("finish_to_fermenter_preparation")
        await execute("observe_wort", portion_id=portion, value=19, temperature=20)
        state = await execute(
            "observe_wort", portion_id=portion, value=20, temperature=20
        )
        newest = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute(
            "record_fermenter_preparation",
            portion_id=portion,
            name="A",
            yeast_index="0",
        )
        await execute("finish_brew")

        await self._restore_unusable_report_volume(batch_id, newest)
        result = await report()
        self.assertIsNone(result["volumes"]["final_output_l"])
        self.assertEqual(result["volumes"]["final_output_issue"], "unusable")

    async def _restore_unusable_report_volume(self, batch_id, entry_id):
        # The fact fits the schema, but converting from 0 °C to 20 °C overflows.
        def restore(store: DocumentStore):
            with store.transaction():
                stored = store.read("batch", batch_id)
                assert stored is not None
                payload = stored.payload
                entry = next(
                    row for row in payload["brew"]["journal"] if row["id"] == entry_id
                )
                reading = {"value": 1.7976931348623157e308, "unit": "l"}
                temperature = {"value": 0, "unit": "C"}
                if entry["type"] == "transfer":
                    entry.update(measured_volume=reading, temperature=temperature)
                else:
                    entry["value"] = {"volume": reading, "temperature": temperature}
                payload = DocumentLoader().batch_payload(payload)
                return store.update(
                    "batch",
                    batch_id,
                    payload,
                    summary=batch_summary(payload),
                    expected_revision=stored.revision,
                )

        await self.hass.data[STORAGE].async_run(restore)

    async def test_report_completed_heat_explains_missing_cooling_volume(self):
        batch_id, revision = await self._start_portioned_mix(route="heat")
        execute, report = self._report_actions(batch_id, revision)
        state = await execute("register_portion", portion_name="A")
        portion = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("observe_wort", portion_id=portion, value=20, temperature=20)
        await execute("start_heating")
        await execute("finish_heating")
        await execute("prepare_fermenter")
        await execute("finish_to_fermenter_preparation")
        await execute("observe_wort", portion_id=portion, value=19, temperature=20)
        await execute(
            "record_fermenter_preparation",
            portion_id=portion,
            name="A",
            yeast_index="0",
        )
        await execute("finish_brew")
        result = await report()
        self.assertEqual(result["volumes"]["final_output_l"], 19)
        self.assertFalse(result["volumes"]["has_transfer"])
        self.assertIn(
            {
                "conclusion": "evaporation_balance",
                "point": "wort",
                "reason": "missing_fact",
                "subject": "heat_end_volume",
            },
            result["conclusion_issues"],
        )

    async def test_report_restored_heat_boundary_preserves_final_measurements(self):
        batch_id, revision = await self._start_portioned_mix(route="heat")
        execute, report = self._report_actions(batch_id, revision)
        state = await execute("register_portion", portion_name="A")
        portion = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("observe_wort", portion_id=portion, value=20, temperature=20)
        await execute("start_heating")
        await execute("finish_heating")
        self.assertNotIn(
            "evaporation_balance",
            {row["conclusion"] for row in (await report())["conclusion_issues"]},
        )
        await execute("observe_wort", portion_id=portion, value=19, temperature=30)
        state = await execute(
            "observe_wort", portion_id=portion, value=19, temperature=25
        )
        latest = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("prepare_fermenter")
        await execute("finish_to_fermenter_preparation")
        await execute("observe_wort", portion_id=portion, value=19, temperature=20)
        await execute("confirm_og_basis", portion_id=portion, comparable=True)
        await execute(
            "measure_sample",
            portion_id=portion,
            hydrometer=1.060,
            hydrometer_temperature=20,
        )
        await execute(
            "record_fermenter_preparation",
            portion_id=portion,
            name="A",
            yeast_index="0",
        )
        await execute("finish_brew")
        await self._restore_unusable_report_volume(batch_id, latest)
        restored = await report()
        self.assertEqual(restored["volumes"]["final_output_l"], 19)
        self.assertIsNone(restored["volumes"]["evaporation_balance_l"])
        self.assertEqual(
            restored["extract"]["fermenters_estimate"]["density"]["sg"], 1.060
        )
        self.assertIn(
            {
                "conclusion": "evaporation_balance",
                "point": "wort",
                "reason": "unusable_pair",
                "subject": "heat_end_volume",
            },
            restored["conclusion_issues"],
        )

    async def test_report_restored_physical_transfer_keeps_final_output(self):
        batch_id, revision = await self._start_portioned_mix(report_fixture=True)
        execute, report = self._report_actions(batch_id, revision)
        state = await execute("register_portion", portion_name="A")
        portion = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("prepare_fermenter")
        await execute("finish_to_transfer")
        state = await execute(
            "record_transfer", portion_id=portion, name="A", yeast_index="none"
        )
        transfer = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("observe_wort", portion_id=portion, value=19, temperature=20)
        await execute("confirm_og_basis", portion_id=portion, comparable=True)
        await execute(
            "measure_sample",
            portion_id=portion,
            hydrometer=1.060,
            hydrometer_temperature=20,
        )
        await execute("record_transfer_yeast", entry_id=transfer, yeast_index="0")
        await execute("finish_brew")
        for reason in ("missing_fact", "unusable_pair"):
            if reason == "unusable_pair":
                await self._restore_unusable_report_volume(batch_id, transfer)
            result = await report()
            self.assertEqual(result["volumes"]["final_output_l"], 19)
            self.assertTrue(result["volumes"]["has_transfer"])
            self.assertIsNone(result["volumes"]["transferred_l"])
            self.assertEqual(
                result["extract"]["fermenters_estimate"]["density"]["sg"], 1.060
            )
            self.assertIn(
                {
                    "conclusion": "physical_transfer",
                    "point": "fermenters",
                    "reason": reason,
                    "subject": "transfer_volume",
                },
                result["conclusion_issues"],
            )

    async def test_report_final_volume_without_transfer(self) -> None:
        await self._report_final_volume("prepare_in_fermenter")

    async def test_report_final_volume_supersedes_transferred_volume(self) -> None:
        await self._report_final_volume("transfer")

    async def _report_final_volume(self, stage: str) -> None:
        batch_id, revision = await self._start_portioned_mix(report_fixture=True)

        async def execute(action, **values):
            nonlocal revision
            reply = await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], reply)
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        async def volumes():
            report = await self._command("report", namespace="brews", batch_id=batch_id)
            self.assertTrue(report["success"], report)
            return report["result"]["volumes"]

        state = await execute("register_portion", portion_name="A")
        portion_id = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("prepare_fermenter")
        anchor_ids = []
        if stage == "transfer":
            await execute("finish_to_transfer")
            recorded = await execute(
                "record_transfer",
                portion_id=portion_id,
                name="A",
                yeast_index="none",
                volume=12,
                temperature=20,
            )
            self.assertEqual((await volumes())["final_output_l"], 12)
            await execute(
                "add_top_up_water", portion_id=portion_id, volume=7, temperature=20
            )
        else:
            await execute("finish_to_fermenter_preparation")
            recorded = await execute(
                "record_fermenter_preparation",
                portion_id=portion_id,
                name="A",
                yeast_index="none",
            )
        anchor_ids.append(recorded["journal"][-1]["entries"][-1]["entry"]["id"])
        before_measurement = await volumes()
        self.assertIsNone(before_measurement["final_output_l"])
        self.assertEqual(
            before_measurement["final_output_issue"],
            "stale" if stage == "transfer" else "missing",
        )
        await execute("observe_wort", portion_id=portion_id, value=19, temperature=20)
        report = await volumes()
        self.assertEqual(report["final_output_l"], 19)
        self.assertEqual(report["planned_output_l"], 20)
        self.assertEqual(report["output_delta_l"], -1)
        self.assertEqual(report["transferred_l"], 12 if stage == "transfer" else None)

        state = await execute("register_portion", portion_name="A")
        other = state["journal"][-1]["entries"][-1]["entry"]["id"]
        recorded = await execute(
            "record_transfer"
            if stage == "transfer"
            else "record_fermenter_preparation",
            portion_id=other,
            name="A",
            yeast_index="none",
        )
        anchor_ids.append(recorded["journal"][-1]["entries"][-1]["entry"]["id"])
        self.assertIsNone((await volumes())["final_output_l"])
        await execute("observe_wort", portion_id=other, value=5, temperature=20)
        self.assertEqual((await volumes())["final_output_l"], 24)
        if stage == "transfer":
            await execute("measure_residual", value=7, temperature=20)
        for anchor in anchor_ids:
            await execute("record_transfer_yeast", entry_id=anchor, yeast_index="0")
        await execute("finish_brew")
        finished = await volumes()
        self.assertEqual(finished["final_output_l"], 24)
        self.assertEqual(finished["has_transfer"], stage == "transfer")
        if stage == "transfer":
            self.assertEqual(finished["residual_l"], 7)

    async def test_equal_portion_names_have_distinct_native_choices_and_cas_corrections(
        self,
    ) -> None:
        batch_id, revision = await self._start_portioned_mix()

        async def execute(name, values):
            nonlocal revision
            reply = await self._execute_brew(
                batch_id,
                name,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], reply)
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        async def correct(entry_id, values, *, at_revision):
            return await self._command(
                "correct_entry",
                namespace="brews",
                batch_id=batch_id,
                entry_id=entry_id,
                expected_revision=at_revision,
                values=values,
            )

        first = await execute("register_portion", {"portion_name": "A"})
        a = first["journal"][-1]["entries"][-1]["entry"]["id"]
        second = await execute("register_portion", {"portion_name": "A"})
        b = second["journal"][-1]["entries"][-1]["entry"]["id"]
        form = next(
            item["form"]
            for item in second["commands"]
            if item["name"] == "measure_sample"
        )
        options = form["schema"][0]["selector"]["select"]["options"]
        self.assertEqual(
            [(option["value"], option["label"]) for option in options],
            [(a, "A · #1"), (b, "A · #2")],
        )

        reading = {
            "hydrometer": 1.06,
            "hydrometer_temperature": 20,
        }
        foreign = await self._execute_brew(
            batch_id,
            "measure_sample",
            expected_revision=revision,
            confirm_skips=True,
            values={**reading, "portion_id": "00000000-0000-4000-8000-000000000001"},
        )
        self.assertFalse(foreign["success"])
        state = await execute("measure_sample", {**reading, "portion_id": a})
        sample = state["journal"][-1]["entries"][-1]["entry"]
        renamed = await correct(a, {"portion_name": "Renamed"}, at_revision=revision)
        self.assertTrue(renamed["success"], renamed)
        stale = await correct(sample["id"], {"portion_id": b}, at_revision=revision)
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        revision = renamed["result"]["state"]["revision"]
        changed = await correct(sample["id"], {"portion_id": b}, at_revision=revision)
        self.assertTrue(changed["success"], changed)
        rows = changed["result"]["state"]["journal"][-1]["entries"]
        self.assertEqual(rows[-1]["entry"]["portion_id"], b)
        self.assertEqual(rows[-1]["portion_label"], "A · #2")

    async def _start_mead_mix(self, *, target=1.05):
        started = await self._start_brew_for_ws(
            instruments=("hydrometer_sg_20c", "refractometer_brix_atc_32")
        )
        batch_id = started["batch"]["id"]
        path = DATA / "processes" / "brewing" / "mix.json"

        def pin(store: DocumentStore) -> StoredDocument:
            with store.transaction():
                stored = store.read("batch", batch_id)
                assert stored is not None
                payload = stored.payload
                brew = payload["brew"]
                brew["recipe"]["beerjson"]["type"] = "mead"
                for profile in brew["instruments"]:
                    if profile["principle"] == "refractometer":
                        profile["wcf"] = 1.0
                brew["recipe"]["beerjson"]["original_gravity"] = {
                    "value": target,
                    "unit": "sg",
                }
                brew["process"] = json.loads(path.read_text(encoding="utf-8"))
                brew["process"]["initial_stage"] = "mixing"
                return store.update(
                    "batch",
                    batch_id,
                    payload,
                    summary=batch_summary(payload),
                    expected_revision=stored.revision,
                )

        stored = await self.hass.data[STORAGE].async_run(pin)
        return batch_id, stored.revision

    async def test_mead_correction_uses_fresh_scoped_hydrometer_pair(self) -> None:
        batch_id, revision = await self._start_mead_mix()

        async def execute(action, **values):
            nonlocal revision
            reply = await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], reply)
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        def offer(state, portion):
            action = next(
                row for row in state["commands"] if row["name"] == "add_top_up_water"
            )
            self.assertNotIn("volume", action["form"]["data"])
            return action["parameters"]["portion_offers"][portion]

        state = await execute("register_portion", portion_name="A")
        a = state["journal"][-1]["entries"][-1]["entry"]["id"]
        state = await execute("register_portion", portion_name="B")
        b = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("observe_wort", portion_id=b, value=20, temperature=20)
        await execute("confirm_og_basis", portion_id=a, comparable=True)
        optical = {"refractometer": 18}
        paired = {**optical, "hydrometer": 1.05012, "hydrometer_temperature": 20}
        state = await execute("measure_sample", portion_id=a, **optical)
        self.assertIn("refractometer", state["journal"][-1]["entries"][-1]["entry"])
        self.assertEqual(offer(state, a)["reason"], "missing_dilution_inputs")

        state = await execute("observe_wort", portion_id=a, value=20, temperature=20)
        self.assertIn("recommended_top_up_volume", offer(state, a))
        state = await execute("measure_sample", portion_id=a, **paired)
        proposal = offer(state, a)
        self.assertTrue(proposal["close_to_target"])
        self.assertAlmostEqual(
            proposal["top_up_below_step"]["volume"]["value"],
            0.0482902103513,
            delta=1e-9,
        )
        self.assertNotIn("recommended_top_up_volume", proposal)

        state = await execute(
            "add_top_up_water", portion_id=a, volume=0.1, temperature=20
        )
        self.assertEqual(offer(state, a)["reason"], "missing_dilution_inputs")
        state = await execute("observe_wort", portion_id=a, value=20.1, temperature=20)
        self.assertEqual(offer(state, a)["reason"], "missing_dilution_inputs")
        state = await execute("measure_sample", portion_id=a, **paired)
        self.assertIn("top_up_below_step", offer(state, a))
        await execute("prepare_fermenter")
        await execute("finish_to_fermenter_preparation")
        state = await execute(
            "record_fermenter_preparation", portion_id=a, name="A", yeast_index="0"
        )
        self.assertEqual(offer(state, a)["reason"], "yeast_pitched")

    async def test_gravity_raise_preview_is_scoped_fresh_and_read_only(self) -> None:
        batch_id, revision = await self._start_mead_mix(target=1.12)

        async def execute(action, **values):
            nonlocal revision
            reply = await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            self.assertTrue(reply["success"], reply)
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        async def preview(portion, percent, *, at_revision=None):
            reply = await self._command(
                "preview_gravity_raise",
                namespace="brews",
                batch_id=batch_id,
                expected_revision=revision if at_revision is None else at_revision,
                portion_id=portion,
                extract_percent=percent,
            )
            self.assertTrue(reply["success"], reply)
            return reply["result"]

        state = await execute("register_portion", portion_name="A")
        a = state["journal"][-1]["entries"][-1]["entry"]["id"]
        state = await execute("register_portion", portion_name="B")
        b = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("observe_wort", portion_id=a, value=20, temperature=20)
        await execute("confirm_og_basis", portion_id=a, comparable=True)
        optical_only = await execute("measure_sample", portion_id=a, refractometer=23)
        sample = optical_only["journal"][-1]["entries"][-1]["entry"]
        self.assertIn("refractometer", sample)
        optical_preview = await preview(a, 82)
        self.assertEqual(optical_preview["outcome"], "calculated")
        self.assertAlmostEqual(
            optical_only["journal"][-1]["entries"][-1]["density"]["sg"],
            1.0964866939240383,
            places=10,
        )
        paired = {"hydrometer_temperature": 20, "refractometer": 23}
        ready = await execute("measure_sample", portion_id=a, hydrometer=1.09, **paired)
        params = next(
            row["parameters"]
            for row in ready["commands"]
            if row["name"] == "add_top_up_water"
        )
        self.assertTrue(params["portion_offers"][a]["can_raise_gravity"])
        self.assertNotIn("can_raise_gravity", params["portion_offers"][b])
        self.assertEqual(await preview(b, 82), {"outcome": "unavailable"})
        reference = (
            (80, 2720.512, 21.897621),
            (82, 2619.637, 21.807395),
            (84, 2525.976, 21.723620),
        )
        for percent, dose, volume in reference:
            result = await preview(a, percent)
            self.assertEqual(result["outcome"], "calculated")
            self.assertAlmostEqual(result["dose_g"], dose, delta=0.001)
            self.assertAlmostEqual(result["final_volume_l"], volume, delta=0.000001)
        for percent in (-0.01, 100.01):
            self.assertEqual(await preview(a, percent), {"outcome": "invalid_extract"})
        # Target 1.120 SG expressed as a mass percentage by the approved polynomial.
        threshold = 28.061596416000043
        for percent in (0, threshold, threshold - 0.1):
            self.assertEqual(await preview(a, percent), {"outcome": "unreachable"})
        near = await preview(a, threshold + 0.1)
        self.assertEqual(near["outcome"], "calculated")
        self.assertAlmostEqual(near["dose_g"], 1412990.525, delta=0.001)
        self.assertEqual((await preview(a, 100))["outcome"], "calculated")
        current = await self._command("get", namespace="brews", batch_id=batch_id)
        self.assertEqual(current["result"]["revision"], ready["revision"])
        self.assertEqual(
            [stage["entries"] for stage in current["result"]["journal"]],
            [stage["entries"] for stage in ready["journal"]],
        )

        for gravity in (1.12, 1.121):
            old_revision = revision
            await execute("measure_sample", portion_id=a, hydrometer=gravity, **paired)
            self.assertEqual(await preview(a, 82), {"outcome": "unavailable"})
            self.assertEqual(
                await preview(a, 82, at_revision=old_revision),
                {"outcome": "revision_conflict"},
            )
        await execute("measure_sample", portion_id=a, hydrometer=1.119, **paired)
        self.assertTrue((await preview(a, 82))["close_to_target"])
        await execute("add_top_up_water", portion_id=a, volume=0.3, temperature=20)
        await execute("observe_wort", portion_id=a, value=20.3, temperature=20)
        self.assertEqual(await preview(a, 82), {"outcome": "unavailable"})
        await execute("measure_sample", portion_id=a, hydrometer=1.09, **paired)
        self.assertEqual((await preview(a, 82))["outcome"], "calculated")
        await execute("prepare_fermenter")
        await execute("finish_to_fermenter_preparation")
        await execute("observe_wort", portion_id=b, value=20, temperature=20)
        await execute("confirm_og_basis", portion_id=b, comparable=True)
        await execute("measure_sample", portion_id=b, hydrometer=1.09, **paired)
        await execute("confirm_og_basis", portion_id=a, comparable=True)
        unpitched = await execute(
            "record_fermenter_preparation", portion_id=a, name="A", yeast_index="none"
        )
        anchor = unpitched["journal"][-1]["entries"][-1]["entry"]
        added = await execute(
            "add_gravity_ingredient", portion_id=a, name="Honey", amount=500
        )
        fact = added["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(fact["type"], "gravity_ingredient_added")
        self.assertEqual(fact["amount"], {"value": 500, "unit": "g"})
        self.assertEqual(await preview(a, 82), {"outcome": "unavailable"})
        self.assertEqual((await preview(b, 82))["outcome"], "calculated")
        stale = await self._command(
            "correct_entry",
            namespace="brews",
            batch_id=batch_id,
            entry_id=fact["id"],
            expected_revision=revision - 1,
            values={"name": "Honey", "amount": 480, "portion_id": a},
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        corrected = await self._command(
            "correct_entry",
            namespace="brews",
            batch_id=batch_id,
            entry_id=fact["id"],
            expected_revision=revision,
            values={"name": "Honey", "amount": 480, "portion_id": a},
        )
        self.assertTrue(corrected["success"], corrected)
        revision = corrected["result"]["state"]["revision"]
        self.assertEqual(await preview(a, 82), {"outcome": "unavailable"})
        removed = await self._command(
            "delete_entry",
            namespace="brews",
            batch_id=batch_id,
            entry_id=fact["id"],
            expected_revision=revision,
        )
        self.assertTrue(removed["success"], removed)
        revision = removed["result"]["state"]["revision"]
        historical = await self._command(
            "add_historical",
            namespace="brews",
            batch_id=batch_id,
            stage=fact["stage"],
            occurred_at=fact["occurred_at"],
            expected_revision=revision,
            action="add_gravity_ingredient",
            values={"portion_id": a, "name": "Honey", "amount": 480},
        )
        self.assertTrue(historical["success"], historical)
        revision = historical["result"]["state"]["revision"]
        self.assertEqual(await preview(a, 82), {"outcome": "unavailable"})
        self.assertEqual((await preview(b, 82))["outcome"], "calculated")
        await execute("measure_sample", portion_id=a, hydrometer=1.099, **paired)
        self.assertEqual(await preview(a, 82), {"outcome": "unavailable"})
        await execute("observe_wort", portion_id=a, value=20.4, temperature=20)
        self.assertEqual((await preview(a, 82))["outcome"], "calculated")
        second = await execute(
            "add_gravity_ingredient", portion_id=a, name="Honey", amount=10
        )
        second_fact = second["journal"][-1]["entries"][-1]["entry"]
        await execute("observe_wort", portion_id=a, value=20.41, temperature=20)
        self.assertEqual(await preview(a, 82), {"outcome": "unavailable"})
        await execute("measure_sample", portion_id=a, hydrometer=1.101, **paired)
        self.assertEqual((await preview(a, 82))["outcome"], "calculated")
        self.assertEqual((await preview(b, 82))["outcome"], "calculated")
        for timestamp in (fact["occurred_at"], second_fact["occurred_at"]):
            refused = await self._command(
                "correct_entry",
                namespace="brews",
                batch_id=batch_id,
                entry_id=anchor["id"],
                expected_revision=revision,
                values={"yeast_index": "0", "yeast_occurred_at": timestamp},
            )
            self.assertFalse(refused["success"], refused)
            self.assertEqual((await preview(a, 82))["outcome"], "calculated")
        pitched = await execute(
            "record_transfer_yeast", entry_id=anchor["id"], yeast_index="0"
        )
        self.assertEqual(await preview(a, 82), {"outcome": "unavailable"})
        anchor = next(
            row["entry"]
            for stage in pitched["journal"]
            for row in stage["entries"]
            if row["entry"]["id"] == anchor["id"]
        )
        after_pitch = await self._command(
            "add_historical",
            namespace="brews",
            batch_id=batch_id,
            stage=anchor["stage"],
            occurred_at=anchor["yeast_occurred_at"],
            expected_revision=revision,
            action="add_gravity_ingredient",
            values={"portion_id": a, "name": "Honey", "amount": 1},
        )
        self.assertFalse(after_pitch["success"])
        await execute("add_gravity_ingredient", portion_id=b, name="Honey", amount=10)
        self.assertEqual(await preview(b, 82), {"outcome": "unavailable"})

        await execute("observe_wort", portion_id=b, value=20, temperature=20)
        await execute("measure_sample", portion_id=b, hydrometer=1.09, **paired)
        await execute(
            "record_fermenter_preparation", portion_id=b, name="B", yeast_index="0"
        )
        await execute("finish_brew")
        self.assertTrue(await async_unload_entry(self.hass, self.entry))
        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertTrue(report["success"], report)
        result = report["result"]
        final = result["extract"]["fermenters_estimate"]
        self.assertAlmostEqual(result["volumes"]["final_output_l"], 40.41)
        self.assertIsNone(final["density"])
        # Independent ASBC polynomial evaluation for 20.41 L at 1.101
        # and 20 L at 1.090, using water density 0.99823 kg/L at 20 °C.
        self.assertAlmostEqual(final["mass_kg"], 10.074267317180627, delta=1e-9)
        self.assertIsNone(final["potential_kg"])
        self.assertIsNone(final["efficiency_pct"])
        self.assertIn(
            {
                "conclusion": "extract_potential",
                "point": "fermenters",
                "reason": "missing_characteristics",
                "subject": "extract_potential",
            },
            result["conclusion_issues"],
        )
        self.assertIn(
            {
                "conclusion": "efficiency",
                "point": "fermenters",
                "reason": "missing_characteristics",
                "subject": "extract_potential",
            },
            result["conclusion_issues"],
        )
        exported = await self._batch_command("export", batch_id=batch_id)
        self.assertTrue(exported["success"], exported)
        [recipe] = json.loads(exported["result"]["document"])["beerjson"]["recipes"]
        self.assertEqual(
            recipe["ingredients"]["fermentable_additions"],
            self.original["ingredients"]["fermentable_additions"],
        )

    async def test_historical_transfer_has_no_live_pitch_order(self) -> None:
        await self._check_historical_pitch_order("transfer", "record_transfer")

    async def test_historical_preparation_has_no_live_pitch_order(self) -> None:
        await self._check_historical_pitch_order(
            "prepare_in_fermenter", "record_fermenter_preparation"
        )

    async def _check_historical_pitch_order(self, stage, anchor_action):
        batch_id, revision = await self._start_portioned_mix()

        async def command(name, **values):
            nonlocal revision
            reply = await self._command(
                name,
                namespace="brews",
                batch_id=batch_id,
                expected_revision=revision,
                **values,
            )
            self.assertTrue(reply["success"], reply)
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        async def execute(action, **values):
            return await command(
                "execute", action=action, values=values, confirm_skips=True
            )

        async def prefill(anchor_id):
            def read(store):
                stored = store.read("batch", batch_id)
                assert stored is not None
                brew = stored.payload["brew"]
                anchor = next(
                    entry for entry in brew["journal"] if entry["id"] == anchor_id
                )
                return _proposals(brew, anchor)

            return await self.hass.data[STORAGE].async_run(read)

        async def report_sg():
            reply = await self._command("report", namespace="brews", batch_id=batch_id)
            self.assertTrue(reply["success"], reply)
            final = reply["result"]["extract"]["fermenters_estimate"]
            self.assertIsNone(final["mass_kg"])
            return final["density"]["sg"] if final["density"] is not None else None

        state = await execute("register_portion", portion_name="A")
        portion_id = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute(
            "measure_sample",
            portion_id=portion_id,
            hydrometer=1.060,
            hydrometer_temperature=20,
        )
        await execute("confirm_og_basis", portion_id=portion_id, comparable=True)
        await execute("prepare_fermenter")
        state = await execute(
            "finish_to_"
            + ("transfer" if stage == "transfer" else "fermenter_preparation")
        )
        moment = state["stage_started_at"]
        state = await command(
            "add_historical",
            stage=stage,
            occurred_at=moment,
            action="measure_sample",
            values={
                "portion_id": portion_id,
                "hydrometer": 1.080,
                "hydrometer_temperature": 20,
            },
        )
        same_time_sample = state["journal"][-1]["entries"][-1]["entry"]["id"]
        state = await command(
            "add_historical",
            stage=stage,
            occurred_at=moment,
            action=anchor_action,
            values={"portion_id": portion_id, "name": "A", "yeast_index": "0"},
        )
        entry = state["journal"][-1]["entries"][-1]["entry"]
        self.assertNotIn("yeast_at_recording", entry)
        self.assertAlmostEqual((await prefill(entry["id"]))["initial_sg"], 1.060)
        self.assertAlmostEqual(await report_sg(), 1.060)
        state = await command(
            "add_historical",
            stage=stage,
            occurred_at=moment,
            action="add_top_up_water",
            values={"portion_id": portion_id, "volume": 2, "temperature": 20},
        )
        self.assertNotIn("initial_sg", await prefill(entry["id"]))
        self.assertIsNone(await report_sg())
        top_up = state["journal"][-1]["entries"][-1]["entry"]
        await command("delete_entry", entry_id=top_up["id"])
        self.assertAlmostEqual((await prefill(entry["id"]))["initial_sg"], 1.060)
        self.assertAlmostEqual(await report_sg(), 1.060)
        await command("delete_entry", entry_id=entry["id"])
        await command("delete_entry", entry_id=same_time_sample)

        state = await execute("register_portion", portion_name="B")
        portion_b = state["journal"][-1]["entries"][-1]["entry"]["id"]

        async def check_live_order(live):
            pitch = live["yeast_occurred_at"]
            anchor_id = live["id"]
            self.assertAlmostEqual((await prefill(anchor_id))["initial_sg"], 1.060)
            self.assertAlmostEqual(await report_sg(), 1.060)
            with patch(
                "custom_components.brewery.adapters.brew_commands.datetime",
                wraps=datetime,
            ) as clock:
                clock.now.return_value = datetime.fromisoformat(pitch)
                snapshot = await execute(
                    "add_top_up_water", portion_id=portion_id, volume=2, temperature=20
                )
                live_water = snapshot["journal"][-1]["entries"][-1]["entry"]
            self.assertEqual(live_water["occurred_at"], pitch)
            self.assertNotIn("pitch_order_uncertain", live_water)
            self.assertAlmostEqual((await prefill(anchor_id))["initial_sg"], 1.060)
            self.assertAlmostEqual(await report_sg(), 1.060)
            snapshot = await command(
                "add_historical",
                stage=stage,
                occurred_at=pitch,
                action="add_top_up_water",
                values={"portion_id": portion_b, "volume": 2, "temperature": 20},
            )
            historical_b = snapshot["journal"][-1]["entries"][-1]["entry"]
            self.assertAlmostEqual((await prefill(anchor_id))["initial_sg"], 1.060)
            self.assertAlmostEqual(await report_sg(), 1.060)
            await command("delete_entry", entry_id=historical_b["id"])
            snapshot = await command(
                "add_historical",
                stage=stage,
                occurred_at=pitch,
                action="add_top_up_water",
                values={"portion_id": portion_id, "volume": 2, "temperature": 20},
            )
            historical_a = snapshot["journal"][-1]["entries"][-1]["entry"]
            self.assertTrue(historical_a["pitch_order_uncertain"])
            self.assertNotIn("initial_sg", await prefill(anchor_id))
            self.assertIsNone(await report_sg())
            await command("delete_entry", entry_id=historical_a["id"])
            self.assertAlmostEqual((await prefill(anchor_id))["initial_sg"], 1.060)
            self.assertAlmostEqual(await report_sg(), 1.060)
            snapshot = await execute(
                "add_top_up_water", portion_id=portion_id, volume=2, temperature=20
            )
            edited = snapshot["journal"][-1]["entries"][-1]["entry"]
            await command(
                "correct_entry",
                entry_id=edited["id"],
                occurred_at=pitch,
                values={"portion_id": portion_id, "volume": 2, "temperature": 20},
            )
            self.assertNotIn("initial_sg", await prefill(anchor_id))
            self.assertIsNone(await report_sg())
            await command("delete_entry", entry_id=edited["id"])
            with patch(
                "custom_components.brewery.adapters.brew_commands.datetime",
                wraps=datetime,
            ) as clock:
                clock.now.return_value = datetime.fromisoformat(pitch)
                snapshot = await execute(
                    "add_top_up_water", portion_id=portion_b, volume=2, temperature=20
                )
            edited = snapshot["journal"][-1]["entries"][-1]["entry"]
            self.assertAlmostEqual((await prefill(anchor_id))["initial_sg"], 1.060)
            self.assertAlmostEqual(await report_sg(), 1.060)
            await command(
                "correct_entry",
                entry_id=edited["id"],
                values={"portion_id": portion_id, "volume": 2, "temperature": 20},
            )
            self.assertNotIn("initial_sg", await prefill(anchor_id))
            self.assertIsNone(await report_sg())
            await command("delete_entry", entry_id=edited["id"])
            await command("delete_entry", entry_id=live_water["id"])

        state = await execute(
            anchor_action, portion_id=portion_id, name="A", yeast_index="0"
        )
        live = state["journal"][-1]["entries"][-1]["entry"]
        self.assertNotEqual(live["id"], entry["id"])
        self.assertTrue(live["yeast_at_recording"])
        await check_live_order(live)
        await command("delete_entry", entry_id=live["id"])
        state = await execute(
            anchor_action, portion_id=portion_id, name="A", yeast_index="none"
        )
        unpitched_id = state["journal"][-1]["entries"][-1]["entry"]["id"]
        state = await execute(
            "record_transfer_yeast", entry_id=unpitched_id, yeast_index="0"
        )
        live = next(
            row["entry"]
            for row in state["journal"][-1]["entries"]
            if row["entry"]["id"] == unpitched_id
        )
        self.assertTrue(live["yeast_after_entry_id"])
        await check_live_order(live)
        if stage == "transfer":
            state = await execute(
                "observe_wort", portion_id=portion_id, value=10, temperature=20
            )
            volume = state["journal"][-1]["entries"][-1]
            state = await execute("measure_residual", value=7, temperature=20)
            residual = state["journal"][-1]["entries"][-1]
            checks = (
                (volume, {"checkpoint": "end"}),
                (residual, {"checkpoint": "intermediate"}),
                (residual, {"portion_id": portion_id}),
            )
            for row, values in checks:
                self.assertNotIn(
                    "checkpoint", {field["name"] for field in row["form"]["schema"]}
                )
                rejected = await self._command(
                    "correct_entry",
                    namespace="brews",
                    batch_id=batch_id,
                    expected_revision=revision,
                    entry_id=row["entry"]["id"],
                    values=values,
                )
                self.assertFalse(rejected["success"], rejected)
            rejected = await self._command(
                "add_historical",
                namespace="brews",
                batch_id=batch_id,
                expected_revision=revision,
                stage=stage,
                occurred_at=moment,
                action="measure_residual",
                values={"value": 7, "temperature": 20, "portion_id": portion_id},
            )
            self.assertFalse(rejected["success"], rejected)

        state = await execute("register_portion", portion_name="A")
        other = state["journal"][-1]["entries"][-1]["entry"]["id"]
        state = await command(
            "correct_entry",
            entry_id=live["id"],
            values={
                "portion_id": other,
                "name": "A",
                "yeast_index": "0",
                "yeast_occurred_at": live["yeast_occurred_at"],
            },
        )
        moved = next(
            row
            for row in state["journal"][-1]["entries"]
            if row["entry"]["id"] == live["id"]
        )
        self.assertEqual(moved["entry"]["portion_id"], other)
        self.assertEqual(moved["portion_label"], "A · #3")
        self.assertNotIn("initial_sg", await prefill(live["id"]))
        state = await command("delete_entry", entry_id=live["id"])
        self.assertNotIn(
            live["id"], {row["entry"]["id"] for row in state["journal"][-1]["entries"]}
        )

    async def test_all_grain_boil_correction_uses_fresh_readings_in_either_order(self):
        recipe = self.original
        recipe["batch_size"] = {"unit": "l", "value": 13.6}
        recipe["original_gravity"] = {"unit": "sg", "value": 1.072}
        temperature = {"unit": "C", "value": 65}
        recipe["mash"] = {
            "name": "Mash",
            "grain_temperature": temperature,
            "mash_steps": [
                {
                    "name": kind,
                    "type": kind,
                    "step_temperature": temperature,
                    "step_time": {"value": 10, "unit": "min"},
                    "amount": {"value": volume, "unit": "l"},
                }
                for kind, volume in (("infusion", 11), ("sparge", 6))
            ],
        }
        recipe["ingredients"]["hop_additions"] = [
            {
                "name": "Test hop",
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 10},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 10}},
            }
        ]
        recipe["ingredients"]["miscellaneous_additions"] = [
            {
                "name": name,
                "type": "spice",
                "amount": {"unit": unit, "value": amount},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 2}},
            }
            for name, unit, amount in (
                ("Liquid spice", "ml", 50),
                ("Dry spice", "g", 2),
            )
        ]
        fermentables = recipe["ingredients"]["fermentable_additions"]
        lactose_index = len(fermentables)
        fermentables.append(
            {
                **fermentables[0],
                "name": "Lactose",
                "type": "sugar",
                "amount": {"unit": "kg", "value": 0.30435},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 10}},
                "yield": {"fine_grind": {"unit": "%", "value": 100}},
            }
        )
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        recipe_id = imported["result"]["recipe"]["id"]

        for volume_first in (True, False):
            with self.subTest(volume_first=volume_first):
                created = await self._batch_command(
                    "create",
                    recipe_id=recipe_id,
                    planned_at="2026-12-07T10:00:00Z",
                    recipe_scale=2,
                    expected_recipe_revision=1,
                    sparge_water_reserve_volume=2,
                    mash_water_volume=22,
                    sparge_water_volume=12,
                )
                self.assertTrue(created["success"], created)
                batch_id = created["result"]["batch"]["id"]
                planned = await self._batch_command(
                    "set_water_volumes",
                    batch_id=batch_id,
                    expected_revision=created["result"]["revision"],
                    mash_water_volume=22,
                    sparge_water_volume=12,
                    sparge_water_reserve_volume=2,
                    **(
                        {"expected_kettle_residual_volume": 2.97}
                        if volume_first
                        else {}
                    ),
                    recipe_scale=2,
                    expected_recipe_revision=1,
                )
                self.assertTrue(planned["success"], planned)
                started = await self._batch_command(
                    "start",
                    batch_id=batch_id,
                    expected_revision=planned["result"]["revision"],
                    expected_recipe_revision=1,
                    instruments=["hydrometer_sg_20c", "as3_0_25"],
                )
                self.assertTrue(started["success"], started)
                revision = started["result"]["revision"]

                async def record(action, *, batch_id=batch_id, **values):
                    nonlocal revision
                    reply = await self._execute_brew(
                        batch_id,
                        action,
                        expected_revision=revision,
                        values=values,
                        confirm_skips=True,
                    )
                    self.assertTrue(reply["success"], (action, reply))
                    state = reply["result"]["state"]
                    revision = state["revision"]
                    return state

                def offer(state):
                    return next(
                        row["parameters"]
                        for row in state["commands"]
                        if row["name"] == "add_top_up_water"
                    )

                def expect_no_number(state, reason):
                    hint = offer(state)
                    self.assertEqual(hint.get("reason"), reason)
                    self.assertTrue(
                        {
                            "boil_down",
                            "can_raise_gravity",
                            "recommended_top_up_volume",
                            "top_up_below_step",
                        }.isdisjoint(hint)
                    )
                    return hint["kettle"]

                for action in (
                    *_START_MASH,
                    "finish_mashing",
                    "finish_lautering",
                    "start_boil",
                ):
                    await record(action)
                await record("observe_wort", value=32.6, temperature=20)
                low = {
                    "hydrometer": 1.055,
                    "hydrometer_temperature": 20,
                    "hydrometer_instrument": "hydrometer_sg_20c",
                }
                state = await record("measure_sample", **low)
                kettle = expect_no_number(state, "boil_correction_pending_additions")
                self.assertEqual("planned_volume_l" in kettle, volume_first)
                self.assertAlmostEqual(
                    kettle.get("planned_volume_l", 0), 30.17 * volume_first
                )
                self.assertAlmostEqual(
                    kettle["volume_at_100_c_l"], recalculate_volume_l(32.6, 20, 100)
                )
                self.assertEqual("planned_volume_at_100_c_l" in kettle, volume_first)
                self.assertAlmostEqual(
                    kettle.get("planned_volume_at_100_c_l", 0),
                    recalculate_volume_l(30.17 * volume_first, 20, 100),
                )
                preview = await self._command(
                    "preview_gravity_raise",
                    namespace="brews",
                    batch_id=batch_id,
                    expected_revision=revision,
                    extract_percent=95,
                )
                self.assertEqual(preview["result"], {"outcome": "unavailable"})

                state = await record(
                    "add_fermentable", recipe_addition_index=str(lactose_index)
                )
                expect_no_number(state, "boil_correction_pending_additions")
                await record("observe_wort", value=32.6, temperature=20)
                state = await record("measure_sample", **low)
                kettle = expect_no_number(state, "boil_correction_pending_additions")
                self.assertFalse(kettle["density_stale"])
                self.assertAlmostEqual(kettle["volume_l"], 32.6)
                if volume_first:
                    state = await record("add_hop", recipe_addition_index="0")
                    expect_no_number(state, "boil_correction_pending_additions")
                state = await record("add_spice", recipe_addition_index="0")
                kettle = expect_no_number(state, "missing_dilution_inputs")
                self.assertTrue(kettle["density_stale"])
                self.assertIsNone(kettle["volume_l"])
                self.assertNotIn("volume_at_100_c_l", kettle)

                volume = {"value": 31.5, "temperature": 100}
                if volume_first:
                    state = await record("measure_end_volume", **volume)
                    kettle = expect_no_number(state, "missing_dilution_inputs")
                    self.assertTrue(kettle["density_stale"])
                    self.assertEqual(offer(state)["missing_reading"], "gravity")
                    self.assertAlmostEqual(kettle["volume_l"], 30.2, places=1)
                    state = await record("measure_end_sample", **low)
                else:
                    state = await record("measure_end_sample", **low)
                    kettle = expect_no_number(state, "missing_dilution_inputs")
                    self.assertFalse(kettle["density_stale"])
                    self.assertEqual(offer(state)["missing_reading"], "volume")
                    self.assertIsNone(kettle["volume_l"])
                    state = await record("measure_end_volume", **volume)

                hint = offer(state)["boil_down"]
                self.assertIs(hint["hops_added"], volume_first)
                self.assertAlmostEqual(
                    offer(state)["kettle"]["volume_at_100_c_l"], 31.5
                )
                self.assertAlmostEqual(
                    hint["target_at_100_c_l"],
                    recalculate_volume_l(hint["target_l"], 20, 100),
                )
                self.assertAlmostEqual(
                    hint["evaporate_at_100_c_l"],
                    recalculate_volume_l(hint["evaporate_l"], 20, 100),
                )
                self.assertAlmostEqual(hint["target_l"], 23.0601, delta=1e-4)
                self.assertAlmostEqual(
                    hint["target_l"] + hint["evaporate_l"],
                    offer(state)["kettle"]["volume_l"],
                )
                if volume_first:
                    self.assertAlmostEqual(
                        hint["target_l"] + hint["yield_loss_l"], 30.17
                    )
                else:
                    self.assertIsNone(hint["yield_loss_l"])
                state = await record("add_spice", recipe_addition_index="1")
                self.assertEqual(offer(state)["boil_down"], hint)
                if not volume_first:
                    state = await record("add_hop", recipe_addition_index="0")
                    self.assertEqual(
                        offer(state)["boil_down"], {**hint, "hops_added": True}
                    )

                await record("observe_wort", value=32.6, temperature=20)
                for sg, target_l, evaporate_l, loss_l in (
                    (1.0666698265354773, 30.17, 2.43, None),
                    (1.0644749227350103, 29.17, 3.43, 1),
                ):
                    state = await record("measure_sample", **{**low, "hydrometer": sg})
                    hint = offer(state)["boil_down"]
                    self.assertAlmostEqual(hint["target_l"], target_l)
                    self.assertAlmostEqual(hint["evaporate_l"], evaporate_l)
                    if volume_first and loss_l is not None:
                        self.assertAlmostEqual(hint["yield_loss_l"], loss_l)
                    else:
                        self.assertIsNone(hint["yield_loss_l"])

                await record("add_gravity_ingredient", name="Extract", amount=10)
                final_sample = {
                    "hydrometer": 17.5,
                    "hydrometer_temperature": 20,
                    "hydrometer_instrument": "as3_0_25",
                }
                if volume_first:
                    state = await record("measure_end_volume", **volume)
                    kettle = expect_no_number(state, "missing_dilution_inputs")
                    self.assertEqual(offer(state)["missing_reading"], "gravity")
                    self.assertTrue(kettle["density_stale"])
                    self.assertAlmostEqual(kettle["volume_l"], 30.2, places=1)
                    state = await record("measure_end_sample", **final_sample)
                else:
                    state = await record("measure_end_sample", **final_sample)
                    kettle = expect_no_number(state, "missing_dilution_inputs")
                    self.assertEqual(offer(state)["missing_reading"], "volume")
                    self.assertIsNone(kettle["volume_l"])
                    self.assertFalse(kettle["density_stale"])
                    self.assertAlmostEqual(kettle["density_sg"], 1.072, places=3)
                    state = await record("measure_end_volume", **volume)
                final_entries = [
                    row["entry"] for row in state["journal"][-1]["entries"][-2:]
                ]
                self.assertEqual(
                    [entry["type"] for entry in final_entries],
                    ["measurement", "sample"]
                    if volume_first
                    else ["sample", "measurement"],
                )
                for entry in final_entries:
                    self.assertEqual(entry["checkpoint"], "end")
                    if entry["type"] == "measurement":
                        self.assertEqual(
                            entry["value"],
                            {
                                "volume": {"value": 31.5, "unit": "l"},
                                "temperature": {"value": 100, "unit": "C"},
                            },
                        )
                    else:
                        self.assertEqual(
                            entry["hydrometer"],
                            {
                                "instrument": "as3_0_25",
                                "value": {"value": 17.5, "unit": "brix"},
                                "temperature": {"value": 20, "unit": "C"},
                            },
                        )
                kettle = expect_no_number(state, None)
                self.assertTrue(offer(state)["close_to_target"])
                self.assertFalse(kettle["density_stale"])
                self.assertAlmostEqual(kettle["density_sg"], 1.072, places=3)
                self.assertAlmostEqual(kettle["volume_l"], 30.2, places=1)

    async def test_sample_form_writes_and_extends_one_atomic_fact(self) -> None:
        recipe = {
            name: value for name, value in self.original.items() if name != "mash"
        }
        recipe["original_gravity"] = {"unit": "sg", "value": 1.05}
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        started = await self._start_brew_for_ws(
            recipe_id=imported["result"]["recipe"]["id"],
            instruments=(
                "hydrometer_sg_20c",
                "stevenson_reeves_s1500",
                "as3_0_25",
                "refractometer_brix_atc_32",
                "ph818",
            ),
        )
        batch_id = started["batch"]["id"]
        revision = started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def execute(
            name: str, values: dict | None = None, *, confirm: bool = True
        ) -> dict:
            return await self._execute_brew(
                batch_id,
                name,
                expected_revision=revision,
                values=values or {},
                confirm_skips=confirm,
            )

        def sample_entries(state: dict) -> list[dict]:
            return [
                row
                for stage in state["journal"]
                for row in stage["entries"]
                if row["entry"]["type"] == "sample"
            ]

        for action in (*_START_MASH, "finish_mashing"):
            state = (await execute(action))["result"]["state"]
            revision = state["revision"]

        pre_boil_actions = {"measure_pre_boil_sample", "measure_start_volume"}
        self.assertTrue(
            pre_boil_actions <= {item["name"] for item in state["commands"]}
        )
        self.assertEqual(
            [
                (item["name"], item["hints"])
                for item in state["commands"]
                if item["name"] in pre_boil_actions
            ],
            [
                (
                    "measure_pre_boil_sample",
                    [{"key": "pre_boil_gravity_hint", "args": {}}],
                ),
                (
                    "measure_start_volume",
                    [{"key": "pre_boil_volume_hint", "args": {}}],
                ),
            ],
        )
        warning = (await execute("finish_lautering", confirm=False))["result"]
        self.assertTrue(pre_boil_actions <= set(warning["skipped_actions"]))
        [start_volume] = [
            item["form"]
            for item in state["commands"]
            if item["name"] == "measure_start_volume"
        ]
        self.assertEqual(
            [field["name"] for field in start_volume["schema"]],
            ["value", "temperature"],
        )
        self.assertEqual(
            start_volume["schema"][0]["label_key"], "brew.journal.fields.volume"
        )
        self.assertEqual(start_volume["rows"], [["value", "temperature"]])
        for action in ("finish_lautering", "start_boil"):
            state = (await execute(action))["result"]["state"]
            revision = state["revision"]
            self.assertIsNone(state["sparge"])
            self.assertTrue(
                pre_boil_actions.isdisjoint(item["name"] for item in state["commands"])
            )

        [offered] = [
            item["form"]
            for item in state["commands"]
            if item["name"] == "measure_end_sample"
        ]

        hydrometer = next(
            field for field in offered["schema"] if field["name"] == "hydrometer"
        )
        self.assertEqual(
            {
                option["value"]: option["field"]["helper_key"]
                for option in hydrometer["alternatives"]
            },
            {
                "hydrometer_sg_20c": "instruments.hydrometer_sg_20c.description",
                "stevenson_reeves_s1500": "instruments.stevenson_reeves_s1500.description",
                "as3_0_25": "instruments.as3_0_25.description",
            },
        )

        def reading_units(form: dict) -> list[tuple[str, str]]:
            def scale(field: dict) -> tuple[str, str]:
                number = field["selector"]["number"]
                return number["unit_of_measurement"], number["unit_label_key"]

            fields = {field["name"]: field for field in form["schema"]}
            hydrometers = {
                item["value"]: scale(item["field"])
                for item in fields["hydrometer"]["alternatives"]
            }
            return [
                hydrometers["as3_0_25"],
                hydrometers["hydrometer_sg_20c"],
                scale(fields["refractometer"]),
                scale(fields["ph"]),
            ]

        expected_scales = [
            ("brix", "units.sugar_mass_fraction"),
            ("sg", "units.recipe_target.sg"),
            ("brix", "units.recipe_target.brix"),
            ("pH", "units.acidity.pH"),
        ]
        self.assertEqual(reading_units(offered), expected_scales)
        self.assertEqual(offered["data"], {})
        self.assertEqual(offered["rows"], [["hydrometer", "hydrometer_temperature"]])
        self.assertNotIn(
            "ph_instrument", [field["name"] for field in offered["schema"]]
        )

        hydro = {"hydrometer": 1.05, "hydrometer_instrument": "hydrometer_sg_20c"}
        for values, expected_path in (
            ({}, "base"),
            ({"hydrometer_temperature": 20}, "base"),
            (hydro, "hydrometer_temperature"),
        ):
            failure = await execute("measure_end_sample", values)
            self.assertEqual(
                failure["error"]["translation_placeholders"]["path"], expected_path
            )
        state = (await command("get"))["result"]
        self.assertEqual(state["revision"], revision)
        self.assertEqual(sample_entries(state), [])

        state = (await execute("measure_end_sample", {"ph": 5.3}))["result"]["state"]
        revision = state["revision"]
        [ph_only] = sample_entries(state)
        self.assertNotIn("density", ph_only)
        warning = (await execute("finish_boil", confirm=False))["result"]
        self.assertIn("measure_end_sample", warning["skipped_actions"])

        state = (
            await execute("measure_end_sample", {**hydro, "hydrometer_temperature": 20})
        )["result"]["state"]
        revision = state["revision"]
        original = sample_entries(state)[-1]["entry"]
        self.assertEqual(sample_entries(state)[-1]["density"], {"sg": 1.05})
        edit = {"entry_id": original["id"], "expected_revision": revision}
        rejected = await command(
            "correct_entry", **edit, values={"ph": 15, "refractometer": 12.6}
        )
        self.assertEqual(rejected["error"]["code"], "invalid_brew_input")
        state = (await command("get"))["result"]
        self.assertEqual(state["revision"], revision)
        self.assertEqual(sample_entries(state)[-1]["entry"], original)
        rejected = await command(
            "correct_entry",
            **edit,
            values={
                **hydro,
                "hydrometer_instrument": "as2_0_10",
                "hydrometer_temperature": 20,
                "ph": 5.4,
            },
        )
        self.assertEqual(rejected["error"]["code"], "invalid_brew_input")

        state = (
            await command(
                "correct_entry", **edit, values={"ph": 5.4, "refractometer": 12.6}
            )
        )["result"]["state"]
        revision = state["revision"]
        self.assertEqual(revision, edit["expected_revision"] + 1)
        self.assertEqual(len(sample_entries(state)), 2)
        row = sample_entries(state)[-1]
        entry = row["entry"]
        self.assertEqual(
            entry,
            {
                **original,
                "ph": {"instrument": "ph818", "value": {"unit": "pH", "value": 5.4}},
                "refractometer": {
                    "instrument": "refractometer_brix_atc_32",
                    "value": {"unit": "brix", "value": 12.6},
                },
            },
        )
        self.assertEqual(row["density"], {"sg": 1.05})
        before = (await self._batch_command("get", batch_id=batch_id))["result"]
        historical = {
            "stage": "boil",
            "action": "measure_end_sample",
            "occurred_at": state["stage_started_at"],
        }
        rejected = await command(
            "add_historical",
            **historical,
            expected_revision=revision,
            values={
                **hydro,
                "hydrometer_instrument": "as2_0_10",
                "hydrometer_temperature": 20,
                "ph": 5.4,
            },
        )
        self.assertEqual(rejected["error"]["code"], "invalid_brew_input")
        missing_temperature = await command(
            "add_historical", **historical, expected_revision=revision, values=hydro
        )
        self.assertEqual(
            missing_temperature["error"]["translation_placeholders"]["path"],
            "hydrometer_temperature",
        )
        stale = await command(
            "add_historical",
            **historical,
            expected_revision=edit["expected_revision"],
            values={**hydro, "hydrometer_temperature": 20, "ph": 5.1},
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        after = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(after["revision"], before["revision"])
        self.assertEqual(
            after["batch"]["brew"]["journal"], before["batch"]["brew"]["journal"]
        )
        stale = await command(
            "correct_entry", **edit, values={"ph": 5.1, "refractometer": 13.2}
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        after = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(after["revision"], before["revision"])
        self.assertEqual(
            after["batch"]["brew"]["journal"], before["batch"]["brew"]["journal"]
        )
        report = (await command("report"))["result"]
        self.assertEqual([point["ph"] for point in report["ph"]], [5.3, 5.4])
        self.assertEqual(report["wcf"][0]["applied_wcf"], 1.04)
        first_wcf = report["wcf"][0]["average"]
        edit["expected_revision"] = revision
        state = (
            await command(
                "correct_entry",
                **edit,
                values={**hydro, "hydrometer": 1.052, "hydrometer_temperature": 20},
            )
        )["result"]["state"]
        revision = state["revision"]
        corrected_report = (await command("report"))["result"]
        self.assertLess(corrected_report["wcf"][0]["average"], first_wcf)
        self.assertEqual(corrected_report["wcf"][0]["applied_wcf"], 1.04)
        edit["expected_revision"] = revision
        switched = {
            "hydrometer": 1.05,
            "hydrometer_instrument": "stevenson_reeves_s1500",
            "hydrometer_temperature": 20,
        }
        state = (await command("correct_entry", **edit, values=switched))["result"][
            "state"
        ]
        revision = state["revision"]
        self.assertEqual((await command("report"))["result"]["wcf"], [])
        self.assertEqual(
            sample_entries(state)[-1]["entry"]["refractometer"], entry["refractometer"]
        )

        state = (await execute("add_top_up_water", {"volume": 1, "temperature": 20}))[
            "result"
        ]["state"]
        revision = state["revision"]
        empty_kettle = next(
            action["parameters"]["kettle"]
            for action in state["commands"]
            if action["name"] == "add_top_up_water"
        )
        self.assertIsNone(empty_kettle["volume_l"])
        state = (
            await execute(
                "measure_sample",
                {**hydro, "hydrometer_temperature": 21, "refractometer": 18, "ph": 5.2},
            )
        )["result"]["state"]
        revision = state["revision"]
        fallback = sample_entries(state)[-1]
        self.assertGreater(fallback["density"]["sg"], 1.06)
        self.assertEqual(
            set(fallback["entry"]) & {"hydrometer", "refractometer", "ph"},
            {"hydrometer", "refractometer", "ph"},
        )
        state = (await execute("observe_wort", {"value": 20, "temperature": 100}))[
            "result"
        ]["state"]
        revision = state["revision"]

        def recommendation(state: dict) -> dict | None:
            return next(
                action["parameters"].get("recommended_top_up_volume")
                for action in state["commands"]
                if action["name"] == "add_top_up_water"
            )

        async def record(action: str, **values: object) -> dict:
            nonlocal revision
            reply = await execute(action, values)
            self.assertTrue(reply["success"], reply)
            state = reply["result"]["state"]
            revision = state["revision"]
            return state

        async def kettle_density() -> dict | None:
            report = (await command("report"))["result"]
            return report["extract"]["boil_end"]["density"]

        suggested = recommendation(state)
        self.assertIsNotNone(suggested)
        self.assertEqual(
            recommendation(await record("measure_sample", ph=5.1)), suggested
        )
        invalid_density = {**hydro, "hydrometer": 1.07, "hydrometer_temperature": 21}
        self.assertIsNone(
            recommendation(await record("measure_sample", **invalid_density))
        )
        restored = recommendation(await record("measure_sample", refractometer=18))
        assert restored is not None
        self.assertGreater(restored["volume"]["value"], 0)

        def kettle(state: dict) -> dict:
            return next(
                action["parameters"]["kettle"]
                for action in state["commands"]
                if action["name"] == "add_top_up_water"
            )

        def top_up(state: dict) -> dict:
            return next(
                action
                for action in state["commands"]
                if action["name"] == "add_top_up_water"
            )

        await record("observe_wort", value=20, temperature=20)
        for sg, reason, close in (
            (1.051, None, True),
            (1.050, None, True),
            (1.049, None, True),
            (1.005, "density_correction_out_of_range", None),
        ):
            with self.subTest(sg=sg):
                state = await record(
                    "measure_sample",
                    **{**hydro, "hydrometer": sg, "hydrometer_temperature": 20},
                )
                parameters = top_up(state)["parameters"]
                self.assertEqual(parameters.get("reason"), reason)
                self.assertEqual(parameters.get("close_to_target"), close)
                self.assertEqual(
                    kettle(state),
                    {
                        "density_sg": sg,
                        "target_sg": 1.05,
                        "volume_l": 20,
                        "volume_at_100_c_l": recalculate_volume_l(20, 20, 100),
                        "volume_estimated": False,
                        "density_stale": False,
                    },
                )
                self.assertNotIn("recommended_top_up_volume", parameters)
                self.assertNotIn("can_raise_gravity", parameters)
                self.assertNotIn("boil_down", parameters)

        state = await record("add_gravity_ingredient", name="Extract", amount=20)
        self.assertTrue(kettle(state)["density_stale"])
        self.assertIsNone(kettle(state)["volume_l"])
        self.assertNotIn("volume_at_100_c_l", kettle(state))
        fact = state["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(fact["name"], "Extract")
        self.assertEqual(fact["amount"], {"value": 20, "unit": "g"})
        zero = await record("observe_wort", value=0, temperature=20)
        self.assertEqual(kettle(zero)["volume_at_100_c_l"], 0)
        await record("observe_wort", value=20, temperature=20)

        state = await record(
            "measure_sample",
            **{**hydro, "hydrometer": 1.05574, "hydrometer_temperature": 20},
        )
        proposal = top_up(state)
        self.assertEqual(
            proposal["parameters"]["recommended_top_up_volume"]["volume"]["value"], 2.3
        )
        self.assertEqual(proposal["form"]["data"], {"volume": 2.3, "temperature": 20})
        initial = kettle(state)["volume_l"]
        diluted = await record("add_top_up_water", **proposal["form"]["data"])
        self.assertEqual(
            diluted["journal"][-1]["entries"][-1]["entry"]["volume"]["volume"]["value"],
            2.3,
        )
        self.assertIsNone(recommendation(diluted))
        self.assertEqual(
            top_up(diluted)["parameters"]["reason"], "missing_dilution_inputs"
        )
        self.assertTrue(kettle(diluted)["density_stale"])
        self.assertTrue(kettle(diluted)["volume_estimated"])
        self.assertAlmostEqual(kettle(diluted)["volume_l"], initial + 2.3)
        self.assertAlmostEqual(
            kettle(diluted)["volume_at_100_c_l"],
            recalculate_volume_l(initial + 2.3, 20, 100),
        )
        diluted_again = await record("add_top_up_water", volume=1, temperature=20)
        self.assertAlmostEqual(kettle(diluted_again)["volume_l"], initial + 3.3)
        addition = diluted_again["journal"][-1]["entries"][-1]["entry"]
        corrected = await command(
            "correct_entry",
            entry_id=addition["id"],
            expected_revision=revision,
            values={
                "volume": 0.5,
                "volume_unit": "l",
                "temperature": 20,
                "temperature_unit": "C",
            },
        )
        self.assertTrue(corrected["success"], corrected)
        diluted_again = corrected["result"]["state"]
        revision = diluted_again["revision"]
        self.assertAlmostEqual(kettle(diluted_again)["volume_l"], initial + 2.8)
        self.assertIsNone((await command("report"))["result"]["volumes"]["boil_end_l"])
        temperature_only = await record("observe_wort", temperature=99)
        self.assertEqual(kettle(temperature_only), kettle(diluted_again))
        fresh_volume = await record("observe_wort", value=30, temperature=100)
        self.assertAlmostEqual(kettle(fresh_volume)["volume_l"], 28.8, places=1)
        self.assertAlmostEqual(kettle(fresh_volume)["volume_at_100_c_l"], 30)
        self.assertTrue(kettle(fresh_volume)["density_stale"])
        self.assertFalse(kettle(fresh_volume)["volume_estimated"])
        self.assertIsNone(recommendation(fresh_volume))
        self.assertIsNotNone(
            recommendation(await record("measure_sample", refractometer=18))
        )

        await record("add_top_up_water", volume=1, temperature=20)
        fresh_density = await record("measure_sample", refractometer=18)
        self.assertFalse(kettle(fresh_density)["density_stale"])
        self.assertTrue(kettle(fresh_density)["volume_estimated"])
        self.assertIsNone(recommendation(fresh_density))
        self.assertIsNotNone(
            recommendation(await record("observe_wort", value=23, temperature=100))
        )

        await record("measure_end_volume", value=22, temperature=100)
        await record(
            "measure_end_sample",
            **{**hydro, "hydrometer": 1.06, "hydrometer_temperature": 20},
        )
        self.assertEqual((await kettle_density())["sg"], 1.06)
        report = (await command("report"))["result"]
        boil_end = report["extract"]["boil_end"]
        # Normalize 22 L by rho(100 °C) / rho(20 °C), then use SG 1.060
        # and the ASBC polynomial. The two rho(20 °C) factors cancel.
        self.assertAlmostEqual(boil_end["mass_kg"], 3.294614004408378, delta=1e-9)
        self.assertIsNone(boil_end["potential_kg"])
        self.assertIsNone(boil_end["efficiency_pct"])
        self.assertIn(
            {
                "conclusion": "efficiency",
                "point": "boil_end",
                "reason": "missing_characteristics",
                "subject": "extract_potential",
            },
            report["conclusion_issues"],
        )
        exported = await self._batch_command("export", batch_id=batch_id)
        self.assertTrue(exported["success"], exported)
        [recipe] = json.loads(exported["result"]["document"])["beerjson"]["recipes"]
        self.assertEqual(
            recipe["ingredients"]["fermentable_additions"],
            self.original["ingredients"]["fermentable_additions"],
        )
        await record("measure_end_sample", ph=5.1)
        self.assertEqual((await kettle_density())["sg"], 1.06)
        await record("measure_end_sample", **invalid_density)
        self.assertIsNone(await kettle_density())
        warning = (await execute("finish_boil", confirm=False))["result"]
        self.assertIn("measure_end_sample", warning["skipped_actions"])

        before_retry = (await command("get"))["result"]
        refused = await execute(
            "measure_sample", {"refractometer": 12.6, "refractometer_temperature": 20}
        )
        self.assertEqual(refused["error"]["code"], "invalid_brew_input")
        retry = await command(
            "add_historical",
            **historical,
            expected_revision=revision,
            values={**hydro, "hydrometer_temperature": 20},
        )
        self.assertEqual(retry["result"]["outcome"], "applied")
        retried = retry["result"]["state"]
        self.assertEqual(retried["revision"], revision + 1)
        self.assertEqual(
            len(sample_entries(retried)), len(sample_entries(before_retry)) + 1
        )
        [added] = [
            row["entry"]
            for row in sample_entries(retried)
            if row["entry"]["occurred_at"] == historical["occurred_at"]
        ]
        self.assertEqual(added["hydrometer"]["value"], {"unit": "sg", "value": 1.05})

        revision = retried["revision"]
        mixed = await record(
            "measure_sample",
            hydrometer_instrument="as3_0_25",
            hydrometer=12.345,
            hydrometer_temperature=20,
            refractometer=13.987,
            ph=5.4,
        )
        reopened = (await command("get"))["result"]
        row = sample_entries(reopened)[-1]
        self.assertEqual(row["entry"], sample_entries(mixed)[-1]["entry"])
        self.assertEqual(reading_units(row["form"]), expected_scales)
        self.assertEqual(row["form"]["data"]["hydrometer"], 12.345)
        self.assertEqual(row["form"]["data"]["refractometer"], 13.987)
        self.assertEqual(
            row["entry"]["hydrometer"]["value"], {"value": 12.345, "unit": "brix"}
        )
        self.assertEqual(
            row["entry"]["refractometer"]["value"], {"value": 13.987, "unit": "brix"}
        )
        corrected = await command(
            "correct_entry",
            entry_id=row["entry"]["id"],
            expected_revision=reopened["revision"],
            values={
                **{
                    key: value
                    for key, value in row["form"]["data"].items()
                    if key != "occurred_at"
                },
                "hydrometer": 12.456,
            },
        )
        self.assertTrue(corrected["success"], corrected)
        self.assertEqual(corrected["result"]["outcome"], "applied")
        read_again = (await command("get"))["result"]
        [saved] = [
            item["entry"]
            for item in sample_entries(read_again)
            if item["entry"]["id"] == row["entry"]["id"]
        ]
        self.assertEqual(
            saved,
            {
                **row["entry"],
                "hydrometer": {
                    **row["entry"]["hydrometer"],
                    "value": {"value": 12.456, "unit": "brix"},
                },
            },
        )

    async def test_saved_density_forms_resolve_the_pinned_instrument(self) -> None:
        hydrometer, refractometer = "as2_10_20", "kegland_kl25072"
        started = await self._start_brew_for_ws(instruments=(hydrometer, refractometer))
        batch = started["batch"]
        brew = batch["brew"]
        stage = brew["process"]["initial_stage"]
        initial_stage = next(
            item for item in brew["process"]["stages"] if item["name"] == stage
        )
        initial_stage["commands"].append(
            {
                "name": "measure_density",
                "type": "measurement",
                "parameters": {"metric": "density"},
                "on_stage_exit": "allow",
            }
        )
        originals = [
            {
                "id": instrument,
                "type": "measurement",
                "metric": "density",
                "stage": stage,
                "occurred_at": brew["started_at"],
                "instrument": instrument,
                "value": {"unit": "brix", "value": value},
                "temperature": {"unit": "C", "value": 20},
            }
            for instrument, value in ((hydrometer, 12.345), (refractometer, 13.987))
        ]
        brew["journal"].extend(originals)

        def seed_legacy_batch(store: DocumentStore) -> StoredDocument[dict]:
            with store.transaction():
                return store.update(
                    "batch",
                    batch["id"],
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=started["revision"],
                )

        saved = await self.hass.data[STORAGE].async_run(seed_legacy_batch)
        reply = await self._command("get", namespace="brews", batch_id=batch["id"])
        self.assertTrue(reply["success"], reply)
        state = reply["result"]
        self.assertEqual(state["revision"], saved.revision)
        rows = {
            row["entry"]["id"]: row
            for stage in state["journal"]
            for row in stage["entries"]
        }
        revision = state["revision"]
        for original in originals:
            instrument = original["instrument"]
            with self.subTest(instrument=instrument):
                row = rows[instrument]
                self.assertEqual(row["entry"], original)
                form = row["form"]
                self.assertEqual(form["data"]["instrument"], instrument)
                self.assertEqual(form["data"]["value"], original["value"]["value"])
                value_control = next(
                    field for field in form["schema"] if field["name"] == "value"
                )
                self.assertEqual(value_control["depends_on"], "instrument")
                self.assertEqual(
                    {
                        item["value"]: (
                            item["field"]["selector"]["number"]["unit_of_measurement"],
                            item["field"]["selector"]["number"]["unit_label_key"],
                        )
                        for item in value_control["alternatives"]
                    },
                    {
                        hydrometer: ("brix", "units.sugar_mass_fraction"),
                        refractometer: ("brix", "units.recipe_target.brix"),
                    },
                )
                corrected_value = original["value"]["value"] + 0.125
                correction = await self._command(
                    "correct_entry",
                    namespace="brews",
                    batch_id=batch["id"],
                    entry_id=instrument,
                    expected_revision=revision,
                    values={
                        **{
                            key: value
                            for key, value in form["data"].items()
                            if key != "occurred_at"
                        },
                        "value": corrected_value,
                    },
                )
                self.assertTrue(correction["success"], correction)
                result = correction["result"]
                self.assertEqual(result["outcome"], "applied")
                revision = result["state"]["revision"]
                [updated] = [
                    item["entry"]
                    for period in result["state"]["journal"]
                    for item in period["entries"]
                    if item["entry"]["id"] == instrument
                ]
                self.assertEqual(
                    updated,
                    {
                        **original,
                        "value": {"unit": "brix", "value": corrected_value},
                    },
                )

    async def test_empty_instrument_set_disables_sample_but_keeps_exit_warning(
        self,
    ) -> None:
        started = await self._start_brew_for_ws(instruments=())
        self.assertEqual(started["batch"]["brew"]["instruments"], [])
        batch_id, revision = started["batch"]["id"], started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        for action in (
            *_START_MASH,
            "finish_mashing",
            "finish_lautering",
            "start_boil",
        ):
            state = (
                await command(
                    "execute",
                    action=action,
                    expected_revision=revision,
                    confirm_skips=True,
                )
            )["result"]["state"]
            revision = state["revision"]

        [density] = [
            item for item in state["commands"] if item["name"] == "measure_end_sample"
        ]
        self.assertEqual(
            density["parameters"]["unavailable_reason"], "no_sample_instruments"
        )
        self.assertEqual(density["form"]["schema"], [])
        values = {"hydrometer": 1.05, "hydrometer_temperature": 20}
        for name, fields in (
            ("execute", {}),
            (
                "add_historical",
                {"stage": "boil", "occurred_at": state["stage_started_at"]},
            ),
        ):
            with self.subTest(name=name):
                result = await command(
                    name,
                    action="measure_end_sample",
                    expected_revision=revision,
                    values=values,
                    **fields,
                )
                self.assertEqual(
                    result["error"]["code"],
                    "brew_action_unavailable"
                    if name == "execute"
                    else "invalid_brew_input",
                )
        after = (await command("get"))["result"]
        self.assertEqual(after["revision"], revision)
        self.assertEqual(
            [stage["entries"] for stage in after["journal"]],
            [stage["entries"] for stage in state["journal"]],
        )
        exit_result = (
            await command("execute", action="finish_boil", expected_revision=revision)
        )["result"]
        self.assertEqual(exit_result["outcome"], "confirmation_required")
        self.assertIn("measure_end_sample", exit_result["skipped_actions"])

    async def test_mash_water_source_through_core_and_sqlite(self) -> None:
        await self._check_mash_water_snapshot(legacy=False)

    async def test_skip_mash_water_measurement_on_core(self) -> None:
        await self._check_mash_water_snapshot(legacy=False, skip=True)

    async def test_legacy_mash_water_snapshot_in_current_sqlite(self) -> None:
        await self._check_mash_water_snapshot(legacy=True)

    async def _check_mash_water_snapshot(
        self, *, legacy: bool, skip: bool = False
    ) -> None:
        started = await self._start_brew_for_ws(mash=40)
        batch_id = started["batch"]["id"]
        revision = started["revision"]

        if legacy:

            def pin_old_process(store: DocumentStore) -> StoredDocument:
                with store.transaction():
                    stored = store.read("batch", batch_id)
                    payload = stored.payload
                    stages = {
                        stage["name"]: stage
                        for stage in payload["brew"]["process"]["stages"]
                    }
                    heating = stages["mash_water_heating"]["commands"]
                    [action] = [
                        item for item in heating if item["name"] == "confirm_mash_water"
                    ]
                    heating.remove(action)
                    stages["mashing"]["commands"].insert(0, action)
                    return store.update(
                        "batch",
                        batch_id,
                        payload,
                        summary=batch_summary(payload),
                        expected_revision=stored.revision,
                    )

            revision = (
                await self.hass.data[STORAGE].async_run(pin_old_process)
            ).revision

        async def command(name: str, **fields: object) -> dict:
            response = await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )
            self.assertTrue(response["success"], response)
            return response["result"]

        async def execute(name: str, **values: object) -> dict:
            nonlocal revision
            state = (
                await command(
                    "execute", action=name, expected_revision=revision, values=values
                )
            )["state"]
            revision = state["revision"]
            return state

        async def check_report(liters: float | None, source: str | None) -> None:
            report = await command("report")
            self.assertEqual(report["volumes"]["mash_water_l"], liters)
            if source is None:
                self.assertNotIn("mash_water_source", report["volumes"])
            else:
                self.assertEqual(report["volumes"]["mash_water_source"], source)

        for action in _START_MASH[:-1]:
            heating = await execute(action)
        clarify = "confirm_mash_water"
        offers = [action for action in heating["commands"] if action["name"] == clarify]
        if legacy:
            self.assertEqual(offers, [])
            state = await execute("start_mashing")
            self.assertIn(clarify, {action["name"] for action in state["commands"]})
            self.assertNotIn("mash_water_source", state["stage_program"])
            await check_report(None, None)
            await execute(clarify, volume=39, temperature=20)
            await check_report(39, None)
            return

        [offer] = offers
        self.assertEqual(offer["form"]["data"], {"volume": 40, "temperature": 20})
        await check_report(None, None)
        if skip:
            state = await execute("start_mashing")
            self.assertEqual(state["stage_program"]["mash_water_source"], "plan")
            self.assertEqual(state["stage_program"]["mash_water"]["value"], 40)
            self.assertFalse(
                any(
                    row["entry"].get("metric") == "mash_water_volume"
                    for group in state["journal"]
                    for row in group["entries"]
                )
            )
            await check_report(40, "plan")
            return
        recorded = await execute(clarify, volume=39, temperature=20)
        [fact] = [
            row["entry"]
            for row in recorded["journal"][-1]["entries"]
            if row["entry"].get("metric") == "mash_water_volume"
        ]
        state = await execute("start_mashing")
        self.assertNotIn(clarify, {action["name"] for action in state["commands"]})
        self.assertEqual(state["stage_program"]["mash_water_source"], "recorded")
        await check_report(39, "recorded")

        def store_unusable_reading(store: DocumentStore) -> StoredDocument:
            with store.transaction():
                stored = store.read("batch", batch_id)
                payload = stored.payload
                entry = next(
                    item
                    for item in payload["brew"]["journal"]
                    if item["id"] == fact["id"]
                )
                entry["value"]["volume"] = {"value": 1e308, "unit": "gal"}
                return store.update(
                    "batch",
                    batch_id,
                    payload,
                    summary=batch_summary(payload),
                    expected_revision=stored.revision,
                )

        revision = (
            await self.hass.data[STORAGE].async_run(store_unusable_reading)
        ).revision
        state = await command("get")
        [row] = [
            row
            for group in state["journal"]
            for row in group["entries"]
            if row["entry"]["id"] == fact["id"]
        ]
        self.assertEqual(
            row["entry"]["value"]["volume"], {"value": 1e308, "unit": "gal"}
        )
        self.assertNotIn("volume_at_20_c_l", row)
        self.assertNotIn("mash_water_source", state["stage_program"])
        await check_report(None, None)

        for amount, temperature in ((40, 65), (0, 20)):
            state = (
                await command(
                    "correct_entry",
                    expected_revision=revision,
                    entry_id=fact["id"],
                    occurred_at=fact["occurred_at"],
                    values={"value": amount, "temperature": temperature},
                )
            )["state"]
            revision = state["revision"]
            normalized = recalculate_volume_l(amount, temperature, 20)
            self.assertAlmostEqual(
                state["stage_program"]["mash_water"]["value"], normalized
            )
            await check_report(normalized, "recorded")

        state = (
            await command(
                "delete_entry", expected_revision=revision, entry_id=fact["id"]
            )
        )["state"]
        self.assertEqual(
            state["stage_program"]["mash_water"], {"value": 40, "unit": "l"}
        )
        self.assertEqual(state["stage_program"]["mash_water_source"], "plan")
        self.assertFalse(
            any(
                row["entry"].get("metric") == "mash_water_volume"
                for group in state["journal"]
                for row in group["entries"]
            )
        )
        await check_report(40, "plan")
