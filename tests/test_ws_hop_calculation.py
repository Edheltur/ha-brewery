"""Read-only hop calculation and cancellation at the HA WS boundary."""

import asyncio
import json
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from functools import partial
from pathlib import Path
from threading import Event
from time import perf_counter, sleep, thread_time
from unittest.mock import patch
from uuid import uuid4

from brew_fixtures import (
    boil_and_cooling_sugar,
    magnum_reconstruction_package,
    magnum_reconstruction_recipe,
)
from homeassistant.auth.models import User
from homeassistant.components import websocket_api
from homeassistant.components.websocket_api.commands import handle_ping
from ws_support import WebSocketTestCase, receive

from custom_components.brewery.adapters import brew_commands, hop_calculation, websocket
from custom_components.brewery.adapters.hop_calculation import calculate_hop_draft
from custom_components.brewery.adapters.storage import storage_access
from custom_components.brewery.documents import hop_refinement
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.documents.hop_projection import effective_plan
from custom_components.brewery.domain.calculations import (
    hop_recommendation,
    smph_search,
)
from custom_components.brewery.domain.calculations._smph_model import WorkBudget
from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    build_hot_profile,
)
from custom_components.brewery.domain.calculations.smph_forecast import (
    HopForm,
    HopPortion,
    HopUse,
    forecast_batch,
)
from custom_components.brewery.domain.calculations.smph_kinetics import (
    prepare_hot_kinetics,
)
from custom_components.brewery.domain.calculations.smph_range import (
    IbuRange,
    RangeIncomplete,
)
from custom_components.brewery.domain.storage.sqlite import DocumentStore
from custom_components.brewery.serialization.strict_json import loads


class HopCalculationWebSocketTest(WebSocketTestCase):
    async def _elapse_result_pause(self):
        loop = asyncio.get_running_loop()
        clock = loop.time
        with patch.object(loop, "time", side_effect=lambda: clock() + 60):
            # Let callbacks due during the minute run before using the result.
            await asyncio.sleep(0)
            await asyncio.sleep(0)

    async def _draft(
        self,
        *,
        scaled=False,
        pre_boil_l=28,
        batch_l=25,
        hop_minutes=60,
        known_aging=True,
        extra_hop=False,
    ):
        scale = 2 if scaled else 1
        self.original["batch_size"] = {"unit": "l", "value": batch_l / scale}
        self.original["original_gravity"] = {"unit": "sg", "value": 1.05}
        self.original["boil"] = {
            "boil_time": {"unit": "min", "value": 60},
            **(
                {"pre_boil_size": {"unit": "l", "value": pre_boil_l / scale}}
                if pre_boil_l is not None
                else {}
            ),
        }
        self.original["ingredients"]["hop_additions"] = [
            {
                "name": "A",
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 20 / scale},
                "timing": {
                    "use": "add_to_boil",
                    "time": {"unit": "min", "value": hop_minutes},
                },
            }
        ]
        if extra_hop:
            [first] = self.original["ingredients"]["hop_additions"]
            self.original["ingredients"]["hop_additions"].append(
                {**first, "name": "C", "amount": {"unit": "g", "value": 0}}
            )
        if scaled:
            temperature = {"unit": "C", "value": 65}
            self.original["mash"] = {
                "name": "Mash",
                "grain_temperature": temperature,
                "mash_steps": [
                    {
                        "name": kind,
                        "type": kind,
                        "step_temperature": temperature,
                        "step_time": {"value": 10, "unit": "min"},
                        "amount": {"value": 5, "unit": "l"},
                    }
                    for kind in ("infusion", "sparge")
                ],
            }
            imported = await self._command(
                "import", document=self._document(self.original), position=0
            )
            self.assertTrue(imported["success"], imported)
            recipe_id = imported["result"]["recipe"]["id"]
            created = await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-07-14T10:00:00Z",
                mash_water_volume=10,
                sparge_water_volume=10,
                sparge_water_reserve_volume=2,
                expected_recipe_revision=1,
                recipe_scale=scale,
            )
            self.assertTrue(created["success"], created)
            batch_id = created["result"]["batch"]["id"]
        else:
            recipe_id = await self._import_plannable_recipe()
            batch_id = await self._create_batch_id(recipe_id, "2026-07-14T10:00:00Z")
        updated = await self._batch_command(
            "patch_cooling",
            batch_id=batch_id,
            expected_revision=1,
            changes={"chiller_type": "plate"},
        )
        self.assertTrue(updated["success"], updated)
        passport = await self._command(
            "create",
            namespace="hop_packages",
            facts={
                "name": "B",
                "declared_aa_pct": 5,
                "observed_on": "2026-07-13",
                "purchased": {
                    "value": "2026-07-07",
                    "precision": "day",
                    "source": "reported",
                },
                **(
                    {
                        "industrial_packed": {
                            "value": "2026-01",
                            "precision": "month",
                            "source": "reported",
                        }
                    }
                    if known_aging
                    else {}
                ),
            },
        )
        self.assertTrue(passport["success"], passport)
        package = passport["result"]
        package_id = package["package"]["id"]
        return {
            "batch_id": batch_id,
            "expected_revision": updated["result"]["revision"],
            "expected_recipe_revision": 1,
            "package_revisions": {package_id: package["revision"]},
            "additions": [
                {
                    "recipe_addition_index": 0,
                    "grams": 31.5,
                    "variety": "B",
                    "package_id": package_id,
                    "in_correction_group": True,
                }
            ],
        }, recipe_id

    async def _started_refinement(self, *, hop_minutes=60, saved_range=None):
        request, _ = await self._draft(pre_boil_l=31.5, hop_minutes=hop_minutes)
        batch_id = request["batch_id"]
        saved = await self._batch_command("save_hop_plan", **request)
        self.assertTrue(saved["success"], saved)
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=saved["result"]["revision"],
            expected_recipe_revision=1,
        )
        self.assertTrue(started["success"], started)
        storage = self.hass.data[websocket.STORAGE]

        def arrange(store):
            before = store.read("batch", batch_id)
            batch = deepcopy(before.payload)
            plan = batch["hop_plan"]
            del plan["unavailable_reason"]
            plan["forecast"] = {
                "baseline_ibu": 12,
                "model_version": "smph-1",
                "input_basis": "0" * 64,
            }
            if saved_range is not None:
                plan["forecast"]["range"] = saved_range
            brew = batch["brew"]
            at = datetime.now(UTC).isoformat()
            plan["basis"]["conditions"]["expected_kettle_residual_volume"] = 3
            batch["clarifications"]["expected_kettle_residual_volume"] = {
                "volume": {"unit": "l", "value": 3},
                "temperature": {"unit": "C", "value": 20},
            }
            brew["process"]["initial_stage"] = "pre_boil"
            brew["started_at"] = at
            brew["journal"] = []
            brew["instruments"] = self._ph_instrument()
            return self._write_refinement_fixture(store, before, batch)

        revision = await storage.async_run(arrange)
        self.client = self._connect(admin=False)
        return storage, batch_id, revision

    @staticmethod
    def _ph_instrument():
        data = (
            Path(websocket.__file__).resolve().parents[1] / "data" / "instruments.json"
        )
        return [
            row
            for row in json.loads(data.read_text())["profiles"]
            if row["name"] == "ph818"
        ]

    @staticmethod
    def _write_refinement_fixture(store, before, batch):
        with store.transaction():
            return store.replace(
                "batch",
                batch["id"],
                batch,
                summary=batch_summary(batch),
                expected_revision=before.revision,
            )

    # The numerical search has its own directed tests. Here the worker is
    # controlled independently of the session, SQLite and projection.
    @staticmethod
    def _refinement_proposal(snapshot):
        batch_id = snapshot.document.payload["id"]
        return (
            {
                "batch_id": batch_id,
                "revision": snapshot.document.revision,
                "basis": {},
                "target_ibu_42": 12,
                "current_grams": [31.5],
                "current": {"status": "available", "ibu_42": 11},
                "proposal_id": "explicit-result",
                "proposed_grams": [35],
                "proposed_ibu_42": 12.0005,
            },
            {
                "proposal_id": "explicit-result",
                "grams": {"0": 35},
                "forecast": {
                    "baseline_ibu": 12.0005,
                    "model_version": "smph-1",
                    "input_basis": "1" * 64,
                },
                "calculated_at": snapshot.observed_at.isoformat(),
                "basis": {},
            },
        )

    async def test_pinned_refinement_is_optional_and_has_no_generic_fact(self):
        storage, batch_id, revision = await self._started_refinement(hop_minutes=30)

        async def command(name, **fields):
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def read():
            return await storage.async_run(lambda store: store.read("batch", batch_id))

        before = await read()
        stage = "pre_boil"
        action = "refine_hop_weights"
        state = (await command("get"))["result"]
        names = [row["name"] for row in state["commands"]]
        self.assertEqual(names.count(action), 1)
        self.assertLess(names.index("observe_wort"), names.index(action))
        self.assertIn("hop_refinement", state)

        time = state["stage_started_at"]
        historical = await command("historical_actions", stage=stage, occurred_at=time)
        self.assertTrue(historical["success"], historical)
        historical_names = {row["name"] for row in historical["result"]["actions"]}
        self.assertIn("observe_wort", historical_names)
        self.assertNotIn(action, historical_names)
        for name, fields in (
            ("execute", {"confirm_skips": False}),
            ("add_historical", {"stage": stage, "occurred_at": time}),
        ):
            refused = await command(
                name, action=action, expected_revision=revision, values={}, **fields
            )
            self.assertEqual(
                refused["error"]["code"], "brew_action_unavailable", refused
            )
            self.assertEqual(await read(), before)

        def omit_command(store):
            batch = deepcopy(before.payload)
            pinned = next(
                row
                for row in batch["brew"]["process"]["stages"]
                if row["name"] == stage
            )
            pinned["commands"] = [
                row for row in pinned["commands"] if row["name"] != action
            ]
            return self._write_refinement_fixture(store, before, batch)

        # Apply through the normal entry point before simulating a previously saved snapshot.
        with patch.object(
            websocket.hop_refinement,
            "calculate_refinement",
            side_effect=self._refinement_proposal,
        ):
            proposal = await command(
                "calculate_hop_refinement", expected_revision=revision
            )
            applied = await command(
                "apply_hop_refinement",
                expected_revision=revision,
                proposal_id=proposal["result"]["proposal_id"],
            )
            self.assertEqual(applied["result"]["outcome"], "applied")
        before = await read()
        revision = await storage.async_run(omit_command)
        legacy = await read()
        state = (await command("get"))["result"]
        self.assertNotIn("hop_refinement", state)
        self.assertNotIn(action, {row["name"] for row in state["commands"]})
        self.assertEqual(state["hop_correction"], before.payload["hop_correction"])
        for name, fields in (
            ("calculate_hop_refinement", {}),
            ("apply_hop_refinement", {"proposal_id": "explicit-result"}),
            ("reset_hop_refinement", {}),
        ):
            refused = await command(name, expected_revision=revision, **fields)
            self.assertFalse(refused["success"], refused)
            self.assertEqual(await read(), legacy)

        outcome = await self._execute_brew(
            batch_id,
            "start_boil",
            expected_revision=revision,
            confirm_skips=False,
            values={},
        )
        self.assertEqual(outcome["result"]["outcome"], "applied", outcome)
        state = outcome["result"]["state"]
        names = [row["name"] for row in state["commands"]]
        self.assertEqual(names.count(action), 1)
        self.assertLess(names.index("measure_end_volume"), names.index(action))
        self.assertIn("hop_refinement", state)
        after = await read()
        self.assertEqual(
            after.payload["brew"]["process"], legacy.payload["brew"]["process"]
        )
        self.assertEqual(
            after.payload["hop_correction"], legacy.payload["hop_correction"]
        )

    async def test_non_grain_boil_cannot_open_refinement(self):
        storage, batch_id, _ = await self._started_refinement(hop_minutes=30)

        def arrange(store):
            before = store.read("batch", batch_id)
            batch = deepcopy(before.payload)
            directory = (
                Path(websocket.__file__).resolve().parents[1]
                / "data"
                / "processes"
                / "brewing"
            )
            process = json.loads((directory / "boil.json").read_text())
            process["initial_stage"] = "boil"
            batch["brew"]["recipe"]["beerjson"]["type"] = "extract"
            batch["brew"]["process"] = process
            return self._write_refinement_fixture(store, before, batch)

        revision = await storage.async_run(arrange)
        response = await self._command("get", namespace="brews", batch_id=batch_id)
        self.assertTrue(response["success"], response)
        state = response["result"]
        self.assertEqual(state["stage"], "boil")
        self.assertNotIn("hop_refinement", state)
        self.assertNotIn(
            "hop_refinement", {row.get("action_type") for row in state["commands"]}
        )
        refused = await self._command(
            "calculate_hop_refinement",
            namespace="brews",
            batch_id=batch_id,
            expected_revision=revision,
        )
        self.assertEqual(refused["error"]["message"], "hop_refinement_closed")

    async def test_poststart_proposal_uses_one_revision_and_reset_preserves_start(self):
        start_range = {"coverage": "0/9", "reason": "budget"}
        storage, batch_id, revision = await self._started_refinement(
            saved_range=start_range
        )

        async def read():
            return await storage.async_run(lambda store: store.read("batch", batch_id))

        async def command(name, rev, **fields):
            return await self._command(
                name,
                namespace="brews",
                batch_id=batch_id,
                expected_revision=rev,
                **fields,
            )

        async def overview():
            response = await self._batch_command("get", batch_id=batch_id)
            self.assertTrue(response["success"], response)
            return response["result"]

        self.assertEqual((await overview())["effective_hop_range"], start_range)
        self.assertEqual((await overview())["effective_hop_ibu"], 12)
        before = await read()
        with patch.object(
            websocket.hop_refinement,
            "calculate_refinement",
            side_effect=self._refinement_proposal,
        ) as worker:
            response = await command("calculate_hop_refinement", revision)
            self.assertTrue(response["success"], response)
            self.assertEqual(await read(), before)
            applied = await command(
                "apply_hop_refinement", revision, proposal_id="explicit-result"
            )
            self.assertTrue(applied["success"], applied)
            self.assertEqual(applied["result"]["outcome"], "applied")
            self.assertEqual(
                applied["result"]["state"]["hop_correction"]["grams"], {"0": 35}
            )
            corrected = await read()
            self.assertEqual(corrected.revision, revision + 1)
            self.assertEqual(corrected.payload["brew"], before.payload["brew"])
            self.assertEqual(corrected.payload["hop_plan"], before.payload["hop_plan"])
            plan = effective_plan(
                corrected.payload, corrected.payload["brew"]["recipe"]
            )
            self.assertEqual(plan["additions"][0]["grams"], 35)
            report = await self._command("report", namespace="brews", batch_id=batch_id)
            self.assertTrue(report["success"], report)
            self.assertEqual(report["result"]["planned_hops"][0]["amount"]["value"], 35)
            forecast = report["result"]["factual_ibu"]
            self.assertEqual(forecast["accepted"]["baseline_ibu"], 12.0005)
            self.assertEqual(forecast["at_start"]["baseline_ibu"], 12)
            refreshed = await overview()
            self.assertEqual(refreshed["revision"], corrected.revision)
            self.assertNotIn("effective_hop_range", refreshed)
            self.assertEqual(
                refreshed["effective_hop_ibu"], forecast["accepted"]["baseline_ibu"]
            )
            self.assertEqual(refreshed["batch"]["hop_plan"], before.payload["hop_plan"])
            exported = await self._batch_command("export", batch_id=batch_id)
            self.assertTrue(exported["success"], exported)
            beer = json.loads(exported["result"]["document"])["beerjson"]["recipes"][0]
            self.assertEqual(
                beer["ingredients"]["hop_additions"][0]["amount"]["value"], 35
            )
            self.assertEqual(beer["ibu_estimate"]["value"]["value"], 12.0005)
            replay = await command(
                "apply_hop_refinement", revision, proposal_id="explicit-result"
            )
            self.assertEqual(replay["error"]["code"], "hop_calculation_stale")
            self.assertEqual(await read(), corrected)

            await command("calculate_hop_refinement", corrected.revision)
            reset = await command("reset_hop_refinement", corrected.revision)
            self.assertTrue(reset["success"], reset)
            self.assertEqual(reset["result"]["outcome"], "applied")
            self.assertNotIn("hop_correction", reset["result"]["state"])
            self.assertEqual((await read()).payload, before.payload)
            self.assertEqual((await overview())["effective_hop_range"], start_range)
            stale = await command(
                "apply_hop_refinement",
                corrected.revision,
                proposal_id="explicit-result",
            )
            self.assertEqual(stale["error"]["code"], "hop_calculation_stale")
            self.assertEqual((await read()).revision, corrected.revision + 1)
            self.assertEqual(worker.call_count, 2)
            self.assertEqual((await overview())["effective_hop_ibu"], 12)

        completed = deepcopy(corrected.payload)
        completed["brew"]["process"]["initial_stage"] = "completed"
        await storage.async_run(
            lambda store: self._write_refinement_fixture(
                store, store.read("batch", batch_id), completed
            )
        )
        archived = await overview()
        self.assertTrue(archived["completed_brew"])
        self.assertEqual(archived["effective_hop_ibu"], 12.0005)
        self.assertEqual(archived["batch"]["hop_plan"]["forecast"]["baseline_ibu"], 12)

    async def test_reset_restores_legacy_sqlite_range_or_its_absence(self):
        legacy_range = {"lower_ibu": 0.0, "upper_ibu": 13.123456, "coverage": "4/9"}

        async def verify(start_range):
            storage, batch_id, revision = await self._started_refinement(
                saved_range=start_range
            )

            async def read():
                response = await self._batch_command("get", batch_id=batch_id)
                self.assertTrue(response["success"], response)
                return response["result"]

            async def command(name, rev, **fields):
                response = await self._command(
                    name,
                    namespace="brews",
                    batch_id=batch_id,
                    expected_revision=rev,
                    **fields,
                )
                self.assertTrue(response["success"], response)
                return response["result"]

            async def stored():
                return await storage.async_run(
                    lambda store: store.read("batch", batch_id)
                )

            pinned = (await stored()).payload
            with patch.object(
                websocket, "calculate_hop_draft", side_effect=AssertionError
            ):
                before = await read()
                self.assertEqual(before["batch"], pinned)
                if start_range is None:
                    self.assertNotIn("effective_hop_range", before)
                    self.assertNotIn("range", pinned["hop_plan"]["forecast"])
                else:
                    self.assertEqual(
                        pinned["hop_plan"]["forecast"]["range"], legacy_range
                    )
                    self.assertEqual(before["effective_hop_range"], legacy_range)
                with patch.object(
                    websocket.hop_refinement,
                    "calculate_refinement",
                    side_effect=self._refinement_proposal,
                ) as worker:
                    await command("calculate_hop_refinement", revision)
                    await command(
                        "apply_hop_refinement",
                        revision,
                        proposal_id="explicit-result",
                    )
                    corrected = await read()
                    self.assertNotIn("effective_hop_range", corrected)
                    self.assertEqual(corrected["batch"]["hop_plan"], pinned["hop_plan"])
                    await command("reset_hop_refinement", corrected["revision"])
                    self.assertEqual(worker.call_count, 1)
                restored = await read()
                self.assertEqual(restored["batch"], pinned)
                self.assertEqual((await stored()).payload, pinned)
                self.assertEqual(restored.get("effective_hop_range"), start_range)
                self.assertEqual(
                    "effective_hop_range" in restored, start_range is not None
                )

        for start_range in (legacy_range, None):
            with self.subTest(start_range=start_range):
                await verify(start_range)

    async def test_magnum_reconstruction_through_planning_and_refinement(self):
        # Numerical projection of the catalog inputs. The completed export is
        # deliberately excluded from the early forecast and the pinned target.
        recipe = magnum_reconstruction_recipe(self.original)

        async def batch(command, **fields):
            response = await self._batch_command(command, **fields)
            self.assertTrue(response["success"], response)
            return response["result"]

        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        self.assertTrue(imported["success"], imported)
        volumes = {
            "mash_water_volume": 25,
            "sparge_water_volume": 17 * (25 / 23),
            "sparge_water_reserve_volume": 3,
        }

        async def create_plan(planned_at):
            created = await batch(
                "create",
                recipe_id=imported["result"]["recipe"]["id"],
                planned_at=planned_at,
                expected_recipe_revision=1,
                recipe_scale=25 / 23,
                **volumes,
            )
            batch_id = created["batch"]["id"]
            water = await batch(
                "set_water_volumes",
                batch_id=batch_id,
                expected_revision=created["revision"],
                expected_kettle_residual_volume=3,
                expected_recipe_revision=1,
                recipe_scale=25 / 23,
                **volumes,
            )
            cooling = await batch(
                "patch_cooling",
                batch_id=batch_id,
                expected_revision=water["revision"],
                changes={"chiller_type": "immersion", "use_prechiller": True},
            )
            return batch_id, cooling["revision"]

        candidates = await self._command(
            "search", namespace="hop_packages", name="Magnum"
        )
        selection = next(
            row["key"] for row in candidates["result"] if row["name"] == "Magnum"
        )
        response = await self._command(
            "create",
            namespace="hop_packages",
            selection=selection,
            facts=magnum_reconstruction_package(),
        )
        self.assertTrue(response["success"], response)
        package = response["result"]
        package_id = package["package"]["id"]
        calls = []
        original_search = hop_recommendation.find_closest_hop_scale

        def observe(profile, portions, adjustable, **options):
            evaluations = options["budget"]
            if isinstance(evaluations, int):
                evaluations = options["budget"] = WorkBudget(evaluations)
            cells = options["cell_budget"]
            before = evaluations.remaining, cells.remaining
            found = original_search(profile, portions, adjustable, **options)
            calls.append(
                (
                    options,
                    before,
                    (evaluations.remaining, cells.remaining),
                    found,
                    profile,
                    portions,
                )
            )
            return found

        def assert_shared_limits(prepared, bounds, *, columns):
            self.assertEqual(prepared.call_count, 1)
            self.assertEqual(len(calls), columns)
            first, before, _, *_ = calls[0]
            evaluations, cells = first["budget"], first["cell_budget"]
            self.assertEqual(before[0], 100)
            self.assertLess(before[1], 12_000)
            self.assertIs(prepared.call_args.kwargs["budget"], cells)
            self.assertGreater(bounds.call_count, 0)
            densities = []
            for call in bounds.call_args_list:
                self.assertIs(call.kwargs["cell_budget"], cells)
                densities.append(call.kwargs["cells_per_minute"])
            self.assertEqual(densities, [4])
            remaining = calls[-1][2]
            self.assertGreater(100 - remaining[0], 0)
            self.assertGreater(12_000 - remaining[1], 0)
            self.assertGreaterEqual(remaining[0], 0)
            self.assertGreaterEqual(remaining[1], 0)
            if columns == 2:
                aged, aged_before, aged_after, *_ = calls[1]
                self.assertIs(aged["budget"], evaluations)
                self.assertIs(aged["cell_budget"], cells)
                self.assertIs(aged["kinetics"], first["kinetics"])
                self.assertIs(aged["kinetic_bounds"], first["kinetic_bounds"])
                self.assertEqual(calls[0][2], aged_before)
                self.assertLess(aged_after[0], aged_before[0])
                self.assertEqual(aged_after[1], aged_before[1])

        ranges = []
        for minute, order in ((20, ("range", "search")), (21, ("search", "range"))):
            batch_id, revision = await create_plan(f"2026-12-30T04:{minute}:00Z")
            request = {
                "batch_id": batch_id,
                "expected_revision": revision,
                "expected_recipe_revision": 1,
                "package_revisions": {package_id: package["revision"]},
                "additions": [
                    {
                        "recipe_addition_index": 0,
                        "grams": 32.065217391304344,
                        "variety": "Magnum",
                        "package_id": package_id,
                        "in_correction_group": True,
                    }
                ],
            }
            self.client = self._connect(admin=False)
            search = None
            for action in order:
                if action == "range":
                    comparison = (
                        {"comparison_id": search["comparison_id"]} if search else {}
                    )
                    expanded = await batch(
                        "range_hop_calculation", **request, **comparison
                    )
                    ranges.append(expanded["scenario_ranges"]["current"])
                    continue
                calls.clear()
                with (
                    patch.object(hop_recommendation, "find_closest_hop_scale", observe),
                    patch.object(
                        hop_calculation,
                        "prepare_hot_kinetics",
                        wraps=hop_calculation.prepare_hot_kinetics,
                    ) as prepared,
                    patch.object(
                        smph_search,
                        "prepare_hot_kinetic_bounds",
                        wraps=smph_search.prepare_hot_kinetic_bounds,
                    ) as bounds,
                    patch.object(
                        smph_search,
                        "prepare_hot_kinetics",
                        wraps=smph_search.prepare_hot_kinetics,
                    ) as rebuilt,
                ):
                    search = await batch(
                        "search_hop_calculation",
                        reply_timeout=websocket._HOP_CALCULATION_TIMEOUT + 5,
                        **request,
                    )
                rebuilt.assert_not_called()
                assert_shared_limits(prepared, bounds, columns=2)
                self.assertEqual(search["label"]["status"], "confirmed")
                self.assertEqual(search["aged"]["status"], "confirmed")
            if minute == 20:
                proposal = search["recommendation"]
                self.assertEqual(
                    proposal,
                    {
                        "status": "confirmed",
                        "basis": "aged",
                        "grams": [32.3],
                        "actual_forecast": search["aged"]["forecast"],
                    },
                )
                before_save = await batch("get", batch_id=batch_id)
                self.assertNotIn("hop_plan", before_save["batch"])
                applied = {
                    **request,
                    "additions": [
                        {**request["additions"][0], "grams": proposal["grams"][0]}
                    ],
                }
                refreshed = await batch("preview_hop_calculation", **applied)
                self.assertEqual(refreshed["current"], proposal["actual_forecast"])
                saved = await batch(
                    "save_hop_plan",
                    confirmation_id=refreshed["confirmation_id"],
                    **applied,
                )
                readback = await batch("get", batch_id=batch_id)
                self.assertEqual(
                    readback["batch"]["hop_plan"], saved["batch"]["hop_plan"]
                )
                self.assertEqual(
                    [
                        row["grams"]
                        for row in readback["batch"]["hop_plan"]["additions"]
                    ],
                    [32.3],
                )
        assert search is not None
        aging = search["draft"]["packages"][package_id]["aging"]
        self.assertAlmostEqual(aging["factor"], 0.9918086788310664, places=12)
        self.assertEqual(aging["start_source"], "industrial_date")
        self.assertAlmostEqual(search["target"]["ibu_42"], 22.020241101381753)
        self.assertAlmostEqual(search["current"]["ibu_42"], 21.877428533764114)
        self.assertEqual(search["label"]["status"], "confirmed")
        self.assertEqual(search["aged"]["status"], "confirmed")
        self.assertEqual(search["label"]["grams"], [32.1])
        self.assertEqual(search["aged"]["grams"], [32.3])
        self.assertEqual(search["direction"], "increase")
        self.assertEqual(ranges[0]["coverage"], "6/6")
        self.assertEqual(ranges[0], ranges[1])

        saved = await batch(
            "save_hop_plan", confirmation_id=expanded["confirmation_id"], **request
        )
        await batch(
            "start",
            batch_id=batch_id,
            expected_revision=saved["revision"],
            expected_recipe_revision=1,
            instruments=["as3_0_25"],
        )
        storage = self.hass.data[websocket.STORAGE]

        def at_lautering(store):
            before = store.read("batch", batch_id)
            payload = deepcopy(before.payload)
            brew = payload["brew"]
            brew["process"]["initial_stage"] = "lautering"
            return self._write_refinement_fixture(store, before, payload)

        revision = await storage.async_run(at_lautering)
        for action, values in (
            ("measure_start_volume", {"value": 34, "temperature": 65}),
            (
                "measure_pre_boil_sample",
                {
                    "hydrometer": 13,
                    "hydrometer_temperature": 20,
                },
            ),
        ):
            measured = await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                values=values,
                confirm_skips=False,
            )
            self.assertTrue(measured["success"], (action, measured))
            revision = measured["result"]["state"]["revision"]
        finished = await self._execute_brew(
            batch_id,
            "finish_lautering",
            expected_revision=revision,
            values={},
            confirm_skips=True,
        )
        self.assertTrue(finished["success"], finished)
        revision = finished["result"]["state"]["revision"]
        before_search = finished["result"]["state"]["hop_refinement"]
        self.assertAlmostEqual(before_search["target_ibu_42"], 21.877428533764114)
        self.assertAlmostEqual(before_search["current"]["ibu_42"], 22.594824473831192)
        calls.clear()
        with (
            patch.object(hop_recommendation, "find_closest_hop_scale", observe),
            patch.object(
                hop_refinement,
                "prepare_hot_kinetics",
                wraps=hop_refinement.prepare_hot_kinetics,
            ) as prepared,
            patch.object(
                smph_search,
                "prepare_hot_kinetic_bounds",
                wraps=smph_search.prepare_hot_kinetic_bounds,
            ) as bounds,
            patch.object(
                smph_search,
                "prepare_hot_kinetics",
                wraps=smph_search.prepare_hot_kinetics,
            ) as rebuilt,
        ):
            refined = await self._command(
                "calculate_hop_refinement",
                namespace="brews",
                batch_id=batch_id,
                expected_revision=revision,
                reply_timeout=websocket._HOP_CALCULATION_TIMEOUT + 5,
            )
        rebuilt.assert_not_called()
        assert_shared_limits(prepared, bounds, columns=1)
        options, _, _, root, profile, portions = calls[0]
        self.assertIsInstance(root, smph_search.Root)
        mass = portions[0].grams
        self.assertLessEqual(
            (root.bracket.high - root.bracket.low) * Decimal(mass), Decimal(".01")
        )
        self.assertGreaterEqual(root.residual.low, Decimal("-.01"))
        self.assertLessEqual(root.residual.high, Decimal(".01"))
        direct = forecast_batch(
            profile,
            options["kinetics"],
            (replace(portions[0], grams=mass * root.factor),),
            og=options["og"],
            post_boil_ph=options["post_boil_ph"],
            volume_changes_l=options["volume_changes_l"],
        )
        self.assertAlmostEqual(direct.ibu_42, options["target"], delta=0.01)
        self.assertTrue(refined["success"], refined)
        result = refined["result"]
        self.assertAlmostEqual(result["basis"]["post_boil_l"], 29.33395915117584)
        self.assertAlmostEqual(result["basis"]["post_boil_sg"], 1.067749720186899)
        self.assertEqual(result["basis"]["post_boil_ph"], 5.25)
        self.assertEqual(result["target_ibu_42"], search["current"]["ibu_42"])
        self.assertAlmostEqual(result["current"]["ibu_42"], 22.594824473831192)
        self.assertEqual(result["proposed_grams"], [30.9])
        self.assertAlmostEqual(result["proposed_ibu_42"], 21.866240363776445)
        applied = await self._command(
            "apply_hop_refinement",
            namespace="brews",
            batch_id=batch_id,
            expected_revision=revision,
            proposal_id=result["proposal_id"],
        )
        self.assertTrue(applied["success"], applied)
        self.assertEqual(applied["result"]["outcome"], "applied")
        read = await self._command("get", namespace="brews", batch_id=batch_id)
        self.assertTrue(read["success"], read)
        self.assertEqual(read["result"]["hop_correction"]["grams"], {"0": 30.9})
        current = read["result"]["hop_refinement"]["current"]
        self.assertAlmostEqual(current["ibu_42"], 21.866240363776445)
        self.assertEqual(
            applied["result"]["state"]["hop_refinement"]["current"], current
        )
        overview = await batch("get", batch_id=batch_id)
        self.assertEqual(overview["effective_hop_ibu"], result["proposed_ibu_42"])

        reset = await self._command(
            "reset_hop_refinement",
            namespace="brews",
            batch_id=batch_id,
            expected_revision=read["result"]["revision"],
        )
        self.assertTrue(reset["success"], reset)
        reset_state = reset["result"]["state"]
        self.assertNotIn("hop_correction", reset_state)
        self.assertEqual(
            reset_state["hop_refinement"]["current"], before_search["current"]
        )

        self.client = self._connect(admin=True)
        recipe["ingredients"]["hop_additions"].append(
            {
                "name": "East Kent Golding",
                "form": "pellet",
                "alpha_acid": {"value": 5, "unit": "%"},
                "amount": {"value": 13.8, "unit": "g"},
                "timing": {"use": "add_to_boil", "time": {"value": 10, "unit": "min"}},
            }
        )
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        self.assertTrue(imported["success"], imported)
        ekg = await self._command(
            "create",
            namespace="hop_packages",
            facts={
                **package["package"]["facts"],
                "name": "East Kent Golding",
                "declared_aa_pct": 5,
            },
        )
        self.assertTrue(ekg["success"], ekg)
        ekg_package = ekg["result"]
        ekg_id = ekg_package["package"]["id"]
        request = {
            **request,
            "package_revisions": {
                package_id: package["revision"],
                ekg_id: ekg_package["revision"],
            },
            "additions": [
                request["additions"][0],
                {
                    "recipe_addition_index": 1,
                    "grams": 15,
                    "variety": "East Kent Golding",
                    "package_id": ekg_id,
                    "in_correction_group": False,
                },
            ],
        }
        for fixed, magnum in ((18, 31.8), (11, 33.0), (0, 34.9)):
            with self.subTest(fixed=fixed):
                self.client = self._connect(admin=True)
                batch_id, revision = await create_plan("2026-12-30T04:22:00Z")
                request.update(batch_id=batch_id, expected_revision=revision)
                self.client = self._connect(admin=False)
                baseline = await batch("preview_hop_calculation", **request)
                before = await batch("get", batch_id=batch_id)
                draft = {
                    **request,
                    "additions": [
                        request["additions"][0],
                        {**request["additions"][1], "grams": fixed},
                    ],
                }
                found = await batch("search_hop_calculation", **draft)
                self.assertEqual(found["target"], baseline["target"])
                rejected = await self._batch_command(
                    "calculate_current_hop_range",
                    preview_id=found["comparison_id"],
                    request_id="search",
                )
                self.assertEqual(rejected["error"]["code"], "hop_confirmation_stale")
                proposal = found["recommendation"]
                self.assertEqual(proposal["status"], "confirmed", found)
                self.assertEqual(proposal["grams"], [magnum, fixed])
                self.assertNotEqual(found[proposal["basis"]]["factor"], 1)
                applied = {
                    **draft,
                    "additions": [
                        {**row, "grams": mass}
                        for row, mass in zip(
                            draft["additions"], proposal["grams"], strict=True
                        )
                    ],
                }
                preview = await batch("preview_hop_calculation", **applied)
                self.assertEqual(preview["current"], proposal["actual_forecast"])
                self.assertEqual(await batch("get", batch_id=batch_id), before)
                expanded = await batch(
                    "calculate_current_hop_range",
                    preview_id=preview["confirmation_id"],
                    request_id="applied",
                )
                self.assertEqual(preview["target"], baseline["target"])
                saved = await batch(
                    "save_hop_plan",
                    **applied,
                    confirmation_id=preview["confirmation_id"],
                    range_id=expanded["range_id"],
                )
                readback = await batch("get", batch_id=batch_id)
                self.assertEqual(readback["batch"], saved["batch"])
                plan = readback["batch"]["hop_plan"]
                self.assertEqual(plan["target_ibu"], baseline["target"]["ibu_42"])
                self.assertEqual(
                    plan["forecast"]["range"], expanded["current"]["bounds"]
                )
                self.assertEqual(
                    [
                        row["grams"]
                        for row in readback["batch"]["hop_plan"]["additions"]
                    ],
                    proposal["grams"],
                )

    async def test_brew_state_forecast_failure_after_commit_keeps_reply_and_event(self):
        storage, batch_id, revision = await self._started_refinement()
        command_client, command_queue = self.client, self.replies
        listener = self._connect(admin=False)
        events = self.replies
        self.client, self.replies = command_client, command_queue
        listener.async_handle(
            {"id": 1, "type": "brewery/brews/subscribe", "batch_id": batch_id}
        )
        self.assertTrue((await receive(events))["success"])
        initial = (await receive(events))["event"]
        self.assertNotIn("current", initial["hop_refinement"])

        transaction = DocumentStore.transaction
        writing = False

        @contextmanager
        def track(store):
            nonlocal writing
            writing = True
            try:
                with transaction(store):
                    yield
            finally:
                writing = False

        original = websocket.hop_refinement.refine_pre_boil_hops

        def observe(*args, **kwargs):
            self.assertFalse(writing)
            self.assertTrue(kwargs["forecast_only"])
            return original(*args, **kwargs)

        async def sample(ph, expected):
            return await self._execute_brew(
                batch_id,
                "measure_sample",
                expected_revision=expected,
                confirm_skips=False,
                values={"ph": ph},
            )

        with (
            patch.object(DocumentStore, "transaction", track),
            patch.object(
                websocket.hop_refinement, "refine_pre_boil_hops", side_effect=observe
            ) as forecast,
            patch.object(hop_recommendation, "find_closest_hop_scale") as search,
        ):
            reply = await sample(5.5, revision)
            forecast.assert_called_once()
            search.assert_not_called()
        self.assertTrue(reply["success"], reply)
        state = reply["result"]["state"]
        self.assertEqual(state, (await receive(events))["event"])
        self.assertEqual(state["hop_refinement"]["current"]["status"], "available")

        clock = 0.0

        def expire(*args, **kwargs):
            nonlocal clock
            self.assertFalse(writing)
            result = observe(*args, **kwargs)
            clock += 15
            return result

        with (
            patch.object(DocumentStore, "transaction", track),
            patch.object(websocket, "monotonic", side_effect=lambda: clock),
            patch.object(
                websocket.hop_refinement, "refine_pre_boil_hops", side_effect=expire
            ) as forecast,
        ):
            reply = await sample(5.45, state["revision"])
            forecast.assert_called_once()
        self.assertTrue(reply["success"], reply)
        state = reply["result"]["state"]
        self.assertEqual(state, (await receive(events))["event"])
        self.assertNotIn("current", state["hop_refinement"])
        stored = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(stored.revision, state["revision"])

        with (
            patch.object(
                websocket.hop_refinement,
                "refine_pre_boil_hops",
                side_effect=RuntimeError("optional forecast failed"),
            ) as forecast,
            self.assertLogs(
                "custom_components.brewery.adapters.websocket", level="ERROR"
            ),
        ):
            reply = await sample(5.4, state["revision"])
            forecast.assert_called_once()
        self.assertTrue(reply["success"], reply)
        failed = reply["result"]["state"]
        self.assertEqual(failed, (await receive(events))["event"])
        self.assertNotIn("current", failed["hop_refinement"])
        self.assertEqual(failed["revision"], revision + 3)
        stored = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(stored.revision, failed["revision"])
        with (
            patch.object(
                brew_commands,
                "project",
                side_effect=ValueError("mandatory projection failed"),
            ),
            patch.object(websocket.hop_refinement, "refine_pre_boil_hops") as forecast,
        ):
            rolled_back = await sample(5.3, failed["revision"])
            forecast.assert_not_called()
        self.assertFalse(rolled_back["success"])
        self.assertTrue(events.empty())
        stored = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(stored.revision, failed["revision"])

        listener.async_handle(
            {"id": 2, "type": "brewery/brews/subscribe", "batch_id": batch_id}
        )
        self.assertTrue((await receive(events))["success"])
        subscribed = (await receive(events))["event"]
        read = await self._command("get", namespace="brews", batch_id=batch_id)
        explicit = await self._command(
            "calculate_hop_refinement",
            namespace="brews",
            batch_id=batch_id,
            expected_revision=failed["revision"],
            reply_timeout=websocket._HOP_CALCULATION_TIMEOUT + 5,
        )
        self.assertTrue(read["success"], read)
        self.assertTrue(explicit["success"], explicit)
        self.assertEqual(subscribed["revision"], failed["revision"])
        self.assertEqual(
            subscribed["hop_refinement"]["current"],
            read["result"]["hop_refinement"]["current"],
        )
        self.assertEqual(
            subscribed["hop_refinement"]["current"], explicit["result"]["current"]
        )
        listener.async_handle_close()

    async def test_held_current_forecast_times_out_before_worker_exits(self):
        storage, batch_id, revision = await self._started_refinement()
        command_client, command_queue = self.client, self.replies
        listener = self._connect(admin=False)
        events = self.replies
        self.client, self.replies = command_client, command_queue
        listener.async_handle(
            {"id": 1, "type": "brewery/brews/subscribe", "batch_id": batch_id}
        )
        self.assertTrue((await receive(events))["success"])
        self.assertEqual((await receive(events))["event"]["revision"], revision)

        loop = asyncio.get_running_loop()
        entered, stopped, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()
        release = Event()
        worker_clock = 0.0
        deadlines = []
        real_timeout = asyncio.timeout

        def capture_timeout(delay):
            deadline = real_timeout(delay)
            if delay == websocket._HOP_CALCULATION_TIMEOUT:
                deadlines.append(deadline)
            return deadline

        def hold_forecast(*_inputs, checkpoint, forecast_only, **_options):
            try:
                self.assertTrue(forecast_only)
                loop.call_soon_threadsafe(entered.set)
                self.assertTrue(release.wait(10))
                try:
                    checkpoint()
                except TimeoutError:
                    loop.call_soon_threadsafe(stopped.set)
                    raise
                self.fail("Forecast resumed work after its deadline")
            finally:
                loop.call_soon_threadsafe(finished.set)

        try:
            with (
                patch.object(asyncio, "timeout", side_effect=capture_timeout),
                patch.object(websocket, "monotonic", side_effect=lambda: worker_clock),
                patch.object(
                    websocket.hop_refinement,
                    "refine_pre_boil_hops",
                    side_effect=hold_forecast,
                ) as forecast,
            ):
                command = asyncio.create_task(
                    self._execute_brew(
                        batch_id,
                        "measure_sample",
                        expected_revision=revision,
                        confirm_skips=False,
                        values={"ph": 5.5},
                    )
                )
                try:
                    await asyncio.wait_for(entered.wait(), 5)
                    stored = await storage.async_run(
                        lambda store: store.read("batch", batch_id)
                    )
                    self.assertEqual(stored.revision, revision + 1)
                    self.assertFalse(command.done())
                    self.assertTrue(events.empty())
                    worker_clock = websocket._HOP_CALCULATION_TIMEOUT
                    for deadline in deadlines:
                        deadline.reschedule(loop.time())
                    reply = await asyncio.wait_for(asyncio.shield(command), 3)
                    self.assertFalse(finished.is_set())
                    self.assertTrue(reply["success"], reply)
                    self.assertEqual(reply["result"]["outcome"], "applied")
                    state = reply["result"]["state"]
                    self.assertEqual(state["revision"], stored.revision)
                    self.assertNotIn("current", state["hop_refinement"])
                    self.assertEqual(state, (await receive(events))["event"])
                    self.assertEqual(len(deadlines), 1)
                    self.assertTrue(deadlines[0].expired())
                finally:
                    release.set()
                    if entered.is_set():
                        await asyncio.wait_for(finished.wait(), 5)
                    await asyncio.wait_for(command, 5)
                await self.hass.async_block_till_done()
                self.assertTrue(stopped.is_set())
                forecast.assert_called_once()
                self.assertNotIn("current", state["hop_refinement"])
                self.assertTrue(command_queue.empty())
                self.assertTrue(events.empty())
                final = await storage.async_run(
                    lambda store: store.read("batch", batch_id)
                )
                self.assertEqual(final, stored)
        finally:
            listener.async_handle_close()

    async def test_held_current_forecast_does_not_delay_newer_committed_state(self):
        storage, batch_id, revision = await self._started_refinement()
        older_client, older_replies = self.client, self.replies
        listener = self._connect(admin=False)
        events = self.replies
        self.client = self._connect(admin=True)
        listener.async_handle(
            {"id": 1, "type": "brewery/brews/subscribe", "batch_id": batch_id}
        )
        self.assertTrue((await receive(events))["success"])
        self.assertEqual((await receive(events))["event"]["revision"], revision)
        websocket_api.async_register_command(self.hass, handle_ping)

        entered, release = asyncio.Event(), Event()
        loop = asyncio.get_running_loop()
        original = websocket.hop_refinement.refine_pre_boil_hops
        inputs = {}
        computed = {}

        def observe(context, portions, selected, grams, **options):
            self.assertTrue(options["forecast_only"])
            sample = context.ph_id
            inputs[sample] = (context.post_boil_ph.value, portions, selected, grams)
            if len(inputs) == 1:
                loop.call_soon_threadsafe(entered.set)
                self.assertTrue(release.wait(10))
                self.assertEqual(
                    inputs[sample],
                    (context.post_boil_ph.value, portions, selected, grams),
                )
            result = original(context, portions, selected, grams, **options)
            computed[sample] = result.current.forecast.ibu_42
            return result

        with (
            patch.object(
                websocket.hop_refinement, "refine_pre_boil_hops", side_effect=observe
            ) as forecast,
            patch.object(hop_recommendation, "find_closest_hop_scale") as inverse,
            patch.object(hop_calculation, "_calculate_ranges") as ranges,
        ):
            older_id = older_client.last_id + 1
            older_client.async_handle(
                {
                    "id": older_id,
                    "type": "brewery/brews/execute",
                    "batch_id": batch_id,
                    "action": "measure_sample",
                    "expected_revision": revision,
                    "confirm_skips": False,
                    "values": {"ph": 5.5},
                }
            )
            try:
                await asyncio.wait_for(entered.wait(), 5)
                stored = await storage.async_run(
                    lambda store: store.read("batch", batch_id)
                )
                self.assertEqual(stored.revision, revision + 1)
                older_client.async_handle({"id": older_id + 1, "type": "ping"})
                self.assertEqual(
                    await receive(older_replies), {"id": older_id + 1, "type": "pong"}
                )
                newer = await self._execute_brew(
                    batch_id,
                    "measure_sample",
                    expected_revision=revision + 1,
                    confirm_skips=False,
                    values={"ph": 5.7},
                )
                self.assertTrue(newer["success"], newer)
                fresh = newer["result"]["state"]
                self.assertEqual(fresh["revision"], revision + 2)
                self.assertEqual(fresh, (await receive(events))["event"])
                self.assertTrue(older_replies.empty())
            finally:
                release.set()
            older = await receive(older_replies)
            self.assertTrue(older["success"], older)
            self.assertEqual(older["id"], older_id)
            stale = older["result"]["state"]
            self.assertEqual(stale["revision"], revision + 1)
            for state in (stale, fresh):
                refinement = state["hop_refinement"]
                basis = refinement["basis"]
                self.assertEqual(basis["post_boil_ph"], inputs[basis["ph_id"]][0])
                self.assertEqual(
                    refinement["current"]["ibu_42"], computed[basis["ph_id"]]
                )
            self.assertNotEqual(
                stale["hop_refinement"]["current"], fresh["hop_refinement"]["current"]
            )
            self.assertTrue(events.empty())
            self.assertEqual(forecast.call_count, 2)
            inverse.assert_not_called()
            ranges.assert_not_called()
        listener.async_handle_close()

    async def test_poststart_context_keeps_pinned_target_and_uses_new_ph(self):
        storage, batch_id, revision = await self._started_refinement()

        async def calculate(rev):
            response = await self._command(
                "calculate_hop_refinement",
                namespace="brews",
                batch_id=batch_id,
                # Give the server time to return its own deadline outcome.
                reply_timeout=websocket._HOP_CALCULATION_TIMEOUT + 5,
                expected_revision=rev,
            )
            self.assertTrue(response["success"], response)
            return response["result"]

        with patch.object(websocket.hop_refinement, "calculate_refinement") as worker:
            read = await self._command("get", namespace="brews", batch_id=batch_id)
            before = read["result"]["hop_refinement"]
            self.assertEqual(before["reason"], "no_control")
            self.assertEqual(before["rows"][0]["grams"], 31.5)
            worker.assert_not_called()
        original = await calculate(revision)
        self.assertEqual(original["basis"]["post_boil_l"], 28)
        self.assertEqual(original["basis"]["evaporation_l"], 3.5)
        self.assertEqual(original["basis"]["post_boil_ph"], 5.25)
        self.assertEqual(original["target_ibu_42"], 12)
        self.assertEqual(original["current"]["status"], "available")
        self.assertNotIn("proposal_id", original)
        sample = await self._execute_brew(
            batch_id,
            "measure_sample",
            expected_revision=revision,
            confirm_skips=False,
            values={"ph": 5.5},
        )
        self.assertTrue(sample["success"], sample)
        after = await calculate(revision + 1)
        light = sample["result"]["state"]["hop_refinement"]
        self.assertEqual(light["basis"], after["basis"])
        self.assertNotIn("reason", light)
        self.assertEqual(after["basis"]["post_boil_ph"], 5.4)
        self.assertIn("ph_id", after["basis"])
        self.assertEqual(after["current_grams"], [31.5])
        self.assertNotEqual(after["current"], original["current"])
        current = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(current.revision, revision + 1)
        self.assertNotIn("hop_correction", current.payload)

    async def test_poststart_recalculates_from_start_with_latest_current_doses(self):
        storage, batch_id, revision = await self._started_refinement()
        from tests.test_hop_refinement import _direct

        def configure(store):
            before = store.read("batch", batch_id)
            batch = deepcopy(before.payload)
            beer = batch["brew"]["recipe"]["beerjson"]
            plan = batch["hop_plan"]
            conditions = plan["basis"]["conditions"]
            conditions.pop("expected_kettle_residual_volume")
            batch["clarifications"].pop("expected_kettle_residual_volume")
            conditions["chiller_type"] = "immersion"
            batch["clarifications"]["chiller_type"] = "immersion"
            beer["original_gravity"]["value"] = 1.06
            beer["boil"]["pre_boil_size"]["value"] = 29
            beer["batch_size"]["value"] = 25
            row = plan["additions"][0]
            row["grams"] = 4
            pack = plan["packages"][row["package_id"]]
            pack["passport"]["facts"]["declared_aa_pct"] = 0.01
            pack["aging"]["factor"] = 0.8
            pack["aging"]["ba"]["base"] = 0
            pack["aging"]["loss"]["base"] = 0.35
            fixed_id = str(uuid4())
            fixed = deepcopy(pack)
            fixed["passport"]["id"] = fixed_id
            fixed["aging"]["factor"] = 0.75
            plan["packages"][fixed_id] = fixed
            plan["additions"].append(
                {
                    **row,
                    "recipe_addition_index": 1,
                    "in_correction_group": False,
                    "grams": 2,
                    "package_id": fixed_id,
                }
            )
            hops = beer["ingredients"]["hop_additions"]
            late = deepcopy(hops[0])
            late["timing"]["time"]["value"] = 30
            hops.append(late)
            plan["basis"]["additions"] = deepcopy(hops)
            plan["forecast"]["baseline_ibu"] = _direct(4, 25, 1.06, 5.25).ibu_42
            return self._write_refinement_fixture(store, before, batch)

        revision = await storage.async_run(configure)
        sample = await self._execute_brew(
            batch_id,
            "measure_sample",
            expected_revision=revision,
            confirm_skips=False,
            values={"ph": 5.36},
        )
        self.assertTrue(sample["success"], sample)

        async def command(name, rev, **fields):
            response = await self._command(
                name,
                namespace="brews",
                batch_id=batch_id,
                expected_revision=rev,
                **fields,
            )
            self.assertTrue(response["success"], response)
            return response["result"]

        from custom_components.brewery.domain.calculations import hop_recommendation

        with patch.object(
            hop_recommendation,
            "find_closest_hop_scale",
            wraps=hop_recommendation.find_closest_hop_scale,
        ) as search:
            first = await command("calculate_hop_refinement", revision + 1)
            applied = await command(
                "apply_hop_refinement", revision + 1, proposal_id=first["proposal_id"]
            )
            self.assertEqual(applied["outcome"], "applied")
            second = await command("calculate_hop_refinement", revision + 2)
        self.assertNotEqual(first["proposed_grams"], first["current_grams"])
        self.assertEqual(second["current_grams"], first["proposed_grams"])
        self.assertEqual(second["proposed_grams"], first["proposed_grams"])
        self.assertEqual(second["target_ibu_42"], first["target_ibu_42"])
        self.assertEqual(second["current_grams"][1], 2)
        self.assertEqual(search.call_count, 2)
        for call in search.call_args_list:
            self.assertEqual(call.kwargs["anchor"], 1)
            self.assertEqual(tuple(row.grams for row in call.args[1]), (4, 2))
        current = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(current.revision, revision + 2)

    async def test_poststart_proposal_rejects_late_fact_and_previous_session(self):
        storage, batch_id, revision = await self._started_refinement()

        async def command(name, rev, **fields):
            return await self._command(
                name,
                namespace="brews",
                batch_id=batch_id,
                expected_revision=rev,
                **fields,
            )

        with patch.object(
            websocket.hop_refinement,
            "calculate_refinement",
            side_effect=self._refinement_proposal,
        ):
            proposal = await command("calculate_hop_refinement", revision)
            self.assertTrue(proposal["success"], proposal)
            sample = await self._execute_brew(
                batch_id,
                "measure_sample",
                expected_revision=revision,
                confirm_skips=False,
                values={"ph": 5.5},
            )
            self.assertTrue(sample["success"], sample)
            stale = await command(
                "apply_hop_refinement", revision, proposal_id="explicit-result"
            )
            self.assertEqual(stale["result"]["outcome"], "revision_conflict")
            self.assertEqual(stale["result"]["state"]["revision"], revision + 1)
            latest = await command("calculate_hop_refinement", revision + 1)
            self.assertTrue(latest["success"], latest)
            self.client = self._connect(admin=False)
            outside_session = await command(
                "apply_hop_refinement", revision + 1, proposal_id="explicit-result"
            )
            self.assertEqual(outside_session["error"]["code"], "hop_calculation_stale")
        current = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(current.revision, revision + 1)
        self.assertNotIn("hop_correction", current.payload)

    async def test_poststart_correction_dose_is_confirmed_and_then_locked(self):
        storage, batch_id, revision = await self._started_refinement(hop_minutes=30)

        async def command(name, rev, **fields):
            return await self._command(
                name,
                namespace="brews",
                batch_id=batch_id,
                expected_revision=rev,
                **fields,
            )

        with patch.object(
            websocket.hop_refinement,
            "calculate_refinement",
            side_effect=self._refinement_proposal,
        ):
            proposal = await command("calculate_hop_refinement", revision)
            self.assertTrue(proposal["success"], proposal)
            await self._elapse_result_pause()
            applied = await command(
                "apply_hop_refinement", revision, proposal_id="explicit-result"
            )
            self.assertEqual(applied["result"]["outcome"], "applied")
            self.assertNotIn(websocket._HOP_PROPOSAL, self.client.subscriptions)
            started = await self._execute_brew(
                batch_id,
                "start_boil",
                expected_revision=revision + 1,
                confirm_skips=True,
                values={},
            )
            self.assertEqual(started["result"]["outcome"], "applied")
            self.assertIn("deadline", started["result"]["state"]["hop_refinement"])
            pending = await command("calculate_hop_refinement", revision + 2)
            self.assertTrue(pending["success"], pending)
            with patch(
                "custom_components.brewery.documents.brew_journal.datetime"
            ) as clock:
                clock.now.return_value = datetime.now(UTC) + timedelta(minutes=31)
                missed = await command(
                    "apply_hop_refinement", revision + 2, proposal_id="explicit-result"
                )
            self.assertEqual(missed["error"]["message"], "hop_refinement_closed")
            confirmed = await self._execute_brew(
                batch_id,
                "add_hop",
                expected_revision=revision + 2,
                confirm_skips=False,
                values={"recipe_addition_index": "0"},
            )
            self.assertEqual(confirmed["result"]["outcome"], "applied")
            self.assertNotIn("hop_refinement", confirmed["result"]["state"])
            stale = await command(
                "apply_hop_refinement", revision + 2, proposal_id="explicit-result"
            )
            self.assertEqual(stale["result"]["outcome"], "revision_conflict")
            refused = await command("reset_hop_refinement", revision + 3)
            self.assertEqual(refused["error"]["message"], "hop_refinement_closed")

        current = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(current.revision, revision + 3)
        fact = current.payload["brew"]["journal"][-1]
        self.assertEqual(fact["type"], "ingredient_added")
        self.assertEqual(fact["amount"], {"unit": "g", "value": 35})
        self.assertEqual(current.payload["hop_plan"]["additions"][0]["grams"], 31.5)

    async def test_poststart_reset_and_calculation_recheck_known_missed_moment(self):
        storage, batch_id, revision = await self._started_refinement()

        async def command(name, rev, **fields):
            return await self._command(
                name,
                namespace="brews",
                batch_id=batch_id,
                expected_revision=rev,
                **fields,
            )

        def pass_moment(store):
            before = store.read("batch", batch_id)
            batch = deepcopy(before.payload)
            brew = batch["brew"]
            at = datetime.now(UTC).isoformat()
            brew["journal"].append(
                {
                    "type": "transition",
                    "id": "boil-start",
                    "stage": "pre_boil",
                    "to": "boil",
                    "occurred_at": at,
                }
            )
            return self._write_refinement_fixture(store, before, batch)

        with patch.object(
            websocket.hop_refinement,
            "calculate_refinement",
            side_effect=self._refinement_proposal,
        ):
            proposal = await command("calculate_hop_refinement", revision)
            self.assertTrue(proposal["success"], proposal)
            applied = await command(
                "apply_hop_refinement", revision, proposal_id="explicit-result"
            )
            self.assertEqual(applied["result"]["outcome"], "applied")
            newer = await storage.async_run(pass_moment)
            state = await self._command("get", namespace="brews", batch_id=batch_id)
            self.assertNotIn("hop_refinement", state["result"])
            refused = await command("reset_hop_refinement", newer)
            self.assertEqual(refused["error"]["message"], "hop_refinement_closed")
            refused_read = await command("calculate_hop_refinement", newer)
            self.assertEqual(refused_read["error"]["message"], "hop_refinement_closed")
        current = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(current.revision, newer)
        self.assertEqual(current.payload["hop_correction"]["grams"], {"0": 35})

    async def test_poststart_reset_after_deleting_the_last_control(self):
        storage, batch_id, revision = await self._started_refinement()
        sample = await self._execute_brew(
            batch_id,
            "measure_sample",
            expected_revision=revision,
            confirm_skips=False,
            values={"ph": 5.5},
        )
        self.assertTrue(sample["success"], sample)
        current = sample["result"]["state"]
        entry_id = current["journal"][0]["entries"][0]["entry"]["id"]

        async def command(name, rev, **fields):
            return await self._command(
                name,
                namespace="brews",
                batch_id=batch_id,
                expected_revision=rev,
                **fields,
            )

        with patch.object(
            websocket.hop_refinement,
            "calculate_refinement",
            side_effect=self._refinement_proposal,
        ) as worker:
            proposal = await command("calculate_hop_refinement", revision + 1)
            self.assertTrue(proposal["success"], proposal)
            applied = await command(
                "apply_hop_refinement", revision + 1, proposal_id="explicit-result"
            )
            self.assertEqual(applied["result"]["outcome"], "applied")
            deleted = await command("delete_entry", revision + 2, entry_id=entry_id)
            self.assertEqual(deleted["result"]["outcome"], "applied")
            self.assertEqual(
                deleted["result"]["state"]["hop_correction"]["grams"], {"0": 35}
            )
            light = deleted["result"]["state"]["hop_refinement"]
            self.assertEqual(light["reason"], "no_control")
            self.assertEqual(light["rows"][0]["grams"], 35)
            before = await storage.async_run(
                lambda store: store.read("batch", batch_id)
            )
            reset = await command("reset_hop_refinement", revision + 3)
            self.assertEqual(reset["result"]["outcome"], "applied")
            worker.assert_called_once()
        after = await storage.async_run(lambda store: store.read("batch", batch_id))
        expected = deepcopy(before.payload)
        del expected["hop_correction"]
        self.assertEqual(after.payload, expected)
        self.assertEqual(after.revision, before.revision + 1)

    async def test_poststart_apply_rechecks_credentials_and_proposal_at_write(self):
        storage, batch_id, revision = await self._started_refinement()
        from custom_components.brewery.documents import brew_journal

        require_window = brew_journal.require_refinement_window
        loop = asyncio.get_running_loop()
        client = self.client
        user, token, zone = (
            client.user,
            client.refresh_token_id,
            self.hass.config.time_zone,
        )

        async def calculate():
            response = await self._command(
                "calculate_hop_refinement",
                namespace="brews",
                batch_id=batch_id,
                expected_revision=revision,
            )
            self.assertTrue(response["success"], response)

        with patch.object(
            websocket.hop_refinement, "calculate_refinement", self._refinement_proposal
        ):
            for changed in ("user", "token", "zone", "superseded", "disconnect"):
                with self.subTest(changed=changed):
                    await calculate()
                    proposal = client.subscriptions[websocket._HOP_PROPOSAL]
                    entered, release = asyncio.Event(), Event()

                    def pause(brew, observed_at, entered=entered, release=release):
                        loop.call_soon_threadsafe(entered.set)
                        if not release.wait(5):
                            raise AssertionError("Write was not released")
                        return require_window(brew, observed_at)

                    with patch.object(brew_journal, "require_refinement_window", pause):
                        pending = asyncio.create_task(
                            self._command(
                                "apply_hop_refinement",
                                namespace="brews",
                                batch_id=batch_id,
                                expected_revision=revision,
                                proposal_id=proposal.proposal_id,
                            )
                        )
                        try:
                            await asyncio.wait_for(entered.wait(), 5)
                            if changed == "user":
                                client.user = User(
                                    name="Another brewer",
                                    perm_lookup=None,
                                    is_active=True,
                                )
                            elif changed == "token":
                                client.refresh_token_id = str(uuid4())
                            elif changed == "zone":
                                self.hass.config.time_zone = (
                                    "Europe/Riga" if zone != "Europe/Riga" else "UTC"
                                )
                            elif changed == "superseded":
                                client.subscriptions[websocket._HOP_PROPOSAL] = replace(
                                    proposal
                                )
                            else:
                                proposal()
                        finally:
                            release.set()
                        response = await pending
                    client.user, client.refresh_token_id, self.hass.config.time_zone = (
                        user,
                        token,
                        zone,
                    )
                    self.assertEqual(response["error"]["code"], "hop_calculation_stale")
                    current = await storage.async_run(
                        lambda store: store.read("batch", batch_id)
                    )
                    self.assertEqual(current.revision, revision)
                    self.assertNotIn("hop_correction", current.payload)

            await calculate()
            proposal = client.subscriptions[websocket._HOP_PROPOSAL]
            self.hass.config.time_zone = (
                "Europe/Riga" if zone != "Europe/Riga" else "UTC"
            )
            try:
                stale = await self._command(
                    "apply_hop_refinement",
                    namespace="brews",
                    batch_id=batch_id,
                    expected_revision=revision,
                    proposal_id=proposal.proposal_id,
                )
            finally:
                self.hass.config.time_zone = zone
            self.assertEqual(stale["error"]["code"], "hop_calculation_stale")
            unchanged = await self._command(
                "apply_hop_refinement",
                namespace="brews",
                batch_id=batch_id,
                expected_revision=revision,
                proposal_id=proposal.proposal_id,
            )
            self.assertEqual(unchanged["result"]["outcome"], "applied")
            self.assertEqual(unchanged["result"]["state"]["revision"], revision + 1)

    async def test_prestart_and_poststart_share_worker_after_timeout(self):
        prestart, _ = await self._draft()
        storage, batch_id, revision = await self._started_refinement()
        preview = await self._batch_command("preview_hop_calculation", **prestart)
        self.assertTrue(preview["success"], preview)
        key = websocket._HOP_CONFIRMATION_SESSION
        ticket = self.client.subscriptions[key]
        loop = asyncio.get_running_loop()
        timeout_at = asyncio.timeout_at

        def poststart():
            return self._command(
                "calculate_hop_refinement",
                namespace="brews",
                batch_id=batch_id,
                expected_revision=revision,
            )

        for command, poststart_first in (
            ("search_hop_calculation", True),
            ("search_hop_calculation", False),
            ("range_hop_calculation", True),
            ("range_hop_calculation", False),
        ):
            with self.subTest(command=command, poststart_first=poststart_first):

                def prestart_command(command=command):
                    return self._batch_command(command, **prestart)

                first, second = (
                    (poststart, prestart_command)
                    if poststart_first
                    else (prestart_command, poststart)
                )
                entered, release = asyncio.Event(), Event()
                deadlines = []

                def capture(when, deadlines=deadlines):
                    self.assertAlmostEqual(when - loop.time(), 15, delta=0.25)
                    deadline = timeout_at(when)
                    deadlines.append(deadline)
                    return deadline

                def worker(*args, entered=entered, release=release, **kwargs):
                    loop.call_soon_threadsafe(entered.set)
                    if not release.wait(5):
                        raise AssertionError("Search was not released")
                    return (
                        self._refinement_proposal(args[0])
                        if len(args) == 1
                        else calculate_hop_draft(*args, **kwargs)
                    )

                with (
                    patch.object(websocket.asyncio, "timeout_at", capture),
                    patch.object(
                        websocket, "calculate_hop_draft", side_effect=worker
                    ) as pre,
                    patch.object(
                        websocket.hop_refinement,
                        "calculate_refinement",
                        side_effect=worker,
                    ) as post,
                ):
                    pending = asyncio.create_task(first())
                    try:
                        await asyncio.wait_for(entered.wait(), 5)
                        live = self.hass.data[websocket._HOP_SEARCH]
                        deadlines[0].reschedule(loop.time() - 1)
                        self.assertEqual(
                            (await pending)["error"]["code"], "hop_calculation_timeout"
                        )
                        self.assertIs(self.client.subscriptions[key], ticket)
                        self.assertFalse(live.done())
                        self.assertEqual(
                            (await second())["error"]["code"], "hop_calculation_busy"
                        )
                        self.assertEqual(pre.call_count + post.call_count, 1)
                    finally:
                        release.set()
                    await live
                self.assertNotIn(websocket._HOP_SEARCH, self.hass.data)
                self.assertNotIn(websocket._HOP_PROPOSAL, self.client.subscriptions)
                self.assertIs(self.client.subscriptions[key], ticket)
                self.assertTrue(ticket.is_current())
        saved = await self._batch_command(
            "save_hop_plan",
            **prestart,
            confirmation_id=preview["result"]["confirmation_id"],
        )
        self.assertTrue(saved["success"], saved)
        current = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(current.revision, revision)

    async def test_poststart_lost_ack_is_resolved_by_readback_without_a_write(self):
        storage, batch_id, revision = await self._started_refinement()
        with patch.object(
            websocket.hop_refinement,
            "calculate_refinement",
            side_effect=self._refinement_proposal,
        ):
            calculated = await self._command(
                "calculate_hop_refinement",
                namespace="brews",
                batch_id=batch_id,
                expected_revision=revision,
            )
        self.assertTrue(calculated["success"], calculated)
        original_client = self.client
        original_replies = self.replies
        original_run = storage.async_run
        committed = asyncio.Event()
        release = asyncio.Event()

        async def hold_response(operation):
            result = await original_run(operation)
            if result.get("outcome") == "applied":
                committed.set()
                await release.wait()
            return result

        with patch.object(storage, "async_run", hold_response):
            original_client.async_handle(
                {
                    "id": original_client.last_id + 1,
                    "type": "brewery/brews/apply_hop_refinement",
                    "batch_id": batch_id,
                    "expected_revision": revision,
                    "proposal_id": "explicit-result",
                }
            )
            try:
                await asyncio.wait_for(committed.wait(), 3)
                original_client.async_handle_close()
                self.client = self._connect(admin=False)
                current = await self._command(
                    "get", namespace="brews", batch_id=batch_id
                )
                self.assertEqual(current["result"]["revision"], revision + 1)
                self.assertEqual(
                    current["result"]["hop_correction"]["proposal_id"],
                    "explicit-result",
                )
            finally:
                release.set()
            await self.hass.async_block_till_done()
        self.assertTrue(original_replies.empty())

    async def test_preview_and_search_are_read_only_and_save_never_searches(self):
        request, _ = await self._draft(scaled=True)
        self.client = self._connect(admin=False)
        storage = self.hass.data[websocket.STORAGE]

        async def read():
            return await storage.async_run(
                lambda store: store.read("batch", request["batch_id"])
            )

        before = await read()
        preview = await self._batch_command("preview_hop_calculation", **request)
        self.assertTrue(preview["success"], preview)
        self.assertEqual(preview["result"]["target"]["status"], "available")
        self.assertEqual(preview["result"]["current"]["status"], "available")
        self.assertNotIn("label", preview["result"])
        self.assertNotIn("recommendation", preview["result"])
        self.assertEqual(preview["result"]["draft"]["basis"]["scale"], 2)
        package = next(iter(preview["result"]["draft"]["packages"].values()))
        aging = package["aging"]
        self.assertEqual(
            package["passport"]["facts"]["purchased"]["value"], "2026-07-07"
        )
        self.assertEqual(aging["purchase"], "2026-07-07")
        self.assertGreater(aging["factor"], 0)
        self.assertLess(aging["factor"], 1)
        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=25,
            evaporation_l_hour=3,
            method=CoolingMethod.PLATE,
            event_minutes=(0,),
        )
        kinetics = prepare_hot_kinetics(profile)
        for key, grams, alpha, retention in (
            ("target", 20, 0.06, 1),
            ("original", 20, 0.05, aging["factor"]),
            ("current", 31.5, 0.05, aging["factor"]),
        ):
            portion = HopPortion(
                HopUse.BOIL,
                0,
                grams,
                alpha,
                aging["ba"]["base"],
                retention,
                aging["loss"]["base"],
                HopForm.PELLET,
            )
            expected = forecast_batch(profile, kinetics, (portion,), og=1.05)
            self.assertAlmostEqual(preview["result"][key]["ibu_42"], expected.ibu_42)
        self.assertNotEqual(preview["result"]["original"], preview["result"]["target"])
        self.assertNotEqual(preview["result"]["original"], preview["result"]["current"])
        with patch(
            "custom_components.brewery.adapters.hop_calculation._SEARCH_EVALUATIONS", 0
        ):
            search = await self._batch_command("search_hop_calculation", **request)
        self.assertTrue(search["success"], search)
        self.assertEqual(search["result"]["label"]["status"], "budget")
        self.assertEqual(
            search["result"]["recommendation"],
            {"status": "unavailable", "reason": "budget"},
        )
        for key in ("target", "original", "current"):
            self.assertEqual(search["result"][key], preview["result"][key])
        with patch(
            "custom_components.brewery.adapters.hop_calculation._SEARCH_EVALUATIONS", 12
        ):
            comparable = await self._batch_command("search_hop_calculation", **request)
        self.assertTrue(comparable["success"], comparable)
        comparison_id = comparable["result"]["comparison_id"]
        subscriptions = self.client.subscriptions
        key = websocket._HOP_CONFIRMATION_SESSION
        previous = subscriptions[key]
        keys = set(subscriptions)
        await self._elapse_result_pause()
        with patch(
            "custom_components.brewery.adapters.hop_calculation._SEARCH_EVALUATIONS", 4
        ):
            expanded = await self._batch_command(
                "range_hop_calculation", **request, comparison_id=comparison_id
            )
        self.assertTrue(expanded["success"], expanded)
        self.assertIn("label", expanded["result"]["scenario_ranges"])
        self.assertEqual(set(subscriptions), keys)
        self.assertIsNot(subscriptions[key], previous)
        self.assertFalse(previous.is_current())
        stale = await self._batch_command(
            "range_hop_calculation", **request, comparison_id=comparison_id
        )
        self.assertEqual(stale["error"]["code"], "hop_confirmation_stale")
        self.assertEqual(await read(), before)
        with patch.object(websocket, "calculate_hop_draft", side_effect=AssertionError):
            save = await self._batch_command("save_hop_plan", **request)
        self.assertTrue(save["success"], save)
        plan = save["result"]["batch"]["hop_plan"]
        self.assertEqual(plan["unavailable_reason"], "manual_plan")
        self.assertEqual(next(iter(plan["packages"].values())), package)
        self.assertNotIn("forecast", plan)
        stale = await self._batch_command("preview_hop_calculation", **request)
        self.assertEqual(stale["error"]["code"], "planning_conflict")

    async def test_scenario_range_is_explicit_partial_and_bound_to_the_saved_doses(
        self,
    ):
        request, _ = await self._draft(pre_boil_l=31.5)
        self.client = self._connect(admin=False)
        preview = await self._batch_command("preview_hop_calculation", **request)
        self.assertTrue(preview["success"], preview)
        self.assertNotIn("scenario_ranges", preview["result"])
        with patch(
            "custom_components.brewery.adapters.hop_calculation._KINETIC_WORK", 0
        ):
            refused = await self._batch_command("range_hop_calculation", **request)
        replaced = await self._batch_command(
            "save_hop_plan",
            **request,
            confirmation_id=preview["result"]["confirmation_id"],
        )
        self.assertEqual(replaced["error"]["code"], "hop_confirmation_stale")
        with patch(
            "custom_components.brewery.adapters.hop_calculation._SEARCH_EVALUATIONS", 4
        ):
            expanded = await self._batch_command("range_hop_calculation", **request)
        self.assertTrue(expanded["success"], expanded)
        result = expanded["result"]
        scenarios = result["scenario_ranges"]
        self.assertEqual(result["current"], preview["result"]["current"])
        current = scenarios["current"]
        self.assertEqual(current["reason"], "budget")
        bounds = current["bounds"]
        self.assertLess(bounds["lower_ibu"], bounds["upper_ibu"])
        covered, total = map(int, current["coverage"].split("/"))
        self.assertGreater(covered, 1)
        self.assertGreater(total, covered)
        self.assertEqual(result["original"], preview["result"]["original"])
        self.assertEqual(scenarios["original"]["coverage"], f"1/{total}")
        self.assertEqual(
            scenarios["original"]["bounds"]["lower_ibu"], result["original"]["ibu_42"]
        )
        self.assertTrue(refused["success"], refused)
        self.assertEqual(
            refused["result"]["scenario_ranges"]["current"],
            {"coverage": f"0/{total}", "reason": "budget"},
        )

        await self._elapse_result_pause()

        confirmation = {"confirmation_id": result["confirmation_id"]}
        changed = {**request, "additions": [{**request["additions"][0], "grams": 32}]}
        with patch.object(websocket, "calculate_hop_draft", side_effect=AssertionError):
            mismatch = await self._batch_command(
                "save_hop_plan", **changed, **confirmation
            )
            self.assertEqual(mismatch["error"]["code"], "hop_confirmation_stale")
            saved = await self._batch_command(
                "save_hop_plan", **request, **confirmation
            )
        self.assertTrue(saved["success"], saved)
        accepted = {**bounds, "reason": current["reason"]}
        self.assertEqual(
            saved["result"]["batch"]["hop_plan"]["forecast"]["range"], accepted
        )
        with patch.object(websocket, "calculate_hop_draft", side_effect=AssertionError):
            overview = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(overview["result"]["effective_hop_range"], accepted)
        self.assertEqual(overview["result"]["batch"], saved["result"]["batch"])

    async def test_confirmed_range_readback_distinguishes_unavailable_and_absent(self):
        for command, covered, total, expected in (
            (
                "calculate_current_hop_range",
                9,
                9,
                {"lower_ibu": 0.0, "upper_ibu": 23.123456, "coverage": "9/9"},
            ),
            (
                "calculate_current_hop_range",
                0,
                9,
                {"coverage": "0/9", "reason": "budget"},
            ),
            (
                "calculate_current_hop_range",
                2,
                None,
                {"coverage": "2/?", "reason": "budget"},
            ),
            ("preview_hop_calculation", 0, None, None),
        ):
            with self.subTest(command=command, covered=covered, total=total):
                request, _ = await self._draft(pre_boil_l=31.5)
                # Isolate the scenario result while keeping the real base, ticket and WS path.
                lower = expected.get("lower_ibu") if expected else None
                upper = expected.get("upper_ibu") if expected else None
                incomplete = RangeIncomplete.BUDGET if lower is None else None
                preview = await self._batch_command(
                    "preview_hop_calculation", **request
                )
                self.assertTrue(preview["success"], preview)
                result = preview["result"]
                range_fields = {}
                actual = None
                if command == "calculate_current_hop_range":
                    with patch.object(
                        hop_calculation,
                        "forecast_ibu_range",
                        return_value=IbuRange(
                            RangeIncomplete.BUDGET,
                            lower,
                            upper,
                            covered,
                            total,
                            incomplete,
                        ),
                    ):
                        ranged = await self._batch_command(
                            command,
                            preview_id=result["confirmation_id"],
                            request_id="range",
                        )
                    self.assertTrue(ranged["success"], ranged)
                    actual = ranged["result"]["current"]
                    range_fields["range_id"] = ranged["result"]["range_id"]
                scenario = (
                    {"bounds": expected, "coverage": expected["coverage"]}
                    if expected is not None and lower is not None
                    else expected
                )
                self.assertEqual(actual, scenario)
                with patch.object(
                    websocket, "calculate_hop_draft", side_effect=AssertionError
                ):
                    saved = await self._batch_command(
                        "save_hop_plan",
                        **request,
                        confirmation_id=result["confirmation_id"],
                        **range_fields,
                    )
                    readback = await self._batch_command(
                        "get", batch_id=request["batch_id"]
                    )
                self.assertTrue(saved["success"], saved)
                self.assertTrue(readback["success"], readback)
                projection = readback["result"]
                self.assertEqual(projection["batch"], saved["result"]["batch"])
                forecast = projection["batch"]["hop_plan"]["forecast"]
                self.assertEqual(forecast["baseline_ibu"], result["current"]["ibu_42"])
                self.assertEqual(forecast.get("range"), expected)
                self.assertEqual(projection.get("effective_hop_range"), expected)

    async def test_kinetic_refusal_keeps_unknown_aging_coverage_unknown(self):
        request, _ = await self._draft(known_aging=False)
        with patch(
            "custom_components.brewery.adapters.hop_calculation._KINETIC_WORK", 0
        ):
            response = await self._batch_command("range_hop_calculation", **request)
        self.assertTrue(response["success"], response)
        for key in ("current", "original"):
            self.assertEqual(
                response["result"]["scenario_ranges"][key],
                {"coverage": "0/?", "reason": "budget"},
            )

    async def test_preview_without_packages_explains_range_and_allows_manual_save(self):
        request, _ = await self._draft(pre_boil_l=31.5)
        request["package_revisions"] = {}
        for row in request["additions"]:
            row.pop("package_id", None)
        with patch.object(
            hop_calculation, "forecast_ibu_range", side_effect=AssertionError
        ):
            preview = await self._batch_command("preview_hop_calculation", **request)
        self.assertTrue(preview["success"], preview)
        result = preview["result"]
        self.assertNotIn("confirmation_id", result)
        self.assertEqual(result["current"]["status"], "missing_input")
        self.assertEqual(
            result["scenario_ranges"]["current"],
            {"coverage": "0/?", "reason": "missing_input"},
        )
        saved = await self._batch_command("save_hop_plan", **request)
        self.assertTrue(saved["success"], saved)
        readback = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(readback["result"]["batch"], saved["result"]["batch"])
        self.assertNotIn("forecast", saved["result"]["batch"]["hop_plan"])

    async def test_current_only_range_preserves_preview_and_current_scenarios(self):
        from custom_components.brewery.domain.calculations import smph_range

        engine = smph_range.forecast_batch
        evaluate_range = hop_calculation.forecast_ibu_range

        def observe(groups, *args, **kwargs):
            scenarios = set()
            groups.append(scenarios)

            def forecast(profile, kinetics, rows, **options):
                scenarios.add(tuple(rows))
                return engine(profile, kinetics, rows, **options)

            with patch.object(smph_range, "forecast_batch", side_effect=forecast):
                return evaluate_range(*args, **kwargs)

        for budget in (100, 4):
            request, _ = await self._draft(pre_boil_l=31.5)
            with (
                self.subTest(budget=budget),
                patch.object(hop_calculation, "_SEARCH_EVALUATIONS", budget),
            ):
                old_groups = []
                new_groups = []
                with patch.object(
                    hop_calculation,
                    "forecast_ibu_range",
                    side_effect=partial(observe, old_groups),
                ):
                    legacy = await self._batch_command(
                        "range_hop_calculation", **request
                    )
                preview = await self._batch_command(
                    "preview_hop_calculation", **request
                )
                self.assertTrue(preview["success"], preview)
                with patch.object(
                    hop_calculation,
                    "forecast_ibu_range",
                    side_effect=partial(observe, new_groups),
                ) as evaluate:
                    current = await self._batch_command(
                        "calculate_current_hop_range",
                        preview_id=preview["result"]["confirmation_id"],
                        request_id="compare",
                    )
                self.assertTrue(legacy["success"], legacy)
                self.assertTrue(current["success"], current)
                evaluate.assert_called_once()
                self.assertTrue(old_groups[0])
                self.assertLessEqual(old_groups[0], new_groups[0])
                if budget == 100:
                    self.assertEqual(old_groups[0], new_groups[0])
                old = legacy["result"]["scenario_ranges"]["current"]
                new = current["result"]["current"]
                self.assertEqual(
                    new["coverage"].split("/")[1], old["coverage"].split("/")[1]
                )
                if budget == 100:
                    self.assertEqual(new, old)
                    self.assertNotIn("reason", new)
                else:
                    self.assertEqual(old["reason"], "budget")
                    self.assertGreaterEqual(
                        int(new["coverage"].split("/")[0]),
                        int(old["coverage"].split("/")[0]),
                    )
                    self.assertLessEqual(
                        new["bounds"]["lower_ibu"], old["bounds"]["lower_ibu"]
                    )
                    self.assertGreaterEqual(
                        new["bounds"]["upper_ibu"], old["bounds"]["upper_ibu"]
                    )

                covered, total = map(int, new["coverage"].split("/"))
                self.assertEqual(
                    new.get("reason"), "budget" if covered < total else None
                )
                expected = {**new["bounds"]}
                if "reason" in new:
                    expected["reason"] = new["reason"]
                saved = await self._batch_command(
                    "save_hop_plan",
                    **request,
                    confirmation_id=preview["result"]["confirmation_id"],
                    range_id=current["result"]["range_id"],
                )
                self.assertTrue(saved["success"], saved)
                got = await self._batch_command("get", batch_id=request["batch_id"])
                self.assertEqual(got["result"]["batch"], saved["result"]["batch"])
                self.assertEqual(got["result"]["effective_hop_range"], expected)

    async def test_current_range_unknown_aging_and_zero_dose(self):
        for grams in (20, 0):
            with self.subTest(grams=grams):
                request, _ = await self._draft(known_aging=grams == 0)
                request["additions"][0]["grams"] = grams
                preview = await self._batch_command(
                    "preview_hop_calculation", **request
                )
                base = preview["result"]
                ranged = await self._batch_command(
                    "calculate_current_hop_range",
                    preview_id=base["confirmation_id"],
                    request_id="unknown-aging",
                )
                self.assertTrue(ranged["success"], ranged)
                result = ranged["result"]
                if grams:
                    self.assertEqual(
                        result["current"],
                        {"coverage": "0/?", "reason": "missing_input"},
                    )
                    self.assertNotIn("range_id", result)
                else:
                    self.assertEqual(result["current"]["coverage"], "1/1")
                    self.assertNotIn("reason", result["current"])
                saved = await self._batch_command(
                    "save_hop_plan",
                    **request,
                    confirmation_id=base["confirmation_id"],
                    **({"range_id": result["range_id"]} if not grams else {}),
                )
                self.assertTrue(saved["success"], saved)
                got = await self._batch_command("get", batch_id=request["batch_id"])
                self.assertEqual(got["result"]["batch"], saved["result"]["batch"])
                self.assertEqual(
                    got["result"].get("effective_hop_range"),
                    result["current"].get("bounds"),
                )

    async def test_current_range_save_selects_exact_result_and_rejects_foreign_ids(
        self,
    ):
        request, _ = await self._draft(pre_boil_l=31.5)
        preview = await self._batch_command("preview_hop_calculation", **request)
        token = preview["result"]["confirmation_id"]
        primary, replies = self.client, self.replies
        query = {"preview_id": token, "request_id": "first"}
        self.client = self._connect(admin=False)
        foreign = await self._batch_command("calculate_current_hop_range", **query)
        self.assertEqual(foreign["error"]["code"], "hop_confirmation_stale")
        self.client, self.replies = primary, replies

        refreshed = await self._batch_command("preview_hop_calculation", **request)
        expired = await self._batch_command("calculate_current_hop_range", **query)
        self.assertEqual(expired["error"]["code"], "hop_confirmation_stale")
        token = refreshed["result"]["confirmation_id"]
        query["preview_id"] = token

        first = await self._batch_command("calculate_current_hop_range", **query)
        self.assertTrue(first["success"], first)
        second = await self._batch_command(
            "calculate_current_hop_range", **{**query, "request_id": "second"}
        )
        self.assertTrue(second["success"], second)
        self.assertNotEqual(first["result"]["range_id"], second["result"]["range_id"])
        stale = await self._batch_command(
            "save_hop_plan",
            **request,
            confirmation_id=token,
            range_id=first["result"]["range_id"],
        )
        self.assertEqual(stale["error"]["code"], "hop_confirmation_stale")
        saved = await self._batch_command(
            "save_hop_plan",
            **request,
            confirmation_id=token,
            range_id=second["result"]["range_id"],
        )
        self.assertTrue(saved["success"], saved)
        got = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(got["result"]["batch"], saved["result"]["batch"])
        plan = saved["result"]["batch"]["hop_plan"]
        self.assertEqual(saved["result"]["revision"], request["expected_revision"] + 1)
        self.assertEqual(
            plan["forecast"]["range"], second["result"]["current"]["bounds"]
        )
        self.assertEqual(plan["target_ibu"], preview["result"]["target"]["ibu_42"])

    async def test_save_and_preview_do_not_wait_for_held_current_range(self):
        request, _ = await self._draft(pre_boil_l=31.5)
        preview = await self._batch_command("preview_hop_calculation", **request)
        token = preview["result"]["confirmation_id"]
        loop = asyncio.get_running_loop()
        entered, release = asyncio.Event(), Event()

        def held(draft, search, **kwargs):
            if checkpoint := kwargs.get("checkpoint"):
                loop.call_soon_threadsafe(entered.set)
                if not release.wait(5):
                    raise AssertionError("Range was not released")
                checkpoint()
            return calculate_hop_draft(draft, search, **kwargs)

        with patch.object(websocket, "calculate_hop_draft", side_effect=held):
            msg_id = self.client.last_id + 1
            self.client.async_handle(
                {
                    "id": msg_id,
                    "type": "brewery/batches/calculate_current_hop_range",
                    "preview_id": token,
                    "request_id": "held",
                }
            )
            try:
                await asyncio.wait_for(entered.wait(), 5)
                live = self.hass.data[websocket._HOP_RANGE_WORKER]
                fresh = await self._batch_command("preview_hop_calculation", **request)
                self.assertTrue(fresh["success"], fresh)
                saved = await self._batch_command(
                    "save_hop_plan",
                    **request,
                    confirmation_id=fresh["result"]["confirmation_id"],
                )
                self.assertTrue(saved["success"], saved)
                self.assertNotIn(
                    "range", saved["result"]["batch"]["hop_plan"]["forecast"]
                )
                self.assertFalse(live.job.done())
                self.assertTrue(live.stop.is_set())
            finally:
                release.set()
            late = await receive(self.replies)
            self.assertEqual(late["id"], msg_id)
            self.assertEqual(late["error"]["code"], "hop_calculation_stale")
        got = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(got["result"]["revision"], request["expected_revision"] + 1)
        self.assertEqual(got["result"]["batch"], saved["result"]["batch"])

    async def test_current_range_cancel_requires_exact_request_and_keeps_base(self):
        request, _ = await self._draft(pre_boil_l=31.5)
        preview = await self._batch_command("preview_hop_calculation", **request)
        token = preview["result"]["confirmation_id"]
        loop = asyncio.get_running_loop()
        entered, release = asyncio.Event(), Event()

        def held(draft, search, **kwargs):
            if checkpoint := kwargs.get("checkpoint"):
                loop.call_soon_threadsafe(entered.set)
                if not release.wait(5):
                    raise AssertionError("Range was not released")
                checkpoint()
            return calculate_hop_draft(draft, search, **kwargs)

        with patch.object(websocket, "calculate_hop_draft", side_effect=held):
            msg_id = self.client.last_id + 1
            query = {"preview_id": token, "request_id": "pending"}
            self.client.async_handle(
                {
                    "id": msg_id,
                    "type": "brewery/batches/calculate_current_hop_range",
                    **query,
                }
            )
            try:
                await asyncio.wait_for(entered.wait(), 5)
                live = self.hass.data[websocket._HOP_RANGE_WORKER]
                other = await self._batch_command(
                    "cancel_hop_range", **{**query, "request_id": "other"}
                )
                self.assertTrue(other["success"], other)
                self.assertFalse(live.stop.is_set())
                cancelled = await self._batch_command("cancel_hop_range", **query)
                self.assertTrue(cancelled["success"], cancelled)
                self.assertTrue(live.stop.is_set())
                self.assertFalse(live.job.done())
            finally:
                release.set()
            late = await receive(self.replies)
            self.assertEqual(late["id"], msg_id)
            self.assertEqual(late["error"]["code"], "hop_calculation_stale")
            self.assertTrue(live.job.done())
        saved = await self._batch_command(
            "save_hop_plan", **request, confirmation_id=token
        )
        self.assertTrue(saved["success"], saved)
        self.assertNotIn("range", saved["result"]["batch"]["hop_plan"]["forecast"])

    async def test_current_range_timeout_keeps_worker_slot_until_exit(self):
        request, _ = await self._draft(pre_boil_l=31.5)
        preview = await self._batch_command("preview_hop_calculation", **request)
        token = preview["result"]["confirmation_id"]
        loop = asyncio.get_running_loop()
        entered, release = asyncio.Event(), Event()
        timeout = asyncio.timeout
        deadlines = []

        def capture(delay):
            deadline = timeout(delay)
            deadlines.append(deadline)
            return deadline

        def held(draft, search, **kwargs):
            loop.call_soon_threadsafe(entered.set)
            if not release.wait(5):
                raise AssertionError("Range was not released")
            kwargs["checkpoint"]()
            return calculate_hop_draft(draft, search, **kwargs)

        with (
            patch.object(websocket.asyncio, "timeout", capture),
            patch.object(websocket, "calculate_hop_draft", side_effect=held),
        ):
            pending = asyncio.create_task(
                self._batch_command(
                    "calculate_current_hop_range", preview_id=token, request_id="timed"
                )
            )
            try:
                await asyncio.wait_for(entered.wait(), 5)
                live = self.hass.data[websocket._HOP_RANGE_WORKER]
                deadlines[0].reschedule(loop.time() - 1)
                reply = await pending
                self.assertEqual(reply["error"]["code"], "hop_calculation_timeout")
                self.assertTrue(live.stop.is_set())
                self.assertFalse(live.job.done())
                retry = await self._batch_command(
                    "calculate_current_hop_range", preview_id=token, request_id="busy"
                )
                self.assertEqual(retry["error"]["code"], "hop_calculation_busy")
            finally:
                release.set()
            with self.assertRaises(websocket.HopCalculationStaleError):
                await live.job
        ready = await self._batch_command(
            "calculate_current_hop_range", preview_id=token, request_id="retry"
        )
        self.assertTrue(ready["success"], ready)
        self.assertIn("range_id", ready["result"])

    async def test_clarification_preempts_range_across_connections_and_disconnect(self):
        request, _ = await self._draft(pre_boil_l=31.5)
        _, brew_id, revision = await self._started_refinement()
        for disconnect in (False, True):
            with self.subTest(disconnect=disconnect):
                await self._check_range_priority(request, brew_id, revision, disconnect)

    async def _check_range_priority(self, request, brew_id, revision, disconnect):
        client_b, replies_b = self.client, self.replies
        loop = asyncio.get_running_loop()
        self.client = self._connect(admin=False)
        client_c, replies_c = self.client, self.replies
        other = await self._batch_command("preview_hop_calculation", **request)
        other_token = other["result"]["confirmation_id"]
        self.client = self._connect(admin=False)
        client_a, replies_a = self.client, self.replies
        preview = await self._batch_command("preview_hop_calculation", **request)
        token = preview["result"]["confirmation_id"]
        entered = asyncio.Event()
        timestamps = {}

        def slow(draft, search, **kwargs):
            if original := kwargs.get("checkpoint"):
                started_cpu = thread_time()

                def checkpoint():
                    if "started" not in timestamps:
                        timestamps["started"] = perf_counter()
                        loop.call_soon_threadsafe(entered.set)
                    original()
                    # Deliberately slow every real budget checkpoint.
                    sleep(0.005)

                kwargs["checkpoint"] = checkpoint
                try:
                    return calculate_hop_draft(draft, search, **kwargs)
                finally:
                    timestamps["exit"] = perf_counter()
                    timestamps["cpu_ms"] = 1000 * (thread_time() - started_cpu)
            return calculate_hop_draft(draft, search, **kwargs)

        def clarification(snapshot):
            timestamps["clarification"] = perf_counter()
            return calculate_refinement(snapshot)

        calculate_refinement = websocket.hop_refinement.calculate_refinement
        with (
            patch.object(websocket, "calculate_hop_draft", side_effect=slow),
            patch.object(
                websocket.hop_refinement,
                "calculate_refinement",
                side_effect=clarification,
            ),
        ):
            client_a.async_handle(
                {
                    "id": client_a.last_id + 1,
                    "type": "brewery/batches/calculate_current_hop_range",
                    "preview_id": token,
                    "request_id": "slow",
                }
            )
            await asyncio.wait_for(entered.wait(), 5)
            slot = self.hass.data[websocket._HOP_RANGE_WORKER]
            self.client, self.replies = client_c, replies_c
            duplicate = await self._batch_command(
                "calculate_current_hop_range",
                preview_id=other_token,
                request_id="duplicate",
            )
            self.assertEqual(duplicate["error"]["code"], "hop_calculation_busy")
            timestamps["priority"] = perf_counter()
            if disconnect:
                client_a.async_handle_close()
            self.client, self.replies = client_b, replies_b
            response = await self._command(
                "calculate_hop_refinement",
                namespace="brews",
                batch_id=brew_id,
                expected_revision=revision,
            )
            timestamps["reply"] = perf_counter()
            self.assertTrue(response["success"], response)
            self.assertTrue(slot.job.done())
            self.assertLessEqual(timestamps["exit"], timestamps["clarification"])
            self.assertNotIn(websocket._HOP_RANGE_WORKER, self.hass.data)
            if not disconnect:
                late = await receive(replies_a)
                self.assertEqual(late["error"]["code"], "hop_calculation_stale")
            self._logger.info(
                "Current range priority timings: %s",
                {
                    "disconnect": disconnect,
                    "range_thread_cpu_ms": round(timestamps["cpu_ms"], 2),
                    "range_worker_exit_ms": round(
                        1000 * (timestamps["exit"] - timestamps["priority"]), 2
                    ),
                    "clarification_ws_ms": round(
                        1000 * (timestamps["reply"] - timestamps["priority"]), 2
                    ),
                },
            )

    async def test_range_base_uses_positive_portions_and_preserves_partial_snapshot(
        self,
    ):
        request, _ = await self._draft(pre_boil_l=31.5)
        reference = await self._batch_command("range_hop_calculation", **request)
        self.assertTrue(reference["success"], reference)
        request, _ = await self._draft(pre_boil_l=31.5, extra_hop=True)
        [first] = request["additions"]
        extra = {
            "recipe_addition_index": 1,
            "grams": 0,
            "variety": "C",
            "in_correction_group": False,
        }

        def with_columns(draft, search, **kwargs):
            comparison = calculate_hop_draft(draft, False)
            for key, grams in (("label", 31.5), ("aged", 20)):
                comparison[key] = {
                    "grams": [grams, 0],
                    "status": "confirmed",
                    "factor": 1,
                    "forecast": comparison["current"],
                    "scenario_forecast": comparison["current"],
                }
            return calculate_hop_draft(
                draft, search, **{**kwargs, "comparison": comparison}
            )

        for assigned, mass in ((False, 0), (True, 0), (False, 1)):
            with self.subTest(assigned=assigned, mass=mass):
                extra["grams"] = mass
                extra["variety"] = first["variety"] if assigned else "C"
                if assigned:
                    extra["package_id"] = first["package_id"]
                else:
                    extra.pop("package_id", None)
                request["additions"] = [first, extra]
                preview = await self._batch_command(
                    "preview_hop_calculation", **request
                )
                with patch.object(
                    websocket, "calculate_hop_draft", side_effect=with_columns
                ):
                    expanded = await self._batch_command(
                        "range_hop_calculation", **request
                    )
                self.assertTrue(expanded["success"], expanded)
                result = expanded["result"]
                self.assertEqual(result["current"], preview["result"]["current"])
                self.assertEqual(result["original"], preview["result"]["original"])
                for key in ("current", "original"):
                    got = result["scenario_ranges"][key]
                    if mass and key == "current":
                        self.assertEqual(
                            got, {"coverage": "0/?", "reason": "missing_input"}
                        )
                    else:
                        self.assertEqual(
                            got, reference["result"]["scenario_ranges"][key]
                        )
                ranges = result["scenario_ranges"]
                self.assertEqual(ranges["aged"], ranges["original"])
                self.assertEqual(ranges["label"]["coverage"], "9/9")
                snapshot = result["draft"]["packages"][first["package_id"]]["aging"]
                profile = build_hot_profile(
                    boil_minutes=60,
                    post_boil_l=25,
                    evaporation_l_hour=6.5,
                    method=CoolingMethod.PLATE,
                    event_minutes=(0,),
                )
                nominal = forecast_batch(
                    profile,
                    prepare_hot_kinetics(profile),
                    (
                        HopPortion(
                            HopUse.BOIL,
                            0,
                            31.5,
                            0.05,
                            snapshot["ba"]["base"],
                            1,
                            snapshot["loss"]["base"],
                            HopForm.PELLET,
                        ),
                    ),
                    og=1.05,
                )
                label = ranges["label"]["bounds"]
                self.assertLessEqual(label["lower_ibu"], nominal.ibu_42)
                self.assertGreaterEqual(label["upper_ibu"], nominal.ibu_42)
                self.assertIn("confirmation_id", result)

    async def test_partial_preview_requires_same_ha_day_snapshot_to_save(self):
        self.hass.config.time_zone = "UTC"
        request, _ = await self._draft(pre_boil_l=None)
        [package_id] = request["package_revisions"]

        async def preview(day):
            response = await self._batch_command("preview_hop_calculation", **request)
            self.assertTrue(response["success"], response)
            result = response["result"]
            self.assertEqual(result["current"]["status"], "missing_input")
            snapshot = result["draft"]["packages"][package_id]
            self.assertEqual(snapshot["evaluated_on"], day)
            return result, snapshot["aging"]["factor"]

        old, old_factor = await preview("2026-07-14")
        self.hass.config.time_zone = "Pacific/Pago_Pago"
        with patch.object(websocket, "calculate_hop_draft", side_effect=AssertionError):
            stale = await self._batch_command(
                "save_hop_plan", **request, confirmation_id=old["confirmation_id"]
            )
        self.assertEqual(stale["error"]["code"], "hop_confirmation_stale")
        unchanged = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(unchanged["result"]["revision"], request["expected_revision"])
        self.assertNotIn("hop_plan", unchanged["result"]["batch"])

        current, current_factor = await preview("2026-07-13")
        self.assertNotEqual(old_factor, current_factor)
        with patch.object(websocket, "calculate_hop_draft", side_effect=AssertionError):
            saved = await self._batch_command(
                "save_hop_plan", **request, confirmation_id=current["confirmation_id"]
            )
        self.assertTrue(saved["success"], saved)
        readback = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(saved["result"]["batch"]["hop_plan"], current["draft"])
        self.assertEqual(readback["result"]["batch"]["hop_plan"], current["draft"])
        self.assertNotIn("forecast", current["draft"])

    async def test_exact_confirmation_is_session_scoped_and_never_recalculates(self):
        request, _ = await self._draft(pre_boil_l=31.5)
        self.client = self._connect(admin=False)
        preview = await self._batch_command("preview_hop_calculation", **request)
        self.assertTrue(preview["success"], preview)
        result = preview["result"]
        confirmation = {"confirmation_id": result["confirmation_id"]}
        original_connection = self.client
        original_replies = self.replies
        self.client = self._connect(admin=False)
        wrong_session = await self._batch_command(
            "save_hop_plan", **request, **confirmation
        )
        self.assertEqual(wrong_session["error"]["code"], "hop_confirmation_stale")
        self.client = original_connection
        self.replies = original_replies

        changed = {**request, "additions": [{**request["additions"][0], "grams": 32}]}
        with patch.object(websocket, "calculate_hop_draft", side_effect=AssertionError):
            mismatched = await self._batch_command(
                "save_hop_plan", **changed, **confirmation
            )
            self.assertEqual(mismatched["error"]["code"], "hop_confirmation_stale")
            await self._elapse_result_pause()
            saved = await self._batch_command(
                "save_hop_plan", **request, **confirmation
            )
        self.assertTrue(saved["success"], saved)
        self.assertEqual(saved["result"]["revision"], request["expected_revision"] + 1)
        plan = saved["result"]["batch"]["hop_plan"]
        self.assertEqual(plan["forecast"]["baseline_ibu"], result["current"]["ibu_42"])
        self.assertEqual(plan["target_ibu"], result["target"]["ibu_42"])
        self.assertNotIn("range", plan["forecast"])
        replay = await self._batch_command("save_hop_plan", **request, **confirmation)
        self.assertEqual(replay["error"]["code"], "planning_conflict")

        batch_id = request["batch_id"]
        overview = await self._batch_command("get", batch_id=batch_id)
        self.assertTrue(overview["success"], overview)
        self.assertEqual(
            overview["result"]["effective_hop_ibu"], plan["forecast"]["baseline_ibu"]
        )

        async def export_ibu():
            response = await self._batch_command("export", batch_id=batch_id)
            self.assertTrue(response["success"], response)
            [recipe] = loads(response["result"]["document"])["beerjson"]["recipes"]
            return recipe["ibu_estimate"]

        expected_ibu = {
            "method": "Other",
            "value": {"unit": "IBUs", "value": plan["forecast"]["baseline_ibu"]},
        }
        self.assertEqual(await export_ibu(), expected_ibu)
        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=saved["result"]["revision"],
            expected_recipe_revision=request["expected_recipe_revision"],
        )
        self.assertTrue(started["success"], started)
        self.assertEqual(started["result"]["batch"]["hop_plan_at_start"], "plan")
        self.assertEqual(started["result"]["batch"]["hop_plan"], plan)
        report = await self._command("report", namespace="brews", batch_id=batch_id)
        self.assertTrue(report["success"], report)
        self.assertEqual(report["result"]["factual_ibu"]["accepted"], plan["forecast"])
        self.assertEqual(await export_ibu(), expected_ibu)

    async def test_delayed_save_rechecks_confirmation_at_cas(self):
        for change in ("user", "token", "zone", "disconnect", "replacement", None):
            with self.subTest(change=change):
                await self._check_delayed_save(change)
                self.client = self._connect(admin=True)

    async def _check_delayed_save(self, change):
        request, _ = await self._draft()
        self.client = self._connect(admin=False)
        client = self.client
        storage = self.hass.data[websocket.STORAGE]
        access = storage_access(self.hass)
        time_zone = self.hass.config.time_zone
        preview = await self._batch_command("preview_hop_calculation", **request)
        self.assertTrue(preview["success"], preview)
        ticket = client.subscriptions[websocket._HOP_CONFIRMATION_SESSION]
        waiting = asyncio.Event()
        ready_wait = access.ready.wait

        async def wait_until_ready():
            waiting.set()
            return await ready_wait()

        await access.async_pause_for_backup()
        with (
            patch.object(access.ready, "wait", wait_until_ready),
            patch.object(
                websocket, "calculate_hop_draft", side_effect=AssertionError
            ) as worker,
        ):
            pending = asyncio.create_task(
                self._batch_command(
                    "save_hop_plan",
                    **request,
                    confirmation_id=preview["result"]["confirmation_id"],
                )
            )
            try:
                await asyncio.wait_for(waiting.wait(), 5)
                self.assertTrue(ticket.is_current())
                if change == "user":
                    client.user = User(
                        name="Another brewer", perm_lookup=None, is_active=True
                    )
                elif change == "token":
                    client.refresh_token_id = uuid4().hex
                elif change == "zone":
                    self.hass.config.time_zone = (
                        "Europe/Riga" if time_zone != "Europe/Riga" else "UTC"
                    )
                elif change == "disconnect":
                    client.async_handle_close()
                    self.assertNotIn(
                        websocket._HOP_CONFIRMATION_SESSION, client.subscriptions
                    )
                    self.assertFalse(ticket.is_current())
                    # Keep a test observer for the handler's attempted reply after close.
                    client._send_message = self.replies.put_nowait
                elif change == "replacement":
                    websocket._cache_hop_confirmation(
                        self.hass,
                        client,
                        storage,
                        time_zone,
                        ticket.draft,
                        ticket.result.copy(),
                    )
            finally:
                access.resume_after_backup()
            response = await asyncio.wait_for(pending, 5)
            worker.assert_not_called()
        if change == "zone":
            self.hass.config.time_zone = time_zone
        if change is not None:
            self.assertEqual(response["error"]["code"], "hop_confirmation_stale")
        else:
            self.assertTrue(response["success"], response)
        stored = await storage.async_run(
            lambda store: store.read("batch", request["batch_id"])
        )
        self.assertEqual(
            stored.revision, request["expected_revision"] + (change is None)
        )
        self.assertEqual("hop_plan" in stored.payload, change is None)

    async def test_planned_hot_balance_requires_immersion_for_cooling_sugar(self):
        self.original["ingredients"]["fermentable_additions"].extend(
            boil_and_cooling_sugar()
        )
        request, _ = await self._draft(pre_boil_l=33, batch_l=30, hop_minutes=10)

        profile_path = (
            "custom_components.brewery.adapters.hop_calculation.build_hot_profile"
        )
        with patch(profile_path, wraps=build_hot_profile) as profile:
            plate = await self._batch_command("preview_hop_calculation", **request)
            self.assertTrue(plate["success"], plate)
            self.assertEqual(plate["result"]["current"]["status"], "missing_input")
            self.assertEqual(
                plate["result"]["missing_inputs"], ["cooling_sugar_distribution"]
            )
            profile.assert_not_called()

            changed = await self._batch_command(
                "patch_cooling",
                batch_id=request["batch_id"],
                expected_revision=request["expected_revision"],
                changes={"chiller_type": "immersion"},
            )
            self.assertTrue(changed["success"], changed)
            request["expected_revision"] = changed["result"]["revision"]
            preview = await self._batch_command("preview_hop_calculation", **request)
        self.assertTrue(preview["success"], preview)
        result = preview["result"]
        self.assertEqual(result["current"]["status"], "available")
        self.assertAlmostEqual(result["post_boil_l"], 29.37)
        self.assertAlmostEqual(result["evaporation_l"], 4.26)
        profile.assert_called_once()
        self.assertEqual(profile.call_args.kwargs["boil_additions"], ((50, 0.63),))
        self.assertEqual(profile.call_args.kwargs["cooling_start_addition_l"], 0.63)

    async def test_late_lactose_keeps_scaled_plan_forecast_range_and_confirmation(self):
        fermentables = self.original["ingredients"]["fermentable_additions"]
        fermentables.append(
            {
                **fermentables[0],
                "name": "Lactose",
                "type": "sugar",
                "amount": {"unit": "g", "value": 500},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 10}},
                "yield": {"fine_grind": {"unit": "%", "value": 100}},
            }
        )
        request, _ = await self._draft(scaled=True, pre_boil_l=28, hop_minutes=10)
        self.client = self._connect(admin=False)
        preview = await self._batch_command("preview_hop_calculation", **request)
        self.assertTrue(preview["success"], preview)
        result = preview["result"]
        self.assertAlmostEqual(result["evaporation_l"], 3.63)
        self.assertIs(result["dry_sugar_basis"], True)
        for key in ("target", "current", "original"):
            self.assertEqual(result[key]["status"], "available")

        with patch(
            "custom_components.brewery.adapters.hop_calculation._SEARCH_EVALUATIONS", 12
        ):
            search = await self._batch_command("search_hop_calculation", **request)
        self.assertTrue(search["success"], search)
        self.assertEqual(search["result"]["target"], result["target"])
        self.assertEqual(search["result"]["current"], result["current"])
        expanded = await self._batch_command("range_hop_calculation", **request)
        self.assertTrue(expanded["success"], expanded)
        bounds = expanded["result"]["scenario_ranges"]["current"]["bounds"]
        self.assertLessEqual(bounds["lower_ibu"], result["current"]["ibu_42"])
        self.assertGreaterEqual(bounds["upper_ibu"], result["current"]["ibu_42"])

        confirmation_id = expanded["result"]["confirmation_id"]
        saved = await self._batch_command(
            "save_hop_plan", **request, confirmation_id=confirmation_id
        )
        self.assertTrue(saved["success"], saved)
        read = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(
            read["result"]["batch"]["hop_plan"]["forecast"],
            saved["result"]["batch"]["hop_plan"]["forecast"],
        )

    async def test_reimported_lactose_can_be_reconfirmed_before_start(self):
        await self._legacy_lactose_plan(use_recipe_hops=False)

    async def test_reimported_legacy_lactose_can_use_recipe_hops(self):
        await self._legacy_lactose_plan(use_recipe_hops=True)

    async def _legacy_lactose_plan(self, *, use_recipe_hops):
        fermentables = self.original["ingredients"]["fermentable_additions"]
        lactose = {
            **fermentables[0],
            "name": "Lactose",
            "type": "sugar",
            "amount": {"unit": "g", "value": 500},
            "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 10}},
            "yield": {"fine_grind": {"unit": "%", "value": 100}},
        }
        fermentables.append(lactose)
        request, recipe_id = await self._draft(hop_minutes=10)
        batch_id = request["batch_id"]

        async def reimport(revision):
            result = await self._command(
                "reimport",
                recipe_id=recipe_id,
                expected_revision=revision,
                document=self._document(self.original),
                position=0,
            )
            self.assertTrue(result["success"], result)
            request["expected_recipe_revision"] = result["result"]["revision"]

        async def save():
            preview = await self._batch_command("range_hop_calculation", **request)
            self.assertTrue(preview["success"], preview)
            self.assertEqual(preview["result"]["model"], "smph-1")
            saved = await self._batch_command(
                "save_hop_plan",
                **request,
                confirmation_id=preview["result"]["confirmation_id"],
            )
            self.assertTrue(saved["success"], saved)
            request["expected_revision"] = saved["result"]["revision"]
            request["package_revisions"] = {}
            return preview["result"]["evaporation_l"], saved["result"]["batch"][
                "hop_plan"
            ]

        async def read():
            result = await self._batch_command("get", batch_id=batch_id)
            self.assertTrue(result["success"], result)
            return result["result"]

        async def assert_stale(pinned):
            with patch.object(
                websocket, "calculate_hop_draft", side_effect=AssertionError
            ):
                view = await read()
                self.assertTrue(view["hop_plan_outdated"])
                self.assertEqual(view["batch"]["hop_plan"], pinned)
                self.assertNotIn("effective_hop_ibu", view)
                self.assertNotIn("effective_hop_range", view)
                self.assertEqual(
                    view["hop_editor_rows"][0]["dose"], request["additions"][0]
                )
                exported = await self._batch_command("export", batch_id=batch_id)
                self.assertTrue(exported["success"], exported)
                beer = json.loads(exported["result"]["document"])["beerjson"][
                    "recipes"
                ][0]
                self.assertNotIn("accepted hop plan", beer.get("notes", ""))
                self.assertEqual(
                    beer["ingredients"]["hop_additions"][0]["amount"]["value"], 20
                )
                denied = await start()
                self.assertFalse(denied["success"], denied)
                self.assertEqual(denied["error"]["code"], "hop_plan_outdated")

        async def start(**choice):
            return await self._batch_command(
                "start",
                batch_id=batch_id,
                expected_revision=request["expected_revision"],
                expected_recipe_revision=request["expected_recipe_revision"],
                **choice,
            )

        evaporation, original = await save()
        self.assertAlmostEqual(evaporation, 3.315)
        self.assertIn("range", original["forecast"])
        lactose["amount"]["value"] = 1000
        await reimport(1)
        await assert_stale(original)
        evaporation, _ = await save()
        self.assertAlmostEqual(evaporation, 3.630)
        self.assertFalse((await read())["hop_plan_outdated"])

        # Simulate the old writer and remove the lactose before any updated reader.
        def persist_legacy(store):
            before = store.read("batch", batch_id)
            legacy = deepcopy(before.payload)
            legacy["hop_plan"] = deepcopy(original)
            del legacy["hop_plan"]["basis"]["conditions"]["sugar_inputs"]
            revision = self._write_refinement_fixture(store, before, legacy)
            return revision, legacy["hop_plan"]

        storage = self.hass.data[websocket.STORAGE]
        request["expected_revision"], legacy = await storage.async_run(persist_legacy)
        fermentables.pop()
        await reimport(2)
        await assert_stale(legacy)
        if use_recipe_hops:
            started = await start(use_recipe_hops=True)
            self.assertTrue(started["success"], started)
            view = await read()
            self.assertEqual(view["batch"]["hop_plan_at_start"], "recipe")
            self.assertEqual(view["batch"]["hop_plan"], legacy)
            self.assertNotIn("effective_hop_range", view)
            self.assertNotIn("effective_hop_ibu", view)
            return
        evaporation, accepted = await save()
        self.assertAlmostEqual(evaporation, 3)
        for _ in range(2):
            view = await read()
            self.assertFalse(view["hop_plan_outdated"])
            self.assertEqual(view["effective_hop_range"], accepted["forecast"]["range"])
        started = await start()
        self.assertTrue(started["success"], started)
        self.assertEqual((await read())["batch"]["hop_plan_at_start"], "plan")

    async def test_missing_prestart_inputs_are_typed_and_leave_manual_save_available(
        self,
    ):
        self.original.pop("original_gravity", None)
        self.original["boil"] = {"boil_time": {"unit": "min", "value": 60}}
        fermentables = self.original["ingredients"]["fermentable_additions"]
        fermentables.append(
            {
                **fermentables[0],
                "name": "Extract",
                "type": "extract",
                "amount": {"unit": "kg", "value": 1},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 10}},
            }
        )
        self.original["ingredients"]["hop_additions"] = [
            {
                "name": "A",
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 20},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 60}},
            }
        ]
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2026-07-14T10:00:00Z")
        request = {
            "batch_id": batch_id,
            "expected_revision": 1,
            "expected_recipe_revision": 1,
            "package_revisions": {},
            "additions": [
                {
                    "recipe_addition_index": 0,
                    "grams": 31.5,
                    "variety": "A",
                    "in_correction_group": True,
                }
            ],
        }
        response = await self._batch_command("preview_hop_calculation", **request)
        self.assertTrue(response["success"], response)
        self.assertEqual(response["result"]["current"], {"status": "missing_input"})
        self.assertEqual(
            response["result"]["missing_inputs"],
            [
                "original_gravity",
                "pre_boil_volume",
                "chiller",
                "extract_contribution",
            ],
        )
        self.assertNotIn("confirmation_id", response["result"])

        saved = await self._batch_command("save_hop_plan", **request)
        self.assertTrue(saved["success"], saved)
        self.assertNotIn("forecast", saved["result"]["batch"]["hop_plan"])
        overview = await self._batch_command("get", batch_id=batch_id)
        self.assertTrue(overview["success"], overview)
        self.assertNotIn("effective_hop_ibu", overview["result"])
        self.assertNotIn("effective_hop_range", overview["result"])

    async def test_kettle_residual_converges_on_the_preview_and_invalidates_the_plan(
        self,
    ):
        request, _ = await self._draft(pre_boil_l=31.5)
        self.client = self._connect(admin=False)
        batch_id = request["batch_id"]
        volumes = {
            "batch_id": batch_id,
            "mash_water_volume": 23,
            "sparge_water_volume": 17,
            "sparge_water_reserve_volume": 3,
        }

        async def set_volumes(**fields):
            return await self._batch_command(
                "set_water_volumes",
                **volumes,
                expected_revision=request["expected_revision"],
                **fields,
            )

        async def read():
            response = await self._batch_command("get", batch_id=batch_id)
            self.assertTrue(response["success"], response)
            return response["result"]

        self.assertEqual((await read())["planned_kettle_post_boil_l"], 25)
        for invalid in (-1, "3", True):
            with self.subTest(invalid=invalid):
                self.assertFalse(
                    (await set_volumes(expected_kettle_residual_volume=invalid))[
                        "success"
                    ]
                )
                self.assertEqual(
                    (await read())["revision"], request["expected_revision"]
                )
        saved_water = await set_volumes(expected_kettle_residual_volume=3)
        self.assertTrue(saved_water["success"], saved_water)
        request["expected_revision"] = saved_water["result"]["revision"]
        plan_view = await read()
        self.assertEqual(
            plan_view["edit_form"]["data"]["expected_kettle_residual_volume"], 3
        )
        self.assertEqual(plan_view["fermenter_target_l"], 25)
        self.assertEqual(plan_view["planned_kettle_post_boil_l"], 28)
        self.assertEqual(
            [
                plan_view["edit_form"]["data"][key]
                for key in volumes
                if key != "batch_id"
            ],
            [23, 17, 3],
        )
        with patch(
            "custom_components.brewery.adapters.hop_calculation._SEARCH_EVALUATIONS", 1
        ):
            for operation in ("preview_hop_calculation", "search_hop_calculation"):
                response = await self._batch_command(operation, **request)
                self.assertTrue(response["success"], response)
                self.assertEqual(response["result"]["post_boil_l"], 28)
                self.assertEqual(response["result"]["evaporation_l"], 3.5)
                self.assertEqual(response["result"]["current"]["status"], "available")
        saved_plan = await self._batch_command(
            "save_hop_plan",
            **request,
            confirmation_id=response["result"]["confirmation_id"],
        )
        self.assertTrue(saved_plan["success"], saved_plan)
        # Simulate a previously persisted range with no recorded reason.
        legacy_range = {
            "lower_ibu": 10.123456,
            "upper_ibu": 13.987654,
            "coverage": "3/9",
        }
        storage = self.hass.data[websocket.STORAGE]

        def persist_legacy_range(store):
            before = store.read("batch", batch_id)
            batch = deepcopy(before.payload)
            batch["hop_plan"]["forecast"]["range"] = legacy_range
            persisted = self._write_refinement_fixture(store, before, batch)
            return persisted, batch["hop_plan"]

        revision, pinned = await storage.async_run(persist_legacy_range)
        stale = await set_volumes(expected_kettle_residual_volume=1)
        self.assertEqual(stale["error"]["code"], "planning_conflict")
        request["expected_revision"] = revision

        old_client_save = await set_volumes()
        self.assertTrue(old_client_save["success"], old_client_save)
        request["expected_revision"] = old_client_save["result"]["revision"]
        self.assertEqual((await read())["planned_kettle_post_boil_l"], 28)
        self.assertFalse((await read())["hop_plan_outdated"])
        self.assertEqual(
            (await read())["effective_hop_ibu"], pinned["forecast"]["baseline_ibu"]
        )
        self.assertEqual((await read())["effective_hop_range"], legacy_range)
        for value, expected in ((1, 26), (0, 25), (None, 25)):
            changed = await set_volumes(expected_kettle_residual_volume=value)
            self.assertTrue(changed["success"], changed)
            request["expected_revision"] = changed["result"]["revision"]
            view = await read()
            self.assertTrue(view["hop_plan_outdated"])
            self.assertNotIn("effective_hop_ibu", view)
            self.assertNotIn("effective_hop_range", view)
            self.assertEqual(view["batch"]["hop_plan"], pinned)
            self.assertEqual(view["planned_kettle_post_boil_l"], expected)
            self.assertEqual(
                view["edit_form"]["data"].get("expected_kettle_residual_volume"), value
            )

        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=request["expected_revision"],
            expected_recipe_revision=1,
            use_recipe_hops=True,
        )
        self.assertTrue(started["success"], started)
        history = await read()
        self.assertEqual(history["batch"]["hop_plan_at_start"], "recipe")
        self.assertEqual(history["batch"]["hop_plan"], pinned)
        self.assertNotIn("effective_hop_range", history)
        self.assertNotIn("effective_hop_ibu", history)
        self.assertEqual(
            history["batch"]["brew"]["recipe"]["beerjson"]["ingredients"][
                "hop_additions"
            ][0]["amount"],
            {"unit": "g", "value": 20},
        )

    async def test_cancelled_a_keeps_the_worker_slot_until_exit(self):
        request_a, recipe_id = await self._draft()
        batch_b = await self._create_batch_id(recipe_id, "2026-07-15T10:00:00Z")
        request_b = {**request_a, "batch_id": batch_b, "expected_revision": 1}
        websocket_api.async_register_command(self.hass, handle_ping)
        client_a = self._connect(admin=False)
        self.client = self._connect(admin=False)
        entered = asyncio.Event()
        unblock = Event()
        started = []
        handler_tasks = []
        loop = asyncio.get_running_loop()
        calculate = websocket._async_hop_calculation

        async def capture(*args):
            handler_tasks.append(asyncio.current_task())
            return await calculate(*args)

        def worker(draft, search):
            started.append(draft.batch_id)
            if draft.batch_id == request_a["batch_id"]:
                loop.call_soon_threadsafe(entered.set)
                if not unblock.wait(10):
                    raise AssertionError("A was not released")
            return calculate_hop_draft(draft, search)

        with (
            patch.object(websocket, "_async_hop_calculation", capture),
            patch.object(websocket, "calculate_hop_draft", worker),
        ):
            client_a.async_handle(
                {"id": 1, "type": "brewery/batches/search_hop_calculation", **request_a}
            )
            try:
                await entered.wait()
                live = self.hass.data[websocket._HOP_SEARCH]
                client_a.async_handle_close()
                handler_tasks[0].cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await handler_tasks[0]
                self.assertFalse(live.done())
                busy = await self._batch_command("search_hop_calculation", **request_b)
                self.assertEqual(busy["error"]["code"], "hop_calculation_busy")
                ping_id = self.client.last_id + 1
                self.client.async_handle({"id": ping_id, "type": "ping"})
                self.assertEqual(
                    await receive(self.replies), {"id": ping_id, "type": "pong"}
                )
                read = await self._batch_command("get", batch_id=batch_b)
                self.assertTrue(read["success"])
                self.assertFalse(live.done())
                self.assertEqual(started, [request_a["batch_id"]])
            finally:
                unblock.set()
            await live
            self.assertEqual(started, [request_a["batch_id"]])
            result = await self._batch_command("search_hop_calculation", **request_b)
            self.assertTrue(result["success"], result)
            self.assertEqual(started, [request_a["batch_id"], batch_b])

    async def test_late_result_conflicts_after_a_concurrent_batch_edit(self):
        request, _ = await self._draft()
        entered = asyncio.Event()
        unblock = Event()
        loop = asyncio.get_running_loop()
        original_client, original_replies = self.client, self.replies

        def worker(draft, search):
            loop.call_soon_threadsafe(entered.set)
            if not unblock.wait(10):
                raise AssertionError("A was not released")
            return calculate_hop_draft(draft, search)

        with patch.object(websocket, "calculate_hop_draft", worker):
            original_client.async_handle(
                {
                    "id": original_client.last_id + 1,
                    "type": "brewery/batches/preview_hop_calculation",
                    **request,
                }
            )
            try:
                await asyncio.wait_for(entered.wait(), 10)
                self.client = self._connect(admin=False)
                change = await self._batch_command(
                    "reschedule",
                    batch_id=request["batch_id"],
                    expected_revision=request["expected_revision"],
                    planned_at="2026-07-16T10:00:00Z",
                )
                self.assertTrue(change["success"], change)
            finally:
                unblock.set()
            late = await receive(original_replies)
            self.assertEqual(late["error"]["code"], "planning_conflict")
            self.assertNotIn(
                websocket._HOP_CONFIRMATION_SESSION, original_client.subscriptions
            )

    async def test_kinetic_budget_refuses_preview_and_search_without_a_proof(self):
        request, _ = await self._draft()
        with patch(
            "custom_components.brewery.adapters.hop_calculation._KINETIC_WORK", 1
        ):
            for operation in ("preview", "search"):
                response = await self._batch_command(
                    f"{operation}_hop_calculation", **request
                )
                self.assertTrue(response["success"], response)
                result = response["result"]
                self.assertEqual(result["target"], {"status": "budget"})
                self.assertEqual(result["current"], {"status": "budget"})
                self.assertEqual(result["original"], {"status": "budget"})
                self.assertNotIn("label", result)

    async def test_expired_request_never_launches_or_retries(self):
        request, _ = await self._draft()
        with (
            patch.object(websocket, "_HOP_CALCULATION_TIMEOUT", 0),
            patch.object(websocket, "calculate_hop_draft") as calculate,
        ):
            expired = await self._batch_command("search_hop_calculation", **request)
            self.assertEqual(expired["error"]["code"], "hop_calculation_timeout")
            calculate.assert_not_called()
        current = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(current["result"]["revision"], request["expected_revision"])

    async def test_result_is_discarded_after_session_credentials_change(self):
        request, _ = await self._draft()
        self.client = self._connect(admin=False)
        client = self.client
        changed = Event()
        loop = asyncio.get_running_loop()

        def renew_session():
            client.user = User(name="Another brewer", perm_lookup=None, is_active=True)
            changed.set()

        def worker(draft, search):
            loop.call_soon_threadsafe(renew_session)
            if not changed.wait(10):
                raise AssertionError("Session did not change")
            return calculate_hop_draft(draft, search)

        with patch.object(websocket, "calculate_hop_draft", worker):
            response = await self._batch_command("preview_hop_calculation", **request)
        self.assertEqual(response["error"]["code"], "hop_calculation_stale")
        current = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(current["result"]["revision"], request["expected_revision"])

    async def test_absolute_deadline_covers_each_backup_paused_read(self):
        for poststart in (False, True):
            for blocked_read in (1, 2):
                with self.subTest(blocked_read=blocked_read, poststart=poststart):
                    await self._check_backup_paused_read(blocked_read, poststart)

    async def _check_backup_paused_read(self, blocked_read, poststart):
        if poststart:
            storage, batch_id, revision = await self._started_refinement()
            request = {"batch_id": batch_id, "expected_revision": revision}
            command = self._command(
                "calculate_hop_refinement", namespace="brews", **request
            )
            worker_module, worker_name, calculation = (
                websocket.hop_refinement,
                "calculate_refinement",
                self._refinement_proposal,
            )
        else:
            request, _ = await self._draft()
            storage = self.hass.data[websocket.STORAGE]
            command = self._batch_command("search_hop_calculation", **request)
            worker_module, worker_name, calculation = (
                websocket,
                "calculate_hop_draft",
                calculate_hop_draft,
            )
        access = storage_access(self.hass)
        run = storage.async_run
        timeout_at = asyncio.timeout_at
        loop = asyncio.get_running_loop()
        reads = 0
        deadlines = []
        waiting = asyncio.Event()
        ready_wait = access.ready.wait

        def capture_deadline(when):
            deadline = timeout_at(when)
            deadlines.append(deadline)
            return deadline

        async def wait_until_ready():
            waiting.set()
            return await ready_wait()

        async def pause_read(operation):
            nonlocal reads
            reads += 1
            if reads == blocked_read:
                await access.async_pause_for_backup()
            return await run(operation)

        with (
            patch.object(storage, "async_run", pause_read),
            patch.object(access.ready, "wait", wait_until_ready),
            patch.object(websocket.asyncio, "timeout_at", capture_deadline),
            patch.object(worker_module, worker_name, wraps=calculation) as worker,
            patch(
                "custom_components.brewery.adapters.hop_calculation._SEARCH_EVALUATIONS",
                0,
            ),
        ):
            pending = asyncio.create_task(command)
            try:
                await asyncio.wait_for(waiting.wait(), 5)
                self.assertEqual(len(deadlines), 1)
                self.assertFalse(deadlines[0].expired())
                deadlines[0].reschedule(loop.time() - 1)
                response = await asyncio.wait_for(pending, 5)
                self.assertEqual(response["error"]["code"], "hop_calculation_timeout")
                self.assertFalse(access.ready.is_set())
                self.assertNotIn(
                    websocket._HOP_CALCULATION_SESSION, self.client.subscriptions
                )
                self.assertNotIn(websocket._HOP_SEARCH, self.hass.data)
                self.assertEqual(worker.call_count, blocked_read - 1)
                self.assertEqual(reads, blocked_read)
            finally:
                access.resume_after_backup()
                if not pending.done():
                    pending.cancel()
                    await asyncio.gather(pending, return_exceptions=True)
        loaded = await self._batch_command("get", batch_id=request["batch_id"])
        self.assertEqual(loaded["result"]["revision"], request["expected_revision"])
