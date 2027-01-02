"""Exercise brew journal measurements against SQLite."""

import json
from collections.abc import Mapping
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from journal_support import (
    _FIRST,
    _SECOND,
    JournalTestCase,
    NoteHandler,
    _tempered,
)

from custom_components.brewery.adapters.brew_state import project
from custom_components.brewery.adapters.fermentation import _proposals
from custom_components.brewery.adapters.mash_water import (
    mash_water_form,
    mash_water_from_form,
)
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.process_registry import (
    load_process_configuration,
)
from custom_components.brewery.documents.schema_loader import (
    DocumentValidationError,
)
from custom_components.brewery.domain.efsm import (
    ActionAvailability,
    AvailableTransition,
    CommandUnavailable,
    StageExitConfirmationRequired,
    StageState,
)
from custom_components.brewery.domain.efsm.brew_report import (
    calculate_brew_report,
    cooling_history,
)
from custom_components.brewery.domain.efsm.journal import restore_stage
from custom_components.brewery.domain.efsm.report_measurements import (
    actual_mash_water,
)
from custom_components.brewery.domain.efsm.top_up import portion_readings
from custom_components.brewery.domain.efsm.transfer import (
    current_residual_l,
    transferred_volume_l,
    wort_temperature_default,
)
from custom_components.brewery.domain.storage.sqlite import (
    RevisionConflictError,
    open_document_store,
)
from custom_components.brewery.models.generated.brew import StartedBrew
from scripts.catalog_validation.schemas import DATA


class JournalMeasurementsTest(JournalTestCase):
    def test_mix_water_portions_keep_main_and_dilution_separate_from_reserve(
        self,
    ) -> None:
        with open_document_store(self.path) as store:
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            brew["recipe"]["beerjson"]["type"] = "extract"
            path = DATA / "processes" / "brewing" / "mix.json"
            process = self.loader.process(path.read_text(encoding="utf-8"))
            process["initial_stage"] = "mixing"
            brew["process"] = process
            batch["water_plan"] = {
                "mash_water_volume": _tempered(12, 20),
                "sparge_water_volume": _tempered(8, 20),
                "sparge_water_reserve_volume": _tempered(2, 20),
            }
            with store.transaction():
                current = store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )
            journal = BrewJournal(store, self.loader, {})
            for command, count in (("add_main_water", 6), ("add_dilution_water", 4)):
                for _ in range(count):
                    current = journal.execute(
                        self.batch_id,
                        command,
                        {},
                        expected_revision=current.revision,
                        occurred_at=_FIRST,
                    )
                with self.assertRaises(CommandUnavailable):
                    journal.execute(
                        self.batch_id,
                        command,
                        {},
                        expected_revision=current.revision,
                        occurred_at=_FIRST,
                    )
            current = journal.execute(
                self.batch_id,
                "register_portion",
                {"portion_name": "A"},
                expected_revision=current.revision,
                occurred_at=_FIRST,
            )
            portion_a = current.payload["brew"]["journal"][-1]["id"]
            current = journal.execute(
                self.batch_id,
                "add_top_up_water",
                {
                    "volume": _tempered(1, 20),
                    "portion_id": portion_a,
                    "from_reserve": True,
                },
                expected_revision=current.revision,
                occurred_at=_FIRST,
            )
            brew = current.payload["brew"]
            assert "started_at" in brew
            self.assertEqual(
                [entry["type"] for entry in brew["journal"]],
                ["mash_water_added"] * 6
                + ["sparge_water_added"] * 4
                + ["operation_completed", "top_up_water_added"],
            )
            self.assertEqual(brew["journal"][-1]["volume"], _tempered(1, 20))
            self.assertIs(brew["journal"][-1]["from_reserve"], True)

    def test_named_og_pair_follows_water_and_late_changes_with_identical_times(
        self,
    ) -> None:
        with open_document_store(self.path) as store:
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            beer = brew["recipe"]["beerjson"]
            beer["type"] = "extract"
            beer["original_gravity"] = {"unit": "sg", "value": 1.050}
            grain = beer["ingredients"]["fermentable_additions"][0]
            beer["ingredients"]["fermentable_additions"] = [
                grain,
                dict(grain),
                {
                    "name": "DME",
                    "color": {"unit": "EBC", "value": 0},
                    "type": "extract",
                    "amount": {"unit": "kg", "value": 1},
                    "yield": {"fine_grind": {"value": 75, "unit": "%"}},
                },
            ]
            path = DATA / "processes" / "brewing" / "mix.json"
            brew["process"] = self.loader.process(path.read_text(encoding="utf-8"))
            brew["process"]["initial_stage"] = "mixing"
            batch["water_plan"] = {
                "mash_water_volume": _tempered(0, 20),
                "sparge_water_volume": _tempered(2, 20),
                "sparge_water_reserve_volume": _tempered(2, 20),
            }
            with store.transaction():
                current = store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )
            journal = BrewJournal(store, self.loader, {})

            def execute(name, payload):
                nonlocal current
                current = journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=current.revision,
                    occurred_at=_FIRST,
                )

            def offer(portion):
                commands = journal.commands(current.payload, observed_at=_FIRST)
                top_up = next(
                    row.command
                    for row in commands
                    if isinstance(row, ActionAvailability)
                    and row.name == "add_top_up_water"
                )
                assert top_up is not None
                return {
                    key: value
                    for key, value in top_up.parameters["portion_offers"][
                        portion
                    ].items()
                    if key != "label"
                }

            def sg(portion, gravity=1.060):
                execute(
                    "measure_sample",
                    {
                        "portion_id": portion,
                        "hydrometer": {
                            "instrument": "test_hydrometer",
                            "value": {"unit": "sg", "value": gravity},
                            "temperature": {"unit": "C", "value": 20},
                        },
                    },
                )

            def volume(portion):
                execute("observe_wort", {"portion_id": portion, **_tempered(20, 20)})

            execute("register_portion", {"portion_name": "A"})
            portion_a = current.payload["brew"]["journal"][-1]["id"]
            execute("register_portion", {"portion_name": "A"})
            portion_b = current.payload["brew"]["journal"][-1]["id"]
            choices = next(
                row.command.parameters["grain_positions"]
                for row in journal.commands(current.payload, observed_at=_FIRST)
                if isinstance(row, ActionAvailability)
                and row.command is not None
                and row.name == "clarify_steeping"
            )
            self.assertEqual(
                choices, {"0": f"{grain['name']} · #1", "1": f"{grain['name']} · #2"}
            )
            execute("clarify_steeping", {"ingredient_index": "1", "suitable": False})
            execute(
                "clarify_steeping",
                {
                    "ingredient_index": "0",
                    "suitable": True,
                    "temperature_c": 68,
                    "duration_seconds": 900,
                },
            )
            choices = next(
                row.command.parameters["grain_positions"]
                for row in journal.commands(current.payload, observed_at=_FIRST)
                if isinstance(row, ActionAvailability)
                and row.command is not None
                and row.name == "record_steeping"
            )
            self.assertEqual(choices, {"0": f"{grain['name']} · #1 · 68 °C · 900 s"})
            execute("record_steeping", {"ingredient_index": "0"})
            brew = current.payload["brew"]
            self.assertEqual(
                brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"][0],
                grain,
            )
            self.assertEqual(brew["journal"][-1]["steeping"]["duration_seconds"], 900)
            sg(portion_a)
            execute("add_fermentable", {"recipe_addition_index": 2})
            execute("add_dilution_water", {})
            volume(portion_a)
            self.assertEqual(offer(portion_a), {"reason": "unconfirmed_og_basis"})
            execute("confirm_og_basis", {"portion_id": portion_a, "comparable": True})
            self.assertEqual(offer(portion_a), {"reason": "missing_dilution_inputs"})
            sg(portion_a)
            self.assertEqual(
                offer(portion_a)["recommended_top_up_volume"], _tempered(4, 20)
            )
            sg(portion_b, 1.070)
            volume(portion_b)
            execute("confirm_og_basis", {"portion_id": portion_b, "comparable": True})
            execute(
                "add_top_up_water",
                {"portion_id": portion_a, "volume": _tempered(1, 20)},
            )
            sg(portion_a)
            self.assertEqual(offer(portion_a), {"reason": "missing_dilution_inputs"})
            self.assertEqual(
                offer(portion_b)["recommended_top_up_volume"], _tempered(8.1, 20)
            )
            volume(portion_a)
            self.assertEqual(
                offer(portion_a)["recommended_top_up_volume"], _tempered(4, 20)
            )
            execute("prepare_fermenter", {})
            execute("finish_to_fermenter_preparation", {})
            execute(
                "record_fermenter_preparation",
                {"name": "A", "yeast_index": 0, "portion_id": portion_b},
            )
            b_brew = current.payload["brew"]
            self.assertAlmostEqual(
                _proposals(b_brew, b_brew["journal"][-1])["initial_sg"], 1.070
            )
            b_anchor = b_brew["journal"][-1]
            self._assert_ambiguous_restored_portion(
                current.payload, b_brew, b_anchor, _FIRST
            )
            with self.assertRaisesRegex(ValueError, "still referenced"):
                journal.delete_entry(
                    self.batch_id,
                    portion_b,
                    expected_revision=current.revision,
                    observed_at=_FIRST,
                )
            legacy = {
                key: value for key, value in b_anchor.items() if key != "portion_id"
            }
            self.assertNotIn(
                "initial_sg", _proposals(b_brew, {**legacy, "portion": "A"})
            )
            self.assertNotIn(
                "initial_sg",
                _proposals(
                    b_brew,
                    {**legacy, "portion_id": "00000000-0000-4000-8000-000000000001"},
                ),
            )
            self.assertEqual(offer(portion_b), {"reason": "yeast_pitched"})
            self.assertEqual(
                offer(portion_a)["recommended_top_up_volume"], _tempered(4, 20)
            )
            execute(
                "record_fermenter_preparation",
                {"name": "A", "yeast_index": 0, "portion_id": portion_a},
            )
            self.assertEqual(offer(portion_a), {"reason": "yeast_pitched"})
            brew = current.payload["brew"]
            anchor = brew["journal"][-1]
            self.assertAlmostEqual(_proposals(brew, anchor)["initial_sg"], 1.060)
            execute(
                "measure_sample",
                {
                    "portion_id": portion_a,
                    "hydrometer": {
                        "instrument": "test_hydrometer",
                        "value": {"unit": "sg", "value": 1.080},
                        "temperature": {"unit": "C", "value": 20},
                    },
                },
            )
            self.assertAlmostEqual(
                _proposals(current.payload["brew"], anchor)["initial_sg"], 1.060
            )

    def _assert_ambiguous_restored_portion(self, batch, brew, anchor, observed_at):
        portion = anchor["portion_id"]
        registration = next(
            entry for entry in brew["journal"] if entry["id"] == portion
        )
        for ambiguous in (
            {**registration, "portion_name": "Duplicate"},
            {**anchor, "id": "00000000-0000-4000-8000-000000000001"},
        ):
            restored = self.loader.batch_payload(
                {
                    **batch,
                    "brew": {**brew, "journal": [*brew["journal"], ambiguous]},
                }
            )
            self.assertNotIn("initial_sg", _proposals(restored["brew"], anchor))
            reason, readings = portion_readings(
                restored["brew"], portion, observed_at=observed_at
            )
            self.assertEqual(reason, "unconfirmed_og_basis")
            self.assertIsNone(readings)

    def test_boil_concentrate_is_not_comparable_before_cooling_and_dilution(
        self,
    ) -> None:
        with open_document_store(self.path) as store:
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            beer = brew["recipe"]["beerjson"]
            beer["type"] = "extract"
            beer["original_gravity"] = {"unit": "sg", "value": 1.050}
            beer["ingredients"]["fermentable_additions"] = [
                {
                    **beer["ingredients"]["fermentable_additions"][0],
                    "name": "Late extract",
                    "type": "extract",
                    "timing": {
                        "use": "add_to_boil",
                        "time": {"value": 10, "unit": "min"},
                    },
                }
            ]
            path = DATA / "processes" / "brewing" / "boil.json"
            brew["process"] = self.loader.process(path.read_text(encoding="utf-8"))
            brew["process"]["initial_stage"] = "mixing"
            batch["water_plan"] = {
                "mash_water_volume": _tempered(12, 20),
                "sparge_water_volume": _tempered(8, 20),
                "sparge_water_reserve_volume": _tempered(2, 20),
            }
            with store.transaction():
                current = store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )
            journal = BrewJournal(store, self.loader, {})

            def execute(name, payload):
                nonlocal current
                current = journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=current.revision,
                    occurred_at=_FIRST,
                    confirm_skips=True,
                )

            def parameters():
                return {
                    row.name: row.command.parameters
                    for row in journal.commands(current.payload, observed_at=_FIRST)
                    if isinstance(row, ActionAvailability) and row.command is not None
                }

            def measure_sg():
                execute(
                    "measure_sample",
                    {
                        "portion_id": portion_a,
                        "hydrometer": {
                            "instrument": "test_hydrometer",
                            "value": {"unit": "sg", "value": 1.060},
                            "temperature": {"unit": "C", "value": 20},
                        },
                    },
                )

            execute("register_portion", {"portion_name": "A"})
            portion_a = current.payload["brew"]["journal"][-1]["id"]
            for _ in range(6):
                execute("add_main_water", {})
            self.assertNotIn("confirm_og_basis", parameters())
            execute("start_boil_heating", {})
            execute("start_boil", {})
            execute("add_fermentable", {"recipe_addition_index": 0})
            self.assertNotIn("confirm_og_basis", parameters())
            self.assertIn("add_top_up_water", parameters())
            execute("observe_wort", {"portion_id": portion_a, **_tempered(20, 20)})
            measure_sg()
            execute("finish_boil", {})
            self.assertEqual(
                current.payload["brew"]["journal"][-1]["value"],
                {"value": 100, "unit": "C"},
            )
            execute("confirm_og_basis", {"portion_id": portion_a, "comparable": True})
            self.assertEqual(
                parameters()["add_top_up_water"]["portion_offers"][portion_a]["reason"],
                "missing_dilution_inputs",
            )
            for _ in range(4):
                execute("add_dilution_water", {})
            execute("observe_wort", {"portion_id": portion_a, **_tempered(20, 20)})
            measure_sg()
            self.assertEqual(
                parameters()["add_top_up_water"]["portion_offers"][portion_a]["reason"],
                "unconfirmed_og_basis",
            )
            execute("confirm_og_basis", {"portion_id": portion_a, "comparable": True})
            self.assertEqual(
                parameters()["add_top_up_water"]["portion_offers"][portion_a][
                    "recommended_top_up_volume"
                ],
                _tempered(4, 20),
            )
            execute("prepare_fermenter", {})
            execute("finish_to_transfer", {})
            execute(
                "record_transfer",
                {
                    "name": "A",
                    "portion_id": portion_a,
                    "measured_volume": {"unit": "l", "value": 10},
                    "temperature": {"unit": "C", "value": 20},
                    "yeast_index": None,
                },
            )
            anchor = current.payload["brew"]["journal"][-1]
            execute("measure_residual", {"value": _tempered(10, 20)})
            residual = current.payload["brew"]["journal"][-1]
            self.assertNotIn("portion_id", residual)
            with self.assertRaisesRegex(ValueError, "separate measurements"):
                journal.correct_entry(
                    self.batch_id,
                    residual["id"],
                    {"checkpoint": None},
                    expected_revision=current.revision,
                    observed_at=_FIRST,
                )
            with self.assertRaises(ValueError):
                journal.add_historical(
                    self.batch_id,
                    "transfer",
                    "measure_residual",
                    {"value": _tempered(8, 20), "portion_id": portion_a},
                    expected_revision=current.revision,
                    occurred_at=_FIRST,
                    observed_at=_FIRST,
                )
            measure_sg()
            self.assertEqual(
                parameters()["add_top_up_water"]["portion_offers"][portion_a]["reason"],
                "missing_dilution_inputs",
            )
            restored_batch = self.loader.batch_payload(
                {
                    **current.payload,
                    "brew": {
                        **current.payload["brew"],
                        "journal": [
                            {**entry, "portion_id": portion_a}
                            if entry["id"] == residual["id"]
                            else entry
                            for entry in current.payload["brew"]["journal"]
                        ],
                    },
                }
            )
            _, readings = portion_readings(
                restored_batch["brew"], portion_a, observed_at=_FIRST
            )
            self.assertIsNone(readings.volume_l)
            execute("observe_wort", {"portion_id": portion_a, **_tempered(10, 20)})
            scoped = current.payload["brew"]["journal"][-1]
            with self.assertRaisesRegex(ValueError, "separate measurements"):
                journal.correct_entry(
                    self.batch_id,
                    scoped["id"],
                    {"checkpoint": "end"},
                    expected_revision=current.revision,
                    observed_at=_FIRST,
                )
            self.assertEqual(
                parameters()["add_top_up_water"]["portion_offers"][portion_a][
                    "recommended_top_up_volume"
                ],
                _tempered(2, 20),
            )
            execute(
                "record_transfer_yeast", {"entry_id": anchor["id"], "yeast_index": 0}
            )
            self.assertEqual(anchor["type"], "transfer")
            brew = current.payload["brew"]
            pitched = next(
                entry for entry in brew["journal"] if entry["id"] == anchor["id"]
            )
            self.assertAlmostEqual(_proposals(brew, pitched)["initial_sg"], 1.060)
            self.assertNotIn(
                "initial_sg",
                _proposals(
                    brew,
                    {
                        key: value
                        for key, value in pitched.items()
                        if key != "yeast_after_entry_id"
                    },
                ),
            )
            current = journal.correct_entry(
                self.batch_id,
                scoped["id"],
                {"value": _tempered(9, 20)},
                expected_revision=current.revision,
                observed_at=_FIRST,
            )
            corrected = current.payload["brew"]
            pitched = next(
                entry for entry in corrected["journal"] if entry["id"] == anchor["id"]
            )
            self.assertNotIn("yeast_after_entry_id", pitched)
            self.assertNotIn("initial_sg", _proposals(corrected, pitched))
            execute("finish_brew", {})
            self.assertEqual(current.payload["brew"]["journal"][-1]["to"], "completed")

    def test_mead_heat_keeps_pinned_clock_and_raw_optics_on_restore(self) -> None:
        with open_document_store(self.path) as store:
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            brew["recipe"]["beerjson"]["type"] = "mead"
            brew["recipe"]["beerjson"]["original_gravity"] = {
                "unit": "sg",
                "value": 1.050,
            }
            batch["water_plan"] = {
                "mash_water_volume": _tempered(20, 20),
                "sparge_water_volume": _tempered(0, 20),
                "sparge_water_reserve_volume": _tempered(0, 20),
            }
            brew["process"] = load_process_configuration(
                self.loader,
                "heat",
                {
                    "recipe_id": brew["recipe"]["id"],
                    "recipe_revision": 1,
                    "mode": "heat",
                    "duration_seconds": 900,
                    "temperature_c": 72,
                },
            )
            brew["process"]["initial_stage"] = "mixing"
            with store.transaction():
                current = store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )
            journal = BrewJournal(store, self.loader, {})
            current = journal.execute(
                self.batch_id,
                "register_portion",
                {"portion_name": "A"},
                expected_revision=current.revision,
                occurred_at=_FIRST,
            )
            portion_a = current.payload["brew"]["journal"][-1]["id"]
            for name, payload in (
                ("observe_wort", {"portion_id": portion_a, **_tempered(20, 20)}),
                (
                    "measure_sample",
                    {
                        "portion_id": portion_a,
                        "hydrometer": {
                            "instrument": "test_hydrometer",
                            "value": {"unit": "sg", "value": 1.060},
                            "temperature": {"unit": "C", "value": 20},
                        },
                    },
                ),
            ):
                current = journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=current.revision,
                    occurred_at=_FIRST,
                )
            current = journal.execute(
                self.batch_id,
                "start_heating",
                {},
                expected_revision=current.revision,
                occurred_at=_FIRST,
                confirm_skips=True,
            )

        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {})
            current = journal.read(self.batch_id)
            state = project(journal, current, _FIRST, ZoneInfo("UTC"))
            self.assertEqual(
                state["heat"], {"duration_seconds": 900, "target_temperature_c": 72}
            )
            self.assertEqual(state["stage"], "heating")
            current = journal.execute(
                self.batch_id,
                "finish_heating",
                {},
                expected_revision=current.revision,
                occurred_at=_FIRST,
                confirm_skips=True,
            )
            self.assertEqual(
                current.payload["brew"]["journal"][-1]["type"], "transition"
            )
            current = journal.execute(
                self.batch_id,
                "confirm_og_basis",
                {"portion_id": portion_a, "comparable": True},
                expected_revision=current.revision,
                occurred_at=_FIRST,
            )
            state = project(journal, current, _FIRST, ZoneInfo("UTC"))
            offer = next(
                command["parameters"]
                for command in state["commands"]
                if command["name"] == "add_top_up_water"
            )
            self.assertEqual(
                offer["portion_offers"][portion_a]["reason"], "missing_dilution_inputs"
            )
            current = journal.execute(
                self.batch_id,
                "measure_sample",
                {
                    "portion_id": portion_a,
                    "refractometer": {
                        "instrument": "refractometer_brix_atc_32",
                        "value": {"unit": "brix", "value": 15},
                    },
                },
                expected_revision=current.revision,
                occurred_at=_FIRST,
            )
            state = project(journal, current, _FIRST, ZoneInfo("UTC"))
            sample = state["journal"][-1]["entries"][-1]
            # This existing snapshot already pinned WCF 1.04.
            self.assertAlmostEqual(
                sample["density"]["sg"], 1.0586376870494147, places=10
            )
            self.assertEqual(sample["entry"]["refractometer"]["value"]["value"], 15)
            brew = current.payload["brew"]
            report = calculate_brew_report(current.payload, brew, _FIRST)
            self.assertIsNone(report.volumes.sparge_water_l)
            self.assertIsNone(report.extract.grain_kg)
            self.assertEqual(report.wcf, ())

    def test_measurements_keep_readings_and_process_context(self) -> None:
        density = {
            "value": {"value": 13.2, "unit": "brix"},
            "instrument": "refractometer_brix_atc_32",
            "temperature": {"value": 21.3, "unit": "C"},
        }
        ph = {"value": {"value": 5.32, "unit": "pH"}}
        volume = {"value": {"value": 25, "unit": "l"}}
        temperature = {"value": {"value": 18.5, "unit": "C"}}
        commands = (
            ("start_mash", {}),
            ("measure_ph", ph),
            ("start_boil", {}),
            ("measure_start_volume", volume),
            ("measure_volume", volume),
            ("measure_density", density),
            ("measure_end_volume", volume),
        )
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            for revision, (name, payload) in enumerate(commands, start=1):
                if name == "measure_density":
                    before = store.read("batch", self.batch_id)
                    with self.assertRaisesRegex(
                        ValueError, "Missing instrument snapshot"
                    ):
                        journal.execute(
                            self.batch_id,
                            name,
                            {**payload, "instrument": "missing"},
                            expected_revision=revision,
                            occurred_at=_FIRST,
                        )
                    self.assertEqual(store.read("batch", self.batch_id), before)
                journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=_FIRST,
                )

            last_volume = self._read_brew()["journal"][-1]
            assert last_volume["type"] == "measurement"
            assert last_volume["metric"] == "volume"
            self.assertEqual(last_volume["value"], _tempered(25, 100))

            view = journal.inspect_commands(self.batch_id)
            self.assertIn(AvailableTransition("finish_boil", "cooling"), view.payload)
            cooling = journal.execute(
                self.batch_id,
                "finish_boil",
                {},
                expected_revision=view.revision,
                occurred_at=_FIRST,
            )

            def cooling_volume_offer(
                observed_at: datetime = _FIRST,
            ) -> Mapping[str, object]:
                offered = next(
                    item.command
                    for item in journal.inspect_commands(
                        self.batch_id, observed_at=observed_at
                    ).payload
                    if isinstance(item, ActionAvailability)
                    and item.name == "measure_volume"
                )
                assert offered is not None
                return offered.parameters

            self.assertEqual(
                cooling_volume_offer()["default_temperature"],
                {"value": 20, "unit": "C"},
            )
            after_temperature = journal.execute(
                self.batch_id,
                "measure_temperature",
                temperature,
                expected_revision=cooling.revision,
                occurred_at=_FIRST,
            )
            self.assertEqual(
                cooling_volume_offer()["default_temperature"], temperature["value"]
            )
            cooling_volume = {
                "value": {
                    "volume": {"value": 25000.125, "unit": "ml"},
                    "temperature": {"value": 64.4, "unit": "F"},
                }
            }
            after_volume = journal.execute(
                self.batch_id,
                "measure_volume",
                cooling_volume,
                expected_revision=after_temperature.revision,
                occurred_at=_FIRST,
            )
            self.assertEqual(
                cooling_volume_offer()["default_temperature"],
                cooling_volume["value"]["temperature"],
            )

            future = _FIRST + timedelta(minutes=10)
            future_temperature = {"value": {"value": 18, "unit": "C"}}
            after_future = journal.execute(
                self.batch_id,
                "measure_temperature",
                future_temperature,
                expected_revision=after_volume.revision,
                occurred_at=future,
            )
            observed_at = _FIRST + timedelta(minutes=5)
            self.assertEqual(
                cooling_volume_offer(observed_at)["default_temperature"],
                cooling_volume["value"]["temperature"],
            )
            self.assertEqual(
                cooling_volume_offer(future)["default_temperature"],
                future_temperature["value"],
            )
            self.assertEqual(
                cooling_volume_offer(_SECOND)["default_temperature"],
                {"value": 20, "unit": "C"},
            )
            journal.execute(
                self.batch_id,
                "finish_cooling",
                {},
                expected_revision=after_future.revision,
                occurred_at=observed_at,
            )
            transfer_offers = {
                item.name: item.command.parameters["default_temperature"]
                for item in journal.inspect_commands(
                    self.batch_id, observed_at=observed_at
                ).payload
                if isinstance(item, ActionAvailability)
                and item.command is not None
                and item.name in {"record_transfer", "measure_residual"}
            }
            self.assertEqual(
                transfer_offers,
                dict.fromkeys(
                    ("record_transfer", "measure_residual"),
                    cooling_volume["value"]["temperature"],
                ),
            )

        entries = [
            {key: value for key, value in entry.items() if key != "id"}
            for entry in self._read_brew()["journal"]
            if entry["type"] == "measurement"
        ]
        volume = {"value": _tempered(volume["value"]["value"], 100)}
        recorded = {"type": "measurement", "occurred_at": _FIRST.isoformat()}
        self.assertEqual(
            entries,
            [
                {**recorded, "stage": "mashing", "metric": "ph", **ph},
                {
                    **recorded,
                    "stage": "boil",
                    "metric": "volume",
                    "checkpoint": "start",
                    **volume,
                },
                {**recorded, "stage": "boil", "metric": "volume", **volume},
                {**recorded, "stage": "boil", "metric": "density", **density},
                {
                    **recorded,
                    "stage": "boil",
                    "metric": "volume",
                    "checkpoint": "end",
                    **volume,
                },
                {
                    **recorded,
                    "stage": "cooling",
                    "metric": "temperature",
                    "automatic": True,
                    "value": {"value": 100, "unit": "C"},
                },
                {
                    **recorded,
                    "stage": "cooling",
                    "metric": "temperature",
                    **temperature,
                },
                {
                    **recorded,
                    "stage": "cooling",
                    "metric": "volume",
                    **cooling_volume,
                },
                {
                    **recorded,
                    "occurred_at": future.isoformat(),
                    "stage": "cooling",
                    "metric": "temperature",
                    **future_temperature,
                },
            ],
        )
        brew = self._read_brew()
        snapshots = {profile["name"]: profile for profile in brew["instruments"]}
        self.assertIn("refractometer_brix_atc_32", snapshots)
        self.assertNotIn("accuracy_class", snapshots["refractometer_brix_atc_32"])
        self.assertNotIn("default_density_instrument", brew)

    def test_mash_water_suggestion_requires_explicit_confirmation(self) -> None:
        with open_document_store(self.path) as store:
            name = "confirm_mash_water"
            self._submit_boil_command(store, "start_mash", {})
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            [offer] = [
                item.command
                for item in journal.inspect_commands(self.batch_id).payload
                if isinstance(item, ActionAvailability) and item.name == name
            ]
            assert offer is not None
            self.assertEqual(offer.parameters["suggested_volume"], _tempered(20, 20))
            self.assertIsNone(actual_mash_water(self._read_brew()))
            with self.assertRaises(ValueError):
                self._submit_boil_command(store, name, {})
            with self.assertRaises(ValueError):
                self._submit_boil_command(store, name, {"value": _tempered(-1, 20)})
            self.assertIsNone(actual_mash_water(self._read_brew()))

            form = mash_water_form(suggested_volume=_tempered(20, 20))
            self.assertEqual(form["data"], {"volume": 20, "temperature": 20})
            payload = mash_water_from_form({"volume": 0, "temperature": 68})
            self._submit_boil_command(store, name, payload)
            reading = actual_mash_water(self._read_brew())
            assert reading is not None
            self.assertEqual(reading.to_dict(), _tempered(0, 68))
            self.assertEqual(
                mash_water_form(suggested_volume=reading.to_dict())["data"],
                {"volume": 0, "temperature": 68},
            )

    def test_cooling_start_uses_pinned_temperature_after_restart(self) -> None:
        for mode in ("boil", "legacy", "heat", "mix"):
            with self.subTest(mode=mode):
                with open_document_store(self.path) as store:
                    batch = (
                        BrewJournal(store, self.loader, {}).read(self.batch_id).payload
                    )
                brew = batch["brew"]
                assert "started_at" in brew
                stage = next(
                    stage
                    for stage in brew["process"]["stages"]
                    if stage["name"] == "cooling"
                )
                source = "boil" if mode == "legacy" else mode
                target = "completed" if mode == "mix" else "cooling"
                stages = [
                    {"name": source, "commands": [{"name": "finish", "to": target}]},
                    {"name": "completed"},
                ]
                if mode != "mix":
                    if mode in {"legacy", "heat"}:
                        del stage["default_start_temperature"]
                    else:
                        stage["default_start_temperature"] = {"value": 176, "unit": "F"}
                    stages.extend([stage, {"name": "transfer"}])
                brew["process"] = self.loader.process(
                    json.dumps({"initial_stage": source, "stages": stages})
                )
                path = self.path.with_name(f"{mode}.db")
                with open_document_store(path) as store:
                    store.insert("batch", self.batch_id, batch, summary={})
                    finished = BrewJournal(store, self.loader, {}).execute(
                        self.batch_id,
                        "finish",
                        {},
                        expected_revision=1,
                        occurred_at=_FIRST,
                    )

                with open_document_store(path) as store:
                    journal = BrewJournal(store, self.loader, {})
                    for revision, error in (
                        (1, RevisionConflictError),
                        (finished.revision, CommandUnavailable),
                    ):
                        with self.assertRaises(error):
                            journal.execute(
                                self.batch_id,
                                "finish",
                                {},
                                expected_revision=revision,
                                occurred_at=_FIRST,
                            )
                    restored = journal.read(self.batch_id)
                    self.assertEqual(restored, finished)
                    brew = restored.payload["brew"]
                    assert "started_at" in brew
                    self.assertEqual(restore_stage(brew).stage, target)
                    points = cooling_history(brew, observed_at=_FIRST)
                    if mode == "boil":
                        self.assertEqual(len(brew["journal"]), 2)
                        entry = brew["journal"][-1]
                        self.assertTrue(entry["automatic"])
                        self.assertEqual(entry["value"], {"value": 176, "unit": "F"})
                        self.assertEqual(entry["occurred_at"], _FIRST.isoformat())
                        self.assertEqual(
                            [point.temperature_c for point in points], [80]
                        )
                    else:
                        self.assertEqual(len(brew["journal"]), 1)
                        self.assertEqual(points, [])
                        if mode == "legacy":
                            measured = journal.execute(
                                self.batch_id,
                                "measure_temperature",
                                {"value": {"value": 79, "unit": "C"}},
                                expected_revision=restored.revision,
                                occurred_at=_FIRST,
                            )
                            self.assertNotIn(
                                "automatic", measured.payload["brew"]["journal"][-1]
                            )

    def test_cooling_origin_survives_comment_until_temperature_changes(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            for revision, name in enumerate(
                ("start_mash", "start_boil", "finish_boil"), 1
            ):
                cooling = journal.execute(
                    self.batch_id,
                    name,
                    {},
                    expected_revision=revision,
                    occurred_at=_SECOND,
                    confirm_skips=True,
                )
            point = cooling.payload["brew"]["journal"][-1]
            self.assertTrue(point["automatic"])
            legacy = cooling.payload
            brew = legacy["brew"]
            assert "started_at" in brew
            stage = next(
                stage
                for stage in brew["process"]["stages"]
                if stage["name"] == "cooling"
            )
            del stage["default_start_temperature"]
            with store.transaction():
                store.update(
                    "batch",
                    self.batch_id,
                    legacy,
                    summary={},
                    expected_revision=cooling.revision,
                )

        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            restored = journal.read(self.batch_id)
            self.assertEqual(restored.payload["brew"]["journal"][-1], point)
            commented = journal.correct_entry(
                self.batch_id,
                point["id"],
                {"text": "start", "value": point["value"]},
                expected_revision=restored.revision,
                observed_at=_SECOND,
            )
            self.assertTrue(commented.payload["brew"]["journal"][-1]["automatic"])
            converted = journal.correct_entry(
                self.batch_id,
                point["id"],
                {"value": {"value": 212, "unit": "F"}},
                expected_revision=commented.revision,
                observed_at=_SECOND,
            )
            self.assertTrue(converted.payload["brew"]["journal"][-1]["automatic"])
            transfer = journal.execute(
                self.batch_id,
                "finish_cooling",
                {},
                expected_revision=converted.revision,
                occurred_at=_FIRST,
            )
            self.assertEqual(
                wort_temperature_default(transfer.payload, observed_at=_FIRST),
                {"value": 20, "unit": "C"},
            )
            actual = {"value": 94, "unit": "C"}
            corrected = journal.correct_entry(
                self.batch_id,
                point["id"],
                {"value": actual},
                expected_revision=transfer.revision,
                observed_at=_FIRST,
            )
            self.assertNotIn("automatic", corrected.payload["brew"]["journal"][-2])
            self.assertEqual(
                wort_temperature_default(corrected.payload, observed_at=_FIRST), actual
            )

    def test_rejected_measurements_do_not_prevent_finishing_cooling(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            volume = {"value": {"value": 25, "unit": "l"}}
            for revision, (name, payload) in enumerate(
                (
                    ("start_mash", {}),
                    ("start_boil", {}),
                    ("measure_start_volume", volume),
                    ("measure_volume", volume),
                ),
                start=1,
            ):
                journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=_FIRST,
                )

            self.assertIn(
                AvailableTransition("finish_boil", "cooling", ("measure_end_volume",)),
                journal.inspect_commands(self.batch_id).payload,
            )
            before = store.read("batch", self.batch_id)
            with self.assertRaises(StageExitConfirmationRequired) as raised:
                journal.execute(
                    self.batch_id,
                    "finish_boil",
                    {},
                    expected_revision=5,
                    occurred_at=_FIRST,
                )
            self.assertEqual(raised.exception.actions, ("measure_end_volume",))
            self.assertEqual(store.read("batch", self.batch_id), before)
            cooling = journal.execute(
                self.batch_id,
                "finish_boil",
                {},
                expected_revision=5,
                occurred_at=_FIRST,
                confirm_skips=True,
            )
            self.assertIn(
                AvailableTransition("finish_cooling", "transfer"),
                journal.inspect_commands(self.batch_id).payload,
            )
            before = store.read("batch", self.batch_id)
            with self.assertRaises(DocumentValidationError):
                journal.execute(
                    self.batch_id,
                    "measure_temperature",
                    {"value": {"value": 18, "unit": "l"}},
                    expected_revision=cooling.revision,
                    occurred_at=_SECOND,
                )
            with self.assertRaisesRegex(ValueError, "Unexpected measurement payload"):
                journal.execute(
                    self.batch_id,
                    "measure_temperature",
                    {"value": {"value": 18, "unit": "C"}, "metric": "volume"},
                    expected_revision=cooling.revision,
                    occurred_at=_SECOND,
                )
            self.assertEqual(store.read("batch", self.batch_id), before)
            journal.execute(
                self.batch_id,
                "finish_cooling",
                {},
                expected_revision=cooling.revision,
                occurred_at=_FIRST,
            )
        self.assertEqual(
            restore_stage(self._read_brew()), StageState("transfer", _FIRST)
        )

    def test_transfers_and_current_residual_follow_the_journal(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            revision = 1

            def execute(
                name: str,
                payload: Mapping[str, object],
                occurred_at: datetime = _FIRST,
            ) -> StartedBrew:
                nonlocal revision
                accepted = journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=occurred_at,
                    confirm_skips=name == "finish_boil",
                )
                revision = accepted.revision
                brew = accepted.payload["brew"]
                assert "started_at" in brew
                return brew

            def assert_exit_warnings(*actions: str) -> None:
                self.assertIn(
                    AvailableTransition("finish_brew", "completed", actions),
                    journal.inspect_commands(self.batch_id).payload,
                )

            for command in (
                "start_mash",
                "start_boil",
                "finish_boil",
                "finish_cooling",
            ):
                execute(command, {})
            assert_exit_warnings("record_transfer", "measure_residual")

            before = store.read("batch", self.batch_id)
            for invalid in (
                {"volume": _tempered(0, 20)},
                {"volume": _tempered(14, 20), "fermentation_device_id": ""},
            ):
                with self.assertRaises(DocumentValidationError):
                    execute("record_transfer", invalid)
                self.assertEqual(store.read("batch", self.batch_id), before)

            volume = {"volume": _tempered(14, 20)}
            execute(
                "record_transfer", {**volume, "fermentation_device_id": "fermenter"}
            )
            execute("measure_residual", {"value": _tempered(1.5, 20)})
            brew = execute("record_transfer", {"volume": _tempered(14, 40)}, _SECOND)
            self.assertAlmostEqual(transferred_volume_l(brew), 27.91599, places=5)
            self.assertEqual(current_residual_l(brew), 1.5)
            self.assertEqual(brew["journal"][-1]["occurred_at"], _SECOND.isoformat())
            self.assertEqual(
                [
                    entry.get("fermentation_device_id")
                    for entry in brew["journal"]
                    if entry["type"] == "transfer"
                ],
                ["fermenter", None],
            )
            assert_exit_warnings()

            brew = execute("record_transfer", volume)
            self.assertIsNone(current_residual_l(brew))
            assert_exit_warnings("measure_residual")

            brew = execute("measure_residual", {"value": _tempered(1, 20)}, _SECOND)
            self.assertIsNone(current_residual_l(brew))
            assert_exit_warnings("measure_residual")

            brew = execute("measure_residual", {"value": _tempered(0, 20)})
            self.assertEqual(current_residual_l(brew), 0)
            assert_exit_warnings()
            execute("finish_brew", {})
