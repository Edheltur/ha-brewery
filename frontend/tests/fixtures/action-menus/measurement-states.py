"""Generate browser snapshots through Brewery's WebSocket adapter in HA Core."""

import argparse
import json
from contextlib import ExitStack
from datetime import UTC, datetime, timedelta
from itertools import count
from pathlib import Path
from unittest import TextTestRunner
from unittest.mock import patch
from uuid import UUID

from test_ws_measurements import MeasurementWebSocketTest
from ws_support import _START_MASH

from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.domain.storage.sqlite import DocumentStore
from scripts.catalog_validation.schemas import DATA


class MeasurementSnapshots(MeasurementWebSocketTest):
    """Reuse the integration WS harness and record actual replies for the browser."""

    def _actions(self, batch_id: str, revision: int):
        async def execute(action: str, **values: object) -> dict:
            nonlocal revision
            reply = await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                values=values,
                confirm_skips=True,
            )
            if not reply["success"] or reply["result"]["outcome"] != "applied":
                self.fail(f"{action}: {reply}")
            state = reply["result"]["state"]
            revision = state["revision"]
            return {**state, "batch_id": "batch-1"}

        return execute

    async def capture(self, *, automatic_only: bool = False) -> None:
        """Advance a real brew through the states replayed by Chromium."""
        started = await self._start_brew_for_ws()
        execute = self._actions(started["batch"]["id"], started["revision"])

        for action in (*_START_MASH, "finish_mashing", "finish_lautering"):
            await execute(action)
        boil = await execute("start_boil")
        if automatic_only:
            self.states = {
                "automaticCooling": await execute("finish_boil"),
                "automaticReady": await execute("prepare_fermenter"),
                "automaticTransfer": await execute("finish_cooling"),
            }
            return

        self.states = {
            "boil": boil,
            "sampleSaved": await execute(
                "measure_end_sample", hydrometer=1.06, hydrometer_temperature=20
            ),
            "cooling": await execute("finish_boil"),
            "coolingSaved": await execute("observe_wort", temperature=68),
        }
        await execute("prepare_fermenter")
        self.states["transfer"] = await execute("finish_cooling")

    async def capture_automatic_only(self) -> None:
        """Capture a transfer after the conditional point and no manual reading."""
        await self.capture(automatic_only=True)

    async def capture_heat(self) -> None:
        """Read a pinned heat route with cooling additions from Home Assistant WS."""
        started = await self._start_brew_for_ws(sparge=4)
        batch_id = started["batch"]["id"]

        def pin(store: DocumentStore) -> int:
            with store.transaction():
                stored = store.read("batch", batch_id)
                if stored is None:
                    self.fail("The started batch is missing from storage")
                batch = stored.payload
                brew = batch["brew"]
                process = json.loads((DATA / "processes/brewing/heat.json").read_text())
                process["initial_stage"] = "mixing"
                # Cooling steep positions require a boil stage in the pinned graph.
                # This variant allows boiling, but the brew takes finish_heating.
                heating = next(
                    stage for stage in process["stages"] if stage["name"] == "heating"
                )
                heating.update(duration_seconds=1200, target_temperature_c=72)
                heating["commands"].append({"name": "start_boil", "to": "boil"})
                process["stages"].append(
                    {
                        "name": "boil",
                        "commands": [{"name": "finish_boil", "to": "cooling"}],
                    }
                )
                brew["process"] = process
                recipe = brew["recipe"]["beerjson"]
                recipe["type"] = "extract"
                timing = {
                    "use": "add_to_boil",
                    "time": {"value": 0, "unit": "sec"},
                    "duration": {"value": 10, "unit": "min"},
                }
                ingredients = recipe["ingredients"]
                ingredients["fermentable_additions"] = [
                    {
                        "name": "Cooling extract",
                        "type": "extract",
                        "color": {"value": 10, "unit": "EBC"},
                        "amount": {"value": 100, "unit": "g"},
                        "yield": {"fine_grind": {"value": 75, "unit": "%"}},
                        "timing": timing,
                    }
                ]
                ingredients["hop_additions"] = [
                    {
                        "form": "pellet",
                        "alpha_acid": {"value": 6, "unit": "%"},
                        "amount": {"value": 15, "unit": "g"},
                        "name": "Cooling hops",
                        "timing": timing,
                    }
                ]
                ingredients["miscellaneous_additions"] = [
                    {
                        "name": "Cooling spice",
                        "type": "spice",
                        "amount": {"value": 10, "unit": "g"},
                        "timing": timing,
                    }
                ]
                return store.update(
                    "batch",
                    batch_id,
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=stored.revision,
                ).revision

        execute = self._actions(batch_id, await self.hass.data[STORAGE].async_run(pin))
        portion = await execute("register_portion", portion_name="Main")
        portion_id = portion["journal"][-1]["entries"][-1]["entry"]["id"]
        heating = await execute("start_heating")
        empty = await execute("finish_heating")
        measured = await execute("observe_wort", portion_id=portion_id, temperature=42)
        added = await execute("add_spice", recipe_addition_index="0")
        self.states = {
            "heatActive": heating,
            "heatCooling": empty,
            "heatMeasured": measured,
            "heatAdded": added,
        }

    async def capture_mix(self) -> None:
        """Capture same-name portions and the direct fermenter transition."""
        batch_id, revision = await self._start_portioned_mix(
            water_plan={
                "sparge_water_volume": {
                    "volume": {"value": 8, "unit": "l"},
                    "temperature": {"value": 20, "unit": "C"},
                }
            }
        )
        execute = self._actions(batch_id, revision)
        for gravity in (1.055, 1.062):
            registered = await execute("register_portion", portion_name="Fermenter")
            portion = registered["journal"][-1]["entries"][-1]["entry"]["id"]
            await execute("observe_wort", portion_id=portion, value=20, temperature=20)
            await execute(
                "measure_sample",
                portion_id=portion,
                hydrometer=gravity,
                hydrometer_temperature=20,
            )
        ready = await execute("prepare_fermenter")
        sampled = await execute(
            "measure_sample",
            portion_id=portion,
            hydrometer=1.067,
            hydrometer_temperature=20,
        )
        for values in (
            {"portion_id": portion},
            {"portion_id": portion, "comparable": False},
        ):
            rejected = await self._execute_brew(
                batch_id,
                "confirm_og_basis",
                expected_revision=sampled["revision"],
                confirm_skips=False,
                values=values,
            )
            if rejected["success"] or rejected["error"]["code"] != "invalid_brew_input":
                self.fail(f"Unconfirmed OG basis: {rejected}")
        confirmed = await execute(
            "confirm_og_basis", portion_id=portion, comparable=True
        )
        self.states = {
            "mixActive": ready,
            "mixSampled": sampled,
            "mixConfirmed": confirmed,
            "mixFermenter": await execute("finish_to_fermenter_preparation"),
        }

    async def capture_extract_boil(self) -> None:
        """Capture the pinned extract boil after its pre-boil sample."""
        batch_id, revision = await self._start_portioned_mix(route="boil")
        execute = self._actions(batch_id, revision)
        registered = await execute("register_portion", portion_name="Kettle")
        portion = registered["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("start_boil_heating")
        pre_boil = await execute(
            "measure_sample",
            portion_id=portion,
            hydrometer=1.055,
            hydrometer_temperature=20,
        )
        self.states = {
            "extractPreBoil": pre_boil,
            "extractBoil": await execute("start_boil"),
        }

    async def capture_mash_cards(self) -> None:
        """Capture the heating plan and mash observations used by the layout matrix."""
        recipe = {
            **self.original,
            "mash": {
                "name": "Mash program",
                "grain_temperature": {"unit": "C", "value": 20},
                "mash_steps": [
                    {
                        "name": "Rest",
                        "type": "infusion",
                        "step_temperature": {"unit": "C", "value": 65},
                        "step_time": {"unit": "min", "value": 45},
                        "infuse_temperature": {"unit": "C", "value": 72},
                        "amount": {"unit": "l", "value": 10.1},
                    }
                ],
            },
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        started = await self._start_brew_for_ws(
            recipe_id=imported["result"]["recipe"]["id"],
            instruments=("as3_0_25", "ph818"),
        )
        execute = self._actions(started["batch"]["id"], started["revision"])
        for action in _START_MASH[:-2]:
            await execute(action)
        heating = await execute("start_mash_water_heating")
        empty = await execute("start_mashing")
        await execute(
            "measure_sample", hydrometer=12.54321, hydrometer_temperature=22.125
        )
        observed = await execute("measure_sample", ph=5.75)
        self.states = {
            "mashHeating": heating,
            "mashEmpty": empty,
            "mashObserved": observed,
        }

    async def capture_correction(self) -> None:
        """Capture a single existing BREW-0351 backend sequence for browser replay."""
        states = {}
        original = self._execute_brew

        async def execute(batch_id, action, **kwargs):
            result = await original(batch_id, action, **kwargs)
            if result.get("success") and result["result"]["outcome"] == "applied":
                state = result["result"]["state"]
                if state["stage"] == "boil":
                    offer = next(
                        (
                            row["parameters"]
                            for row in state["commands"]
                            if row["name"] == "add_top_up_water"
                        ),
                        {},
                    )
                    reason = offer.get("reason")
                    if reason == "boil_correction_pending_additions":
                        states.setdefault("correctionPending", state)
                    elif (
                        reason == "missing_dilution_inputs"
                        and offer["kettle"]["density_stale"]
                    ):
                        states.setdefault("correctionStale", state)
                    elif "boil_down" in offer:
                        states.setdefault("correctionFresh", state)
            return result

        with patch.object(self, "_execute_brew", execute):
            await self.test_all_grain_boil_correction_uses_fresh_readings_in_either_order()
        if len(states) != 3:
            self.fail(f"Missing correction projections: {states.keys()}")
        self.states = {
            key: {**value, "batch_id": "batch-1"} for key, value in states.items()
        }


def main() -> None:
    """Write snapshots only after the backend sequence succeeds."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    instants = count()
    ids = count(1)

    class SnapshotClock(datetime):
        @classmethod
        def now(cls, tz=None):
            # Preserve action order with a deterministic clock.
            instant = datetime(2026, 12, 29, 12, tzinfo=UTC) + timedelta(
                seconds=next(instants)
            )
            return instant.astimezone(tz) if tz else instant.replace(tzinfo=None)

    def snapshot_id():
        return UUID(int=next(ids), version=4)

    with ExitStack() as capture:
        for module in (
            "adapters.brew_commands",
            "adapters.planning",
            "adapters.websocket",
            "documents.batch_planning",
            "documents.brew_journal",
        ):
            capture.enter_context(
                patch(f"custom_components.brewery.{module}.datetime", SnapshotClock)
            )
        for module in ("batch_planning", "brew_journal", "recipe_catalog"):
            capture.enter_context(
                patch(
                    f"custom_components.brewery.documents.{module}.uuid4", snapshot_id
                )
            )
        states = {}
        for mode in (
            "capture",
            "capture_automatic_only",
            "capture_heat",
            "capture_mix",
            "capture_extract_boil",
            "capture_correction",
            "capture_mash_cards",
        ):
            case = MeasurementSnapshots(mode)
            if not TextTestRunner().run(case).wasSuccessful():
                raise SystemExit(1)
            states.update(case.states)
    args.output.write_text(json.dumps(states), encoding="utf-8")


if __name__ == "__main__":
    main()
