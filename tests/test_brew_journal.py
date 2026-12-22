"""Exercise the brew journal against a real SQLite document store."""

import json
import sqlite3
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest import TestCase
from unittest.mock import patch

from custom_components.brewery.adapters.boil_conditions import (
    boil_conditions_form,
    boil_conditions_from_form,
)
from custom_components.brewery.adapters.mash_water import (
    mash_water_form,
    mash_water_from_form,
)
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from custom_components.brewery.domain.density import (
    DensityUnavailable,
    extract_from_sg,
    gravity_sg,
)
from custom_components.brewery.domain.density_pairs import wort_correction_factors
from custom_components.brewery.domain.efsm import (
    ActionAvailability,
    AvailableTransition,
    CommandUnavailable,
    StageExitConfirmationRequired,
    StageState,
)
from custom_components.brewery.domain.efsm.journal import restore_stage
from custom_components.brewery.domain.efsm.journal_corrections import (
    boil_addition_durations,
    stage_intervals,
)
from custom_components.brewery.domain.efsm.report_measurements import (
    actual_mash_water,
    boil_checkpoint,
)
from custom_components.brewery.domain.efsm.sparge import sparge_progress
from custom_components.brewery.domain.efsm.transfer import (
    current_residual_l,
    transferred_volume_l,
    wort_temperature_default,
)
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    RevisionConflictError,
    StoredDocument,
    open_document_store,
)
from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l
from custom_components.brewery.models.generated.batch import Batch
from custom_components.brewery.models.generated.brew import StartedBrew
from custom_components.brewery.models.generated.process import Action
from custom_components.brewery.models.generated.tempered_volume import (
    TemperedVolumeType,
)
from scripts.catalog_validation.schemas import SCHEMAS

_START = datetime(2026, 12, 5, 10, tzinfo=UTC)
_FIRST = _START + timedelta(minutes=10)
_SECOND = _START + timedelta(minutes=5)


def _tempered(liters: float, celsius: float) -> TemperedVolumeType:
    return {
        "volume": {"value": liters, "unit": "l"},
        "temperature": {"value": celsius, "unit": "C"},
    }


class NoteHandler:
    def validate(self, action: Action) -> None:
        pass

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object]:
        return {}

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        return False

    def execute(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        return {"type": "note", "text": payload["text"]}


class MutatingNoteHandler(NoteHandler):
    def execute(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        brew = context["brew"]
        assert "started_at" in brew
        brew["process"]["stages"][0]["commands"][0]["name"] = "changed_command"
        brew["journal"].clear()
        return {"type": "note", "text": payload["text"]}


class BrewJournalTest(TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = DocumentLoader(SCHEMAS)

    def setUp(self) -> None:
        self.path = Path(self.enterContext(TemporaryDirectory())) / "brewery.db"
        batch = json.loads((SCHEMAS / "batch.json").read_text())["examples"][0]
        self.batch_id = batch["id"]
        batch["brew"] = {
            "planned_at": _START.isoformat(),
            "started_at": _START.isoformat(),
            "recipe": json.loads((SCHEMAS / "recipe.json").read_text())["examples"][0],
            "process": {
                "initial_stage": "preparation",
                "stages": [
                    {
                        "name": "preparation",
                        "commands": [{"name": "start_mash", "to": "mashing"}],
                    },
                    {
                        "name": "mashing",
                        "commands": [
                            {"name": "finish_mash", "to": "completed"},
                            {"name": "start_lautering", "to": "lautering"},
                            {"name": "start_boil", "to": "boil"},
                        ],
                    },
                    {"name": "completed"},
                ],
                "common_commands": [
                    {"name": "add_note", "type": "note", "on_stage_exit": "allow"}
                ],
            },
            "journal": [],
            "instruments": [
                {
                    "name": "test_hydrometer",
                    "metric": "density",
                    "principle": "hydrometer",
                    "unit": "sg",
                    "reading": {"minimum": 0.99, "maximum": 1.15},
                    "resolution": 0.001,
                    "recommended_c": {"minimum": 19, "maximum": 20},
                    "correction": {
                        "type": "table",
                        "range_c": {"minimum": 19, "maximum": 20},
                        "reference_c": 20,
                        "temperatures_c": [19, 20],
                        "offsets": [[-0.001], [0]],
                    },
                    "sources": ["https://example.test/fixture"],
                }
            ],
        }
        catalog = json.loads(
            (
                Path(__file__).parent
                / "fixtures"
                / "process-with-separate-measurements.json"
            ).read_text()
        )
        stages = {stage["name"]: stage for stage in catalog["stages"]}
        process = batch["brew"]["process"]
        process["stages"][1]["commands"].extend(
            command
            for command in stages["mashing"]["commands"]
            if command.get("type") == "measurement"
        )
        for name in ("lautering", "boil", "cooling"):
            process["stages"].append(
                {
                    "name": name,
                    "commands": [
                        command
                        for command in stages[name]["commands"]
                        if "to" in command
                        or command.get("type")
                        in {
                            "boil_conditions",
                            "measurement",
                            "portioned_addition",
                            "top_up_water",
                        }
                    ],
                }
            )
        process["stages"].append(stages["transfer"])
        process["stages"].append({"name": "pre_boil"})
        catalog_profiles = self.loader.instruments(
            (SCHEMAS.parent / "data" / "instruments.json").read_text(encoding="utf-8")
        )
        batch["brew"]["instruments"].extend(catalog_profiles.values())
        with open_document_store(self.path) as store:
            store.insert(
                "batch", self.batch_id, self.loader.batch_payload(batch), summary={}
            )

    def _read_brew(self) -> StartedBrew:
        with open_document_store(self.path) as store:
            current = store.read("batch", self.batch_id)
        assert current is not None
        brew = self.loader.batch_payload(current.payload)["brew"]
        assert "started_at" in brew
        return brew

    def test_restore_empty_journal_and_replay_backdated_transition(self) -> None:
        self.assertEqual(
            restore_stage(self._read_brew()), StageState("preparation", _START)
        )
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            first = journal.execute(
                self.batch_id, "start_mash", {}, expected_revision=1, occurred_at=_FIRST
            )
            note = journal.execute(
                self.batch_id,
                "add_note",
                {"text": "Mash stirred"},
                expected_revision=first.revision,
                occurred_at=_FIRST + timedelta(minutes=1),
            )

        brew = self._read_brew()
        self.assertEqual(restore_stage(brew), StageState("mashing", _FIRST))
        transition, entry = brew["journal"]
        self.assertEqual(
            transition,
            {
                "id": transition["id"],
                "type": "transition",
                "stage": "preparation",
                "to": "mashing",
                "occurred_at": _FIRST.isoformat(),
            },
        )
        self.assertEqual(entry["stage"], "mashing")
        self.assertEqual(entry["type"], "note")
        self.assertEqual(entry["text"], "Mash stirred")
        self.assertNotEqual(transition["id"], entry["id"])

        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            journal.execute(
                self.batch_id,
                "finish_mash",
                {},
                expected_revision=note.revision,
                occurred_at=_SECOND,
            )
        self.assertEqual(
            restore_stage(self._read_brew()), StageState("completed", _SECOND)
        )

    def test_handler_mutations_do_not_change_saved_brew(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": MutatingNoteHandler()})
            first = journal.execute(
                self.batch_id, "start_mash", {}, expected_revision=1, occurred_at=_FIRST
            )
            previous = self._read_brew()
            result = journal.execute(
                self.batch_id,
                "add_note",
                {"text": "Mash stirred"},
                expected_revision=first.revision,
                occurred_at=_SECOND,
            )
            saved = store.read("batch", self.batch_id)

        assert saved is not None
        self.assertEqual(saved.revision, first.revision + 1)
        self.assertEqual(result.revision, saved.revision)
        brew = self._read_brew()
        notes = brew["journal"]
        self.assertEqual(len(notes), len(previous["journal"]) + 1)
        self.assertEqual(
            {**brew, "journal": notes[:-1]},
            previous,
        )
        self.assertEqual(notes[-1]["type"], "note")
        self.assertEqual(notes[-1]["text"], "Mash stirred")
        self.assertEqual(restore_stage(brew), StageState("mashing", _FIRST))

    def test_rejected_commands_leave_document_unchanged(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            before = store.read("batch", self.batch_id)
            with self.assertRaises(CommandUnavailable):
                journal.execute(
                    self.batch_id,
                    "finish_mash",
                    {},
                    expected_revision=1,
                    occurred_at=_FIRST,
                )
            with self.assertRaises(DocumentValidationError):
                journal.execute(
                    self.batch_id,
                    "add_note",
                    {"text": ""},
                    expected_revision=1,
                    occurred_at=_FIRST,
                )
            self.assertEqual(store.read("batch", self.batch_id), before)

            assert before is not None
            # Write an invalid input through the raw store, bypassing the loader.
            with store.transaction():
                revision = store.replace(
                    "batch",
                    self.batch_id,
                    {**before.payload, "clarifications": {"milling_indices": [True]}},
                    expected_revision=before.revision,
                    summary={},
                )
            invalid = store.read("batch", self.batch_id)
            with self.assertRaisesRegex(
                DocumentValidationError, r"\$\.clarifications\.milling_indices\[0\]"
            ):
                journal.execute(
                    self.batch_id,
                    "add_note",
                    {"text": "No write"},
                    expected_revision=revision,
                    occurred_at=_FIRST,
                )
            self.assertEqual(store.read("batch", self.batch_id), invalid)

    def test_sqlite_numeric_literals_survive_command_validation(self) -> None:
        key = ("batch", self.batch_id)
        select = (
            "SELECT payload, revision, summary FROM documents"
            " WHERE document_type = ? AND document_id = ?"
        )
        update = (
            "UPDATE documents SET payload = ?"
            " WHERE document_type = ? AND document_id = ?"
        )
        with (
            closing(sqlite3.connect(self.path, autocommit=True)) as connection,
            open_document_store(self.path) as store,
        ):
            payload, revision, _ = connection.execute(select, key).fetchone()
            batch = json.loads(payload)
            batch["clarifications"] = {"milling_indices": ["INDEX_TOKEN"]}
            recipe = batch["brew"]["recipe"]["beerjson"]
            recipe["batch_size"] = {"value": "VOLUME_TOKEN", "unit": "l"}
            raw = json.dumps(batch).replace('"VOLUME_TOKEN"', "9007199254740993.0")
            connection.execute(
                update, (raw.replace('"INDEX_TOKEN"', "1.0000000000000001"), *key)
            )
            before = connection.execute(select, key).fetchone()
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            with self.assertRaises(DocumentValidationError) as error:
                journal.execute(
                    self.batch_id,
                    "add_note",
                    {"text": "No write"},
                    expected_revision=revision,
                    occurred_at=_FIRST,
                )
            self.assertEqual(
                error.exception.path, "$.clarifications.milling_indices[0]"
            )
            self.assertEqual(connection.execute(select, key).fetchone(), before)

            connection.execute(update, (raw.replace('"INDEX_TOKEN"', "0"), *key))
            loaded = journal.read(self.batch_id)
            brew = loaded.payload["brew"]
            assert "recipe" in brew
            size = brew["recipe"]["beerjson"]["batch_size"]
            self.assertEqual(size, {"value": 9007199254740993, "unit": "l"})
            self.assertIs(type(size["value"]), int)

            journal.execute(
                self.batch_id,
                "add_note",
                {"text": "Valid write"},
                expected_revision=revision,
                occurred_at=_FIRST,
            )
            stored, new_revision, _ = connection.execute(select, key).fetchone()
            self.assertEqual(new_revision, revision + 1)
            size = json.loads(stored)["brew"]["recipe"]["beerjson"]["batch_size"]
            self.assertEqual(size, {"value": 9007199254740993, "unit": "l"})
            self.assertIs(type(size["value"]), int)

    def _preparation_journal(
        self, store: DocumentStore, *, required_equipment: bool = False
    ) -> BrewJournal:
        current = store.read("batch", self.batch_id)
        assert current is not None
        batch = self.loader.batch_payload(current.payload)
        brew = batch["brew"]
        assert "started_at" in brew
        batch.pop("clarifications", None)
        process = brew["process"]
        process["stages"][0]["commands"].extend(
            [
                {
                    "name": "attach_chiller",
                    "type": "confirm_operation",
                    "applicable_when": "/cooling/uses_immersion_chiller",
                    "on_stage_exit": "warn",
                },
                {
                    "name": "check_equipment",
                    "type": "confirm_operation",
                    "prerequisites": ["attach_chiller"],
                    "on_stage_exit": "block" if required_equipment else "warn",
                },
                {
                    "name": "clean_equipment",
                    "type": "confirm_operation",
                    "prerequisites": ["check_equipment"],
                    "on_stage_exit": "warn",
                },
            ]
        )
        process["stages"].append({"name": "cancelled"})
        process["common_commands"].append({"name": "cancel", "to": "cancelled"})
        with store.transaction():
            store.update(
                "batch",
                self.batch_id,
                batch,
                summary={},
                expected_revision=current.revision,
            )
        return BrewJournal(store, self.loader, {"note": NoteHandler()})

    def test_exit_confirmation_uses_current_revision_and_applicable_actions(
        self,
    ) -> None:
        with open_document_store(self.path) as store:
            journal = self._preparation_journal(store)
            view = journal.inspect_commands(self.batch_id)
            self.assertEqual(
                [
                    (action.name, action.status)
                    for action in view.payload
                    if isinstance(action, ActionAvailability)
                ],
                [
                    ("attach_chiller", "not_applicable"),
                    ("check_equipment", "available"),
                    ("clean_equipment", "blocked"),
                    ("add_note", "available"),
                ],
            )
            self.assertEqual(
                [
                    command
                    for command in view.payload
                    if isinstance(command, AvailableTransition)
                ],
                [
                    AvailableTransition(
                        "start_mash", "mashing", ("check_equipment", "clean_equipment")
                    ),
                    AvailableTransition("cancel", "cancelled"),
                ],
            )
            before = store.read("batch", self.batch_id)
            for name in ("attach_chiller", "clean_equipment"):
                with self.assertRaises(CommandUnavailable):
                    journal.execute(
                        self.batch_id,
                        name,
                        {},
                        expected_revision=view.revision,
                        occurred_at=_FIRST,
                    )
            with self.assertRaises(StageExitConfirmationRequired) as warning:
                journal.execute(
                    self.batch_id,
                    "start_mash",
                    {},
                    expected_revision=view.revision,
                    occurred_at=_FIRST,
                )
            self.assertEqual(
                warning.exception.actions, ("check_equipment", "clean_equipment")
            )
            self.assertEqual(store.read("batch", self.batch_id), before)
            checked = journal.execute(
                self.batch_id,
                "check_equipment",
                {},
                expected_revision=view.revision,
                occurred_at=_FIRST,
            )
            self.assertEqual(
                [
                    (action.name, action.status)
                    for action in journal.inspect_commands(self.batch_id).payload
                    if isinstance(action, ActionAvailability)
                ][1:3],
                [("check_equipment", "completed"), ("clean_equipment", "available")],
            )
            with self.assertRaises(CommandUnavailable):
                journal.execute(
                    self.batch_id,
                    "check_equipment",
                    {},
                    expected_revision=checked.revision,
                    occurred_at=_FIRST,
                )
            with self.assertRaises(RevisionConflictError):
                journal.execute(
                    self.batch_id,
                    "start_mash",
                    {},
                    expected_revision=view.revision,
                    occurred_at=_FIRST,
                    confirm_skips=True,
                )
            with self.assertRaises(StageExitConfirmationRequired) as refreshed:
                journal.execute(
                    self.batch_id,
                    "start_mash",
                    {},
                    expected_revision=checked.revision,
                    occurred_at=_FIRST,
                )
            self.assertEqual(refreshed.exception.actions, ("clean_equipment",))
            journal.execute(
                self.batch_id,
                "start_mash",
                {},
                expected_revision=checked.revision,
                occurred_at=_FIRST,
                confirm_skips=True,
            )

        brew = self._read_brew()
        operation, transition = brew["journal"]
        self.assertEqual(
            operation,
            {
                "type": "operation_completed",
                "action": "check_equipment",
                "stage": "preparation",
                "id": operation["id"],
                "occurred_at": _FIRST.isoformat(),
            },
        )
        self.assertEqual(transition["type"], "transition")
        self.assertEqual(restore_stage(brew).stage, "mashing")

    def test_required_measurement_in_alternative_process(self) -> None:
        with open_document_store(self.path) as store:
            journal = self._preparation_journal(store)
            current = journal.read(self.batch_id)
            batch = current.payload
            brew = batch["brew"]
            assert "started_at" in brew
            source = next(
                stage for stage in brew["process"]["stages"] if stage["name"] == "boil"
            )
            required = next(
                action
                for action in source["commands"]
                if action["name"] == "measure_end_volume"
            )
            preparation = brew["process"]["stages"][0]
            preparation["commands"].extend(
                [
                    {**required, "on_stage_exit": "block"},
                    {
                        "name": "measure_other_volume",
                        "type": "measurement",
                        "parameters": {"metric": "volume", "checkpoint": "start"},
                        "on_stage_exit": "allow",
                    },
                ]
            )
            preparation["commands"][0] = {"name": "finish_trial", "to": "completed"}
            prep_commands = preparation["commands"]
            for command in prep_commands:
                if command["name"] == "attach_chiller":
                    assert "on_stage_exit" in command
                    command["on_stage_exit"] = "block"
            brew["process"]["stages"] = [
                preparation,
                {"name": "completed"},
                {"name": "cancelled"},
            ]
            with store.transaction():
                stored = store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )

            def inspect_transition() -> AvailableTransition:
                return next(
                    command
                    for command in journal.inspect_commands(self.batch_id).payload
                    if isinstance(command, AvailableTransition)
                    and command.name == "finish_trial"
                )

            def execute(name: str, revision: int, *, confirm: bool = False) -> int:
                payload = (
                    {"value": _tempered(10, 20)} if name == required["name"] else {}
                )
                return journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=_FIRST,
                    confirm_skips=confirm,
                ).revision

            revision = stored.revision
            self.assertEqual(inspect_transition().blocking_actions, (required["name"],))
            self.assertEqual(
                inspect_transition().skipped_actions,
                ("check_equipment", "clean_equipment"),
            )
            with self.assertRaises(CommandUnavailable):
                execute("finish_trial", revision, confirm=True)
            revision = execute(required["name"], revision)
            measured = journal.read(self.batch_id).payload["brew"]
            assert "started_at" in measured
            entry_id = measured["journal"][-1]["id"]
            self.assertEqual(inspect_transition().blocking_actions, ())

            changed = journal.correct_entry(
                self.batch_id,
                entry_id,
                {"checkpoint": "start"},
                expected_revision=revision,
                observed_at=_FIRST,
            )
            self.assertEqual(inspect_transition().blocking_actions, (required["name"],))
            with self.assertRaises(RevisionConflictError):
                execute("finish_trial", revision, confirm=True)
            revision = journal.correct_entry(
                self.batch_id,
                entry_id,
                {"checkpoint": "end"},
                expected_revision=changed.revision,
                observed_at=_FIRST,
            ).revision
            with self.assertRaises(StageExitConfirmationRequired):
                execute("finish_trial", revision)
            revision = execute("finish_trial", revision, confirm=True)

            before = journal.read(self.batch_id)
            with self.assertRaises(CommandUnavailable):
                journal.correct_entry(
                    self.batch_id,
                    entry_id,
                    {"checkpoint": "start"},
                    expected_revision=revision,
                    observed_at=_FIRST,
                )
            with self.assertRaises(CommandUnavailable):
                journal.delete_entry(
                    self.batch_id,
                    entry_id,
                    expected_revision=revision,
                    observed_at=_FIRST,
                )
            self.assertEqual(journal.read(self.batch_id), before)
            corrected = journal.correct_entry(
                self.batch_id,
                entry_id,
                {"value": _tempered(11, 20), "text": "Checked"},
                expected_revision=revision,
                observed_at=_FIRST,
            )
            updated = corrected.payload["brew"]
            assert "started_at" in updated
            previous = before.payload["brew"]
            assert "started_at" in previous
            self.assertEqual(updated["journal"][-1], previous["journal"][-1])
            self.assertEqual(restore_stage(updated), StageState("completed", _FIRST))

    def test_cancel_appends_transition_with_unfinished_operations(self) -> None:
        with open_document_store(self.path) as store:
            journal = self._preparation_journal(store, required_equipment=True)
            revision = journal.inspect_commands(self.batch_id).revision
            note = journal.execute(
                self.batch_id,
                "add_note",
                {"text": "Cancelled by brewer"},
                expected_revision=revision,
                occurred_at=_FIRST,
            )
            journal.execute(
                self.batch_id,
                "cancel",
                {},
                expected_revision=note.revision,
                occurred_at=_FIRST,
            )
        brew = self._read_brew()
        self.assertEqual(
            [entry["type"] for entry in brew["journal"]], ["note", "transition"]
        )
        self.assertEqual(restore_stage(brew).stage, "cancelled")

    def test_competing_requests_for_one_revision_append_once(self) -> None:
        ready = Barrier(2, timeout=5)

        def submit() -> int | None:
            with open_document_store(self.path) as store:
                journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
                ready.wait()
                try:
                    return journal.execute(
                        self.batch_id,
                        "add_note",
                        {"text": "Mash stirred"},
                        expected_revision=1,
                        occurred_at=_FIRST,
                    ).revision
                except RevisionConflictError:
                    return None

        with ThreadPoolExecutor(max_workers=2) as pool:
            requests = [pool.submit(submit), pool.submit(submit)]
            self.assertCountEqual([request.result() for request in requests], [None, 2])
        self.assertEqual(len(self._read_brew()["journal"]), 1)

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

    def test_manual_top_up_invalidates_end_volume_in_event_order(self) -> None:
        volume = {"value": {"value": 20, "unit": "l"}}
        added = {"volume": _tempered(2, 35)}
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            for revision, (name, payload) in enumerate(
                (
                    ("start_mash", {}),
                    ("start_boil", {}),
                    ("measure_start_volume", volume),
                    ("measure_end_volume", volume),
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

            before = store.read("batch", self.batch_id)
            assert before is not None
            before_progress = sparge_progress(self.loader.batch_payload(before.payload))
            view = journal.inspect_commands(self.batch_id, observed_at=_FIRST)
            offer = next(
                item.command
                for item in view.payload
                if isinstance(item, ActionAvailability)
                and item.name == "add_top_up_water"
            )
            assert offer is not None
            self.assertEqual(
                offer.parameters["default_temperature"], {"value": 20, "unit": "C"}
            )

            with self.assertRaises(DocumentValidationError):
                journal.execute(
                    self.batch_id,
                    "add_top_up_water",
                    {"volume": _tempered(0, 35)},
                    expected_revision=view.revision,
                    occurred_at=_FIRST,
                )

            result = journal.execute(
                self.batch_id,
                "add_top_up_water",
                added,
                expected_revision=view.revision,
                occurred_at=_FIRST,
            )
            self.assertEqual(result.revision, view.revision + 1)
            self.assertEqual(sparge_progress(result.payload), before_progress)
            self.assertIn(
                AvailableTransition("finish_boil", "cooling", ("measure_end_volume",)),
                journal.inspect_commands(self.batch_id, observed_at=_FIRST).payload,
            )
            journal.execute(
                self.batch_id,
                "measure_end_volume",
                volume,
                expected_revision=result.revision,
                occurred_at=_FIRST,
            )
            self.assertIn(
                AvailableTransition("finish_boil", "cooling"),
                journal.inspect_commands(self.batch_id, observed_at=_FIRST).payload,
            )

        entry = self._read_brew()["journal"][-2]
        self.assertEqual(entry["type"], "top_up_water_added")
        assert entry["type"] == "top_up_water_added"
        self.assertEqual(entry["volume"], added["volume"])

    def test_top_up_recommends_only_from_current_comparable_readings(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            brew["recipe"]["beerjson"]["original_gravity"] = {
                "value": 1.05,
                "unit": "sg",
            }
            with store.transaction():
                store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )

            def submit(
                name: str, payload: Mapping[str, object], when: datetime = _FIRST
            ) -> None:
                current = store.read("batch", self.batch_id)
                assert current is not None
                journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=current.revision,
                    occurred_at=when,
                )

            def recommendation(observed_at: datetime = _FIRST) -> float | None:
                commands = journal.inspect_commands(
                    self.batch_id, observed_at=observed_at
                ).payload
                offer = next(
                    item.command
                    for item in commands
                    if isinstance(item, ActionAvailability)
                    and item.name == "add_top_up_water"
                )
                assert offer is not None
                recommended = offer.parameters.get("recommended_top_up_volume")
                if recommended is None:
                    return None
                assert isinstance(recommended, dict)
                self.assertEqual(recommended["temperature"], {"value": 20, "unit": "C"})
                self.assertEqual(recommended["volume"]["unit"], "l")
                return recommended["volume"]["value"]

            def density(
                value: float, unit: str, temperature: float, scale: str = "C"
            ) -> None:
                submit(
                    "measure_density",
                    {
                        "value": {"value": value, "unit": unit},
                        "instrument": "test_hydrometer"
                        if unit == "sg"
                        else "refractometer_brix_atc_32",
                        "temperature": {"value": temperature, "unit": scale},
                    },
                )

            submit("start_mash", {})
            submit("start_boil", {})
            hot_l = recalculate_volume_l(20, 20, 100)
            submit("measure_volume", {"value": {"value": hot_l, "unit": "l"}})
            density(1.06, "sg", 21)
            self.assertIsNone(recommendation())
            density(13, "brix", 31)
            self.assertIsNone(recommendation())
            density(1.05, "sg", 20)
            self.assertIsNone(recommendation())
            density(1.06, "sg", 68, "F")
            self.assertAlmostEqual(recommendation(), 4)
            submit(
                "measure_start_density",
                {
                    "instrument": "test_hydrometer",
                    "value": {"unit": "sg", "value": 1.10},
                    "temperature": {"unit": "C", "value": 20},
                },
            )
            self.assertAlmostEqual(recommendation(), 4)
            submit(
                "measure_density",
                {
                    "instrument": "as2_0_10",
                    "value": {"unit": "brix", "value": 4.99},
                    "temperature": {"unit": "C", "value": 15},
                },
            )
            self.assertIsNone(recommendation())
            brew = self._read_brew()
            measurement = brew["journal"][-1]
            self.assertEqual(measurement["value"], {"unit": "brix", "value": 4.99})
            self.assertNotIn("sg", measurement)
            with patch(
                "custom_components.brewery.documents.instruments._CATALOG",
                self.path.with_name("empty_instruments.json"),
            ) as catalog_path:
                catalog_path.write_text('{"profiles":[]}', encoding="utf-8")
                density(1.06, "sg", 20)
                self.assertAlmostEqual(recommendation(), 4)
            self.assertIsNone(recommendation(_SECOND))

            # An edit of the primary reading must affect the next projection.
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            volume_entry = brew["journal"][2]
            assert volume_entry["type"] == "measurement"
            assert volume_entry["metric"] == "volume"
            volume_entry["value"] = _tempered(20, 20)
            with store.transaction():
                store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )
            self.assertAlmostEqual(recommendation(), 4)

            for instrument in ("hydrometer_sg_20c", "stevenson_reeves_s1500"):
                sample = {
                    "instrument": instrument,
                    "value": {"unit": "sg", "value": 1.06},
                    "temperature": {"unit": "F", "value": 68},
                }
                submit("measure_density", sample)
                self.assertAlmostEqual(recommendation(), 4)
                off_reference = {"unit": "C", "value": 21}
                submit("measure_density", {**sample, "temperature": off_reference})
                self.assertIsNone(recommendation())
                entry = self._read_brew()["journal"][-1]
                self.assertEqual(entry["temperature"], off_reference)

            saber = {
                "instrument": "kegland_kl25072",
                "value": {"unit": "brix", "value": extract_from_sg(1.06) * 1.04},
                "temperature": {"unit": "C", "value": 30},
            }
            submit("measure_density", saber)
            self.assertAlmostEqual(recommendation(), 4)
            warmer = {"unit": "C", "value": 30.0125}
            submit("measure_density", {**saber, "temperature": warmer})
            self.assertIsNone(recommendation())
            fact = self._read_brew()["journal"][-1]
            self.assertEqual(fact["value"], saber["value"])
            self.assertEqual(fact["temperature"], warmer)

            submit("add_top_up_water", {"volume": _tempered(2, 35)})
            self.assertIsNone(recommendation())
            density(1.055, "sg", 20)
            self.assertIsNone(recommendation())
            next_hot_l = recalculate_volume_l(22, 20, 100)
            later = _FIRST + timedelta(minutes=1)
            submit(
                "measure_volume", {"value": {"value": next_hot_l, "unit": "l"}}, later
            )
            self.assertIsNone(recommendation())
            self.assertAlmostEqual(recommendation(later), 2.2)
            submit("measure_volume", {"value": {"value": next_hot_l, "unit": "l"}})
            self.assertAlmostEqual(recommendation(), 2.2)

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

    def test_boil_checkpoint_follow_checkpoint_and_event_order(self) -> None:
        density = {
            "instrument": "test_hydrometer",
            "value": {"value": 1.061, "unit": "sg"},
            "temperature": {"value": 19, "unit": "C"},
        }
        volume = {"value": {"value": recalculate_volume_l(20, 20, 100), "unit": "l"}}
        with open_document_store(self.path) as store:
            self._submit_boil_command(store, "start_mash", {})
            self._submit_boil_command(store, "start_boil", {})
            for name, payload in (
                ("measure_start_volume", volume),
                ("measure_density", density),
                ("measure_end_volume", volume),
            ):
                self._submit_boil_command(store, name, payload)
            brew = self._read_brew()
            self.assertFalse(boil_checkpoint(brew, "start").paired)
            self.assertFalse(boil_checkpoint(brew, "end").paired)

            self._submit_boil_command(store, "measure_start_density", density)
            self._submit_boil_command(store, "measure_end_density", density)
            self._submit_boil_command(
                store, "add_top_up_water", {"volume": _tempered(2, 20)}
            )
            brew = self._read_brew()
            self.assertTrue(boil_checkpoint(brew, "start").paired)
            self.assertFalse(boil_checkpoint(brew, "end").paired)
            self._submit_boil_command(store, "measure_end_density", density)
            self.assertFalse(boil_checkpoint(self._read_brew(), "end").paired)
            self._submit_boil_command(store, "measure_end_volume", volume)
            brew = self._read_brew()
            pair = boil_checkpoint(brew, "end")
            assert pair.paired
            assert pair.volume is not None
            assert pair.density is not None
            self.assertAlmostEqual(pair.volume.liters_at(20), 20)
            self.assertAlmostEqual(pair.density.sg, 1.060)

            # A correction to the same instant, in another timezone, keeps journal order.
            addition = next(
                entry
                for entry in brew["journal"]
                if entry["type"] == "top_up_water_added"
            )
            addition["occurred_at"] = _FIRST.astimezone(
                timezone(timedelta(hours=5))
            ).isoformat()
            self.assertTrue(boil_checkpoint(brew, "end").paired)
            # Moving the addition after the readings invalidates the previously valid pair.
            addition["occurred_at"] = (_FIRST + timedelta(seconds=1)).isoformat()
            self.assertFalse(boil_checkpoint(brew, "end").paired)

            addition["occurred_at"] = _FIRST.isoformat()
            brew["journal"].insert(
                -1,
                {
                    "type": "ingredient_added",
                    "id": "boil-addition",
                    "stage": "boil",
                    "occurred_at": _FIRST.isoformat(),
                    "ingredient_kind": "miscellaneous",
                    "recipe_addition_index": 0,
                },
            )
            self.assertFalse(boil_checkpoint(brew, "end").paired)

    def test_boil_start_pair_survives_partial_repeats_after_addition(self) -> None:
        start = _FIRST.replace(hour=12, minute=0)
        after_addition = start + timedelta(minutes=31)
        initial_volume = {"value": {"value": 25, "unit": "l"}}
        repeated_volume = {"value": {"value": 27, "unit": "l"}}
        initial_density = {
            "instrument": "test_hydrometer",
            "value": {"value": 1.050, "unit": "sg"},
            "temperature": {"value": 20, "unit": "C"},
        }
        repeated_density = {
            **initial_density,
            "value": {"value": 1.046, "unit": "sg"},
        }
        with open_document_store(self.path) as store:
            self._submit_boil_command(store, "start_mash", {})
            self._submit_boil_command(store, "start_boil", {})
            for name, payload, occurred_at in (
                ("measure_start_volume", initial_volume, start),
                (
                    "measure_start_density",
                    initial_density,
                    start + timedelta(minutes=1),
                ),
                (
                    "add_top_up_water",
                    {"volume": _tempered(2, 20)},
                    start + timedelta(minutes=30),
                ),
                ("measure_start_volume", repeated_volume, after_addition),
                ("measure_start_density", repeated_density, after_addition),
            ):
                self._submit_boil_command(store, name, payload, occurred_at=occurred_at)

        brew = self._read_brew()
        journal = brew["journal"]
        addition, last_volume, last_density = journal[-3:]
        for late in (last_volume, last_density):
            with self.subTest(late=late):
                brew["journal"] = [*journal[:-2], late]
                pair = boil_checkpoint(brew, "start")
                assert pair.paired
                assert pair.volume is not None
                assert pair.density is not None
                self.assertEqual(pair.volume.to_dict(), _tempered(25, 100))
                self.assertAlmostEqual(pair.density.sg, 1.050)

        # Both repeated readings at the same instant are later in journal order.
        addition["occurred_at"] = after_addition.astimezone(
            timezone(timedelta(hours=5))
        ).isoformat()
        brew["journal"] = journal
        pair = boil_checkpoint(brew, "start")
        assert pair.paired
        assert pair.volume is not None
        assert pair.density is not None
        self.assertEqual(pair.volume.to_dict(), _tempered(27, 100))
        self.assertAlmostEqual(pair.density.sg, 1.046)

        # Moving the addition between the initial readings breaks the initial pair.
        addition["occurred_at"] = (start + timedelta(seconds=30)).isoformat()
        brew["journal"] = [*journal[:-2], last_density]
        self.assertFalse(boil_checkpoint(brew, "start").paired)

        # At equal times append order still keeps opposite sides apart.
        addition["occurred_at"] = after_addition.isoformat()
        brew["journal"] = [*journal[:-5], last_density, addition, last_volume]
        self.assertFalse(boil_checkpoint(brew, "start").paired)

    def test_boil_conditions_are_atomic_and_suggested_in_observation_order(
        self,
    ) -> None:
        name = "record_boil_conditions"
        zero = {"power_w": 0, "lid_open": False}
        later = _FIRST + timedelta(minutes=5)
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})

            def submit(payload: Mapping[str, object], when: datetime = _FIRST) -> None:
                current = store.read("batch", self.batch_id)
                assert current is not None
                journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=current.revision,
                    occurred_at=when,
                )

            def parameters(when: datetime) -> Mapping[str, object]:
                [availability] = [
                    item
                    for item in journal.inspect_commands(
                        self.batch_id, observed_at=when
                    ).payload
                    if isinstance(item, ActionAvailability) and item.name == name
                ]
                assert availability.command is not None
                return availability.command.parameters

            with self.assertRaises(CommandUnavailable):
                submit(zero)
            self._submit_boil_command(store, "start_mash", {})
            self._submit_boil_command(store, "start_boil", {})
            self.assertEqual(parameters(_FIRST), {})
            self.assertEqual(boil_conditions_form(parameters(_FIRST))["data"], {})
            with self.assertRaises(ValueError):
                boil_conditions_from_form({"power_w": 0})

            submit({"power_w": 500.5, "lid_open": True})
            submit({"power_w": 800, "lid_open": True}, later)
            submit(zero, _FIRST.astimezone(timezone(timedelta(hours=5))))

            before = store.read("batch", self.batch_id)
            for invalid in (
                {"power_w": -1, "lid_open": False},
                {"power_w": float("inf"), "lid_open": False},
                {"power_w": float("nan"), "lid_open": True},
                {"power_w": True, "lid_open": False},
                {"power_w": 0},
                {"power_w": 0, "lid_open": "closed"},
            ):
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    submit(invalid)
                self.assertEqual(store.read("batch", self.batch_id), before)

            self.assertEqual(parameters(_FIRST - timedelta(seconds=1)), {})
            self.assertEqual(parameters(_FIRST), zero)
            self.assertEqual(parameters(later), {"power_w": 800, "lid_open": True})

            facts = [
                entry
                for entry in self._read_brew()["journal"]
                if entry["type"] == "boil_conditions"
            ]
            self.assertEqual([entry["power_w"] for entry in facts], [500.5, 800, 0])
            self.assertEqual(
                [entry["lid_open"] for entry in facts], [True, True, False]
            )
            self.assertEqual(len({entry["id"] for entry in facts}), 3)
            edit_form = boil_conditions_form(facts[-1])
            self.assertEqual(edit_form["data"], {"power_w": 0, "lid_open": "closed"})
            self.assertEqual(boil_conditions_from_form(edit_form["data"]), zero)
            self.assertEqual(
                boil_conditions_from_form({"power_w": 1250.5, "lid_open": "open"}),
                {"power_w": 1250.5, "lid_open": True},
            )

            self._submit_boil_command(
                store, "measure_start_volume", {"value": {"value": 20, "unit": "l"}}
            )
            self._submit_boil_command(
                store, "measure_end_volume", {"value": {"value": 20, "unit": "l"}}
            )
            self._submit_boil_command(store, "finish_boil", {})
            with self.assertRaises(CommandUnavailable):
                submit(zero, later)

    def _submit_boil_command(
        self,
        store: DocumentStore,
        name: str,
        payload: Mapping[str, object],
        *,
        occurred_at: datetime = _FIRST,
    ) -> None:
        current = store.read("batch", self.batch_id)
        assert current is not None
        BrewJournal(store, self.loader, {"note": NoteHandler()}).execute(
            self.batch_id,
            name,
            payload,
            expected_revision=current.revision,
            occurred_at=occurred_at,
        )

    def _start_boil_with_volume(self, store: DocumentStore) -> None:
        self._submit_boil_command(store, "start_mash", {})
        self._submit_boil_command(store, "start_boil", {})
        self._submit_boil_command(
            store,
            "measure_volume",
            {
                "value": {"value": recalculate_volume_l(20, 20, 100), "unit": "l"},
            },
        )

    def _top_up_parameters(self, store: DocumentStore) -> Mapping[str, object]:
        commands = (
            BrewJournal(store, self.loader, {"note": NoteHandler()})
            .inspect_commands(
                self.batch_id,
                observed_at=_FIRST,
            )
            .payload
        )
        [offer] = [
            item.command
            for item in commands
            if isinstance(item, ActionAvailability) and item.name == "add_top_up_water"
        ]
        assert offer is not None
        return offer.parameters

    def _set_gravity_target(
        self, store: DocumentStore, value: float, unit: str
    ) -> None:
        current = store.read("batch", self.batch_id)
        assert current is not None
        payload = current.payload
        payload["brew"]["recipe"]["beerjson"]["original_gravity"] = {
            "unit": unit,
            "value": value,
        }
        with store.transaction():
            store.update(
                "batch",
                self.batch_id,
                payload,
                summary={},
                expected_revision=current.revision,
            )

    @staticmethod
    def _optical_profile() -> dict[str, object]:
        data = (SCHEMAS.parent / "data" / "instruments.json").read_text(
            encoding="utf-8"
        )
        return next(
            item
            for item in json.loads(data)["profiles"]
            if item["name"] == "refractometer_brix_atc_32"
        )

    def _add_snapshot_to_fixture(
        self, store: DocumentStore, profile: dict[str, object]
    ) -> None:
        snapshot = self.loader.instruments(json.dumps({"profiles": [profile]}))
        current = store.read("batch", self.batch_id)
        assert current is not None
        batch = self.loader.batch_payload(current.payload)
        brew = batch["brew"]
        assert "started_at" in brew
        brew["instruments"].extend(snapshot.values())
        with store.transaction():
            store.update(
                "batch",
                self.batch_id,
                batch,
                summary={},
                expected_revision=current.revision,
            )

    def test_optical_snapshot_survives_catalog_replacement_and_reopen(self) -> None:
        profile = self._optical_profile()
        profile = {
            **profile,
            "name": "test_optical",
            "accuracy_class": "test-class",
            "wcf": 1.04,
        }
        sample = {
            "instrument": "test_optical",
            "value": {"unit": "brix", "value": extract_from_sg(1.06) * 1.04},
            "temperature": {"unit": "C", "value": 20},
        }
        catalog = self.path.with_name("instruments.json")
        catalog.write_text(json.dumps({"profiles": [profile]}), encoding="utf-8")
        with patch("custom_components.brewery.documents.instruments._CATALOG", catalog):
            with open_document_store(self.path) as store:
                self._add_snapshot_to_fixture(store, profile)
                self._set_gravity_target(store, 1.05, "sg")
                self._start_boil_with_volume(store)
                before = store.read("batch", self.batch_id)
                with self.assertRaisesRegex(ValueError, "instrument scale"):
                    self._submit_boil_command(
                        store,
                        "measure_density",
                        {
                            **sample,
                            "value": {"unit": "sg", "value": 1.06},
                        },
                    )
                self.assertEqual(store.read("batch", self.batch_id), before)
                self._submit_boil_command(store, "measure_density", sample)
                snapshot = self._read_brew()["instruments"][-1]
                self.assertEqual(snapshot, profile)
                offer = self._top_up_parameters(store)
                self.assertIn("recommended_top_up_volume", offer)

            catalog.write_text('{"profiles": []}', encoding="utf-8")
            with open_document_store(self.path) as store:
                self._submit_boil_command(store, "measure_density", sample)
                brew = self._read_brew()
                self.assertEqual(
                    [
                        item
                        for item in brew["instruments"]
                        if item["name"] == "test_optical"
                    ],
                    [snapshot],
                )
                self.assertEqual(self._top_up_parameters(store), offer)

    def test_optical_top_up_uses_uncorrected_recipe_extract_targets(self) -> None:
        goal = gravity_sg(12, "plato")
        assert goal is not None
        expected = round(20 * (1.06 - goal) / (goal - 1), 1)
        with open_document_store(self.path) as store:
            self._start_boil_with_volume(store)
            self._submit_boil_command(
                store,
                "measure_density",
                {
                    "instrument": "kegland_kl25072",
                    "value": {"unit": "brix", "value": extract_from_sg(1.06) * 1.04},
                    "temperature": {"unit": "C", "value": 20},
                },
            )
            for unit in ("plato", "brix"):
                with self.subTest(unit=unit):
                    self._set_gravity_target(store, 12, unit)
                    offer = self._top_up_parameters(store)
                    recommendation = offer["recommended_top_up_volume"]
                    assert isinstance(recommendation, dict)
                    self.assertAlmostEqual(recommendation["volume"]["value"], expected)

    def test_invalid_corrected_density_allows_manual_top_up(self) -> None:
        profile = self._optical_profile()
        profile = {**profile, "name": "test_invalid_result", "wcf": 0.01}
        sample = {
            "instrument": "test_invalid_result",
            "value": {"unit": "brix", "value": 12.48},
            "temperature": {"unit": "C", "value": 20},
        }
        with open_document_store(self.path) as store:
            self._add_snapshot_to_fixture(store, profile)
            self._set_gravity_target(store, 1.05, "sg")
            self._start_boil_with_volume(store)
            self._submit_boil_command(store, "measure_density", sample)
            fact = self._read_brew()["journal"][-1]
            self.assertEqual({key: fact[key] for key in sample}, sample)
            self.assertNotIn("sg", fact)
            offer = self._top_up_parameters(store)
            self.assertEqual(
                offer.get("density_unavailable"), DensityUnavailable.RESULT
            )
            self.assertNotIn("recommended_top_up_volume", offer)
            volume = _tempered(2, 35)
            self._submit_boil_command(store, "add_top_up_water", {"volume": volume})
            addition = self._read_brew()["journal"][-1]
            self.assertEqual(addition["type"], "top_up_water_added")
            self.assertEqual(addition["volume"], volume)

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
            commented = journal.correct_entry(
                self.batch_id,
                point["id"],
                {"text": "start", "value": point["value"]},
                expected_revision=cooling.revision,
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

    def _start_lautering(
        self, store: DocumentStore, plan_l: float | None, *, portion_l: float = 2
    ) -> BrewJournal:
        current = store.read("batch", self.batch_id)
        assert current is not None
        batch = self.loader.batch_payload(current.payload)
        plan = batch["water_plan"]
        if plan_l is None:
            del plan["sparge_water_volume"]
        else:
            plan["sparge_water_volume"] = _tempered(plan_l, 20)
        brew = batch["brew"]
        assert "started_at" in brew
        for stage in brew["process"]["stages"]:
            for command in stage.get("commands", ()):
                if command["name"] == "add_sparge_water":
                    assert "portion" in command
                    command["portion"]["value"] = portion_l
        with store.transaction():
            stored = store.update(
                "batch",
                self.batch_id,
                batch,
                summary={},
                expected_revision=current.revision,
            )
        journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
        revision = stored.revision
        for command in ("start_mash", "start_lautering"):
            result = journal.execute(
                self.batch_id,
                command,
                {},
                expected_revision=revision,
                occurred_at=_FIRST,
            )
            revision = result.revision
        return journal

    def _sparge_offer(
        self, journal: BrewJournal
    ) -> tuple[int, Mapping[str, object] | None, tuple[str, ...]]:
        inspected = journal.inspect_commands(self.batch_id)
        action = next(
            item
            for item in inspected.payload
            if isinstance(item, ActionAvailability) and item.name == "add_sparge_water"
        )
        exit_command = next(
            item
            for item in inspected.payload
            if isinstance(item, AvailableTransition) and item.name == "finish_lautering"
        )
        return (
            inspected.revision,
            action.command.parameters if action.command else None,
            exit_command.skipped_actions,
        )

    def test_sparge_portions_fill_plan_and_keep_progress(self) -> None:
        added_at = _FIRST + timedelta(minutes=5)

        def add_portion(journal: BrewJournal, portion: float) -> StoredDocument[Batch]:
            revision, offer, warnings = self._sparge_offer(journal)
            self.assertEqual(offer, {"volume": _tempered(portion, 80)})
            self.assertEqual(warnings, ("add_sparge_water",))
            result = journal.execute(
                self.batch_id,
                "add_sparge_water",
                {},
                expected_revision=revision,
                occurred_at=added_at,
            )
            brew = result.payload["brew"]
            assert "started_at" in brew
            entry = brew["journal"][-1]
            assert entry["type"] == "sparge_water_added"
            self.assertEqual(entry["volume"], _tempered(portion, 80))
            self.assertEqual(restore_stage(brew), StageState("lautering", _FIRST))
            return result

        with open_document_store(self.path) as store:
            journal = self._start_lautering(store, 10)
            for _ in range(5):
                result = add_portion(journal, 2)
            result = add_portion(journal, 0.28)
            self.assertEqual(self._sparge_offer(journal), (result.revision, None, ()))
            brew = result.payload["brew"]
            assert "started_at" in brew
            last = brew["journal"][-1]
            corrected = journal.correct_entry(
                self.batch_id,
                last["id"],
                {"volume": _tempered(0.001234, 80)},
                expected_revision=result.revision,
                observed_at=added_at,
            )
            changed = corrected.payload["brew"]
            assert "started_at" in changed
            entry = changed["journal"][-1]
            assert entry["type"] == "sparge_water_added"
            self.assertEqual(entry["volume"], _tempered(0.001234, 80))
            self.assertEqual(
                self._sparge_offer(journal)[1], {"volume": _tempered(0.28, 80)}
            )

        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            result = add_portion(journal, 0.28)
            progress = sparge_progress(result.payload)
            assert progress is not None
            self.assertAlmostEqual(
                progress.added_l, recalculate_volume_l(10.281234, 80, 20)
            )
            self.assertGreater(progress.added_l, 10)
            self.assertEqual(progress.remaining_l, 0)
            self.assertEqual(self._sparge_offer(journal), (result.revision, None, ()))
            with self.assertRaises(CommandUnavailable):
                journal.execute(
                    self.batch_id,
                    "add_sparge_water",
                    {},
                    expected_revision=result.revision,
                    occurred_at=added_at,
                )

    def test_sparge_preserves_exact_portion_when_rounding_would_exceed_it(self) -> None:
        self._assert_exact_sparge_portion(0.01234, 0.011)

    def test_sparge_preserves_exact_portion_when_rounding_would_zero_it(self) -> None:
        self._assert_exact_sparge_portion(0.003, 0.02)

    def _assert_exact_sparge_portion(
        self, portion_l: float, remaining_at_80: float
    ) -> None:
        with open_document_store(self.path) as store:
            planned = recalculate_volume_l(remaining_at_80, 80, 20)
            journal = self._start_lautering(store, planned, portion_l=portion_l)
            revision, offer, warnings = self._sparge_offer(journal)
            self.assertEqual(offer, {"volume": _tempered(portion_l, 80)})
            self.assertEqual(warnings, ("add_sparge_water",))
            result = journal.execute(
                self.batch_id,
                "add_sparge_water",
                {},
                expected_revision=revision,
                occurred_at=_SECOND,
            )
            brew = result.payload["brew"]
            assert "started_at" in brew
            entry = brew["journal"][-1]
            assert entry["type"] == "sparge_water_added"
            self.assertEqual(entry["volume"], _tempered(portion_l, 80))
            progress = sparge_progress(result.payload)
            assert progress is not None
            added = recalculate_volume_l(portion_l, 80, 20)
            self.assertAlmostEqual(progress.added_l, added)
            self.assertAlmostEqual(progress.remaining_l, max(0, planned - added))
            next_offer = None if remaining_at_80 < portion_l else offer
            self.assertEqual(self._sparge_offer(journal)[1], next_offer)

    def test_unknown_sparge_plan_accepts_only_manual_volume(self) -> None:
        with open_document_store(self.path) as store:
            journal = self._start_lautering(store, None)
            revision, offer, warnings = self._sparge_offer(journal)
            self.assertEqual(
                offer,
                {"manual": True, "default_temperature": {"value": 80, "unit": "C"}},
            )
            self.assertEqual(warnings, ("add_sparge_water",))
            for invalid in ({}, {"volume": {"value": 0, "unit": "ml"}}):
                with self.assertRaises(ValueError):
                    journal.execute(
                        self.batch_id,
                        "add_sparge_water",
                        invalid,
                        expected_revision=revision,
                        occurred_at=_SECOND,
                    )
            volume = {
                "volume": {"value": 1250.125, "unit": "ml"},
                "temperature": {"value": 176, "unit": "F"},
            }
            result = journal.execute(
                self.batch_id,
                "add_sparge_water",
                {"volume": volume},
                expected_revision=revision,
                occurred_at=_SECOND,
            )
            brew = result.payload["brew"]
            assert "started_at" in brew
            entry = brew["journal"][-1]
            assert entry["type"] == "sparge_water_added"
            self.assertEqual(entry["volume"], volume)
            self.assertIsNone(sparge_progress(result.payload))

    def test_zero_sparge_plan_hides_offer_and_progress_despite_reserve(self) -> None:
        with open_document_store(self.path) as store:
            journal = self._start_lautering(store, 0)
            revision, offer, warnings = self._sparge_offer(journal)
            self.assertIsNone(offer)
            self.assertEqual(warnings, ())
            result = journal.execute(
                self.batch_id,
                "finish_lautering",
                {},
                expected_revision=revision,
                occurred_at=_SECOND,
            )
            self.assertIsNone(sparge_progress(result.payload))

    def test_current_sparge_offer_keeps_manual_portion_across_plan_states(self) -> None:
        data = SCHEMAS.parent / "data"
        process = json.loads((data / "process.json").read_text())
        sparge = [
            action
            for stage in process["stages"]
            if stage["name"] == "lautering"
            for action in stage["commands"]
            if action.get("type") == "portioned_addition"
        ]
        for plan_l in (None, 0, 1):
            with self.subTest(plan_l=plan_l), open_document_store(self.path) as store:
                # The fixture has a shorter preparation path; pin the supplied sparge commands.
                current = store.read("batch", self.batch_id)
                assert current is not None
                original = current.payload
                batch = self.loader.batch_payload(original)
                brew = batch["brew"]
                assert "started_at" in brew
                stage = next(
                    stage
                    for stage in brew["process"]["stages"]
                    if stage["name"] == "lautering"
                )
                stage["commands"] = [
                    action
                    for action in stage["commands"]
                    if "to" in action or action["type"] != "portioned_addition"
                ] + sparge
                with store.transaction():
                    store.update(
                        "batch",
                        self.batch_id,
                        batch,
                        summary={},
                        expected_revision=current.revision,
                    )
                journal = self._start_lautering(store, plan_l)
                inspected = journal.inspect_commands(self.batch_id)
                offers = {
                    item.name: item.command.parameters
                    for item in inspected.payload
                    if isinstance(item, ActionAvailability) and item.command is not None
                }
                manual = {
                    "manual": True,
                    "default_temperature": {"value": 80, "unit": "C"},
                }
                self.assertEqual(offers["add_manual_sparge_water"], manual)
                self.assertEqual("add_sparge_water" in offers, plan_l == 1)
                if plan_l == 1:
                    self.assertEqual(
                        offers["add_sparge_water"]["volume"]["temperature"],
                        {"value": 80, "unit": "C"},
                    )
                    served = journal.execute(
                        self.batch_id,
                        "add_sparge_water",
                        {},
                        expected_revision=inspected.revision,
                        occurred_at=_FIRST,
                    )
                    self.assertIsNone(self._sparge_offer(journal)[1])
                    self.assertTrue(
                        any(
                            isinstance(item, ActionAvailability)
                            and item.name == "add_manual_sparge_water"
                            and item.command is not None
                            for item in journal.inspect_commands(self.batch_id).payload
                        )
                    )
                    progress = sparge_progress(served.payload)
                    assert progress is not None
                    self.assertEqual(progress.remaining_l, 0)
                final = store.read("batch", self.batch_id)
                assert final is not None
                with store.transaction():
                    store.update(
                        "batch",
                        self.batch_id,
                        original,
                        summary={},
                        expected_revision=final.revision,
                    )

    def test_sparge_uses_absolute_remainder_tolerance(self) -> None:
        with open_document_store(self.path) as store:
            portion_at_20 = 2 * (0.97183 / 0.99823)
            journal = self._start_lautering(store, portion_at_20 + 5e-10)
            revision, _, _ = self._sparge_offer(journal)
            result = journal.execute(
                self.batch_id,
                "add_sparge_water",
                {},
                expected_revision=revision,
                occurred_at=_SECOND,
            )
            self.assertEqual(self._sparge_offer(journal), (result.revision, None, ()))
            batch = result.payload
            batch["water_plan"]["sparge_water_volume"] = _tempered(
                portion_at_20 + 2e-9, 20
            )
            with store.transaction():
                store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=result.revision,
                )
            _, offer, warnings = self._sparge_offer(journal)
            assert offer is not None
            volume = offer["volume"]
            assert isinstance(volume, dict)
            self.assertEqual(volume["volume"]["value"], 0.01)
            self.assertEqual(warnings, ("add_sparge_water",))

    def _ingredient_journal(self, store: DocumentStore) -> BrewJournal:
        current = store.read("batch", self.batch_id)
        assert current is not None
        batch = current.payload
        brew = batch["brew"]
        catalog = json.loads((SCHEMAS.parent / "data" / "process.json").read_text())
        mashing = next(
            stage for stage in catalog["stages"] if stage["name"] == "mashing"
        )
        brew["process"]["stages"][1]["commands"].extend(
            command
            for command in mashing["commands"]
            if command.get("type") in {"recipe_addition", "acid_addition"}
        )
        ingredients = brew["recipe"]["beerjson"]["ingredients"]
        ingredients["hop_additions"] = [
            {
                "name": "Cascade",
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 30},
                "timing": {"use": phase, "time": {"unit": "min", "value": minute}},
            }
            for phase, minute in [
                ("add_to_mash", 20),
                ("add_to_mash", 10),
                ("add_to_boil", 5),
            ]
        ]
        ingredients["miscellaneous_additions"] = [
            {
                "name": name,
                "type": kind,
                "amount": {"unit": "g", "value": 4},
                "timing": {"use": "add_to_mash", "time": {"unit": "min", "value": 0}},
            }
            for name, kind in [("Citric acid", "water agent"), ("Coriander", "spice")]
        ]
        with store.transaction():
            updated = store.update(
                "batch",
                self.batch_id,
                self.loader.batch_payload(batch),
                summary={},
                expected_revision=current.revision,
            )
        journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
        journal.execute(
            self.batch_id,
            "start_mash",
            {},
            expected_revision=updated.revision,
            occurred_at=_FIRST,
        )
        return journal

    def test_confirm_recipe_positions_in_plan_order_without_renumbering(self) -> None:
        with open_document_store(self.path) as store:
            journal = self._ingredient_journal(store)
            view = journal.inspect_commands(self.batch_id)
            offers = {
                item.name: item.command.parameters["recipe_addition_indices"]
                for item in view.payload
                if isinstance(item, ActionAvailability)
                and item.command is not None
                and item.command.action_type == "recipe_addition"
            }
            self.assertEqual(
                offers, {"add_malt": (0,), "add_hop": (1, 0), "add_spice": (1,)}
            )
            journal.execute(
                self.batch_id,
                "add_hop",
                {"recipe_addition_index": 1},
                expected_revision=view.revision,
                occurred_at=_FIRST,
            )
            stored = store.read("batch", self.batch_id)
            assert stored is not None
            stored.payload["brew"]["journal"][-1]["recipe_addition_index"] = 1.0
            with store.transaction():
                revision = store.replace(
                    "batch",
                    self.batch_id,
                    stored.payload,
                    expected_revision=stored.revision,
                    summary={},
                )
            loaded = journal.read(self.batch_id)
            self.assertIs(
                type(loaded.payload["brew"]["journal"][-1]["recipe_addition_index"]),
                int,
            )
            for command, index in [
                ("add_hop", 1),
                ("add_hop", 2),
                ("add_hop", -1),
                ("add_hop", True),
                ("add_spice", 0),
            ]:
                with (
                    self.subTest(command=command, index=index),
                    self.assertRaises(ValueError),
                ):
                    journal.execute(
                        self.batch_id,
                        command,
                        {"recipe_addition_index": index},
                        expected_revision=revision,
                        occurred_at=_FIRST,
                    )
            pending = journal.inspect_commands(self.batch_id)
            self.assertEqual(pending.revision, revision)
            self.assertIn(
                AvailableTransition(
                    "finish_mash", "completed", ("add_malt", "add_hop", "add_spice")
                ),
                pending.payload,
            )
            for command, index in [("add_hop", 0), ("add_spice", 1), ("add_malt", 0)]:
                result = journal.execute(
                    self.batch_id,
                    command,
                    {"recipe_addition_index": index},
                    expected_revision=revision,
                    occurred_at=_FIRST,
                )
                self.assertEqual(result.revision, revision + 1)
                revision = result.revision

        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            view = journal.inspect_commands(self.batch_id)
            self.assertIn(AvailableTransition("finish_mash", "completed"), view.payload)
            self.assertFalse(
                any(
                    isinstance(item, ActionAvailability)
                    and item.name in offers
                    and item.command is not None
                    for item in view.payload
                )
            )
        entries = [
            (
                entry["ingredient_kind"],
                entry["recipe_addition_index"],
                entry["occurred_at"],
            )
            for entry in self._read_brew()["journal"]
            if entry["type"] == "ingredient_added" and "recipe_addition_index" in entry
        ]
        self.assertTrue(all(type(index) is int for _, index, _ in entries))
        self.assertEqual(
            entries,
            [
                (kind, index, _FIRST.isoformat())
                for kind, index in [
                    ("hop", 1),
                    ("hop", 0),
                    ("miscellaneous", 1),
                    ("malt", 0),
                ]
            ],
        )

    def test_acid_records_actual_dose_and_optional_recipe_link(self) -> None:
        with open_document_store(self.path) as store:
            journal = self._ingredient_journal(store)
            revision = journal.inspect_commands(self.batch_id).revision
            doses = [
                {
                    "ingredient": "citric_acid",
                    "amount": {"value": 105.5, "unit": "mg"},
                    "recipe_addition_index": 0,
                },
                {
                    "ingredient": "lactic_acid_80_percent",
                    "amount": {"value": 3.2, "unit": "ml"},
                },
            ]
            for payload in [
                {**doses[0], "recipe_addition_index": 2},
                {**doses[0], "amount": {"value": 105.5, "unit": "ml"}},
            ]:
                with self.subTest(payload=payload), self.assertRaises(ValueError):
                    journal.execute(
                        self.batch_id,
                        "add_acid",
                        payload,
                        expected_revision=revision,
                        occurred_at=_FIRST,
                    )
            for payload in doses:
                recorded = journal.execute(
                    self.batch_id,
                    "add_acid",
                    payload,
                    expected_revision=revision,
                    occurred_at=_FIRST,
                )
                revision = recorded.revision
            with self.assertRaises(ValueError):
                journal.execute(
                    self.batch_id,
                    "add_acid",
                    doses[0],
                    expected_revision=revision,
                    occurred_at=_FIRST,
                )
        entries = [
            {key: value for key, value in entry.items() if key != "id"}
            for entry in self._read_brew()["journal"]
            if entry["type"] == "ingredient_added"
        ]
        self.assertEqual(
            entries,
            [
                {
                    "type": "ingredient_added",
                    "ingredient_kind": "acid",
                    "stage": "mashing",
                    "occurred_at": _FIRST.isoformat(),
                    **dose,
                }
                for dose in doses
            ],
        )

    def test_correct_closed_journal_preserving_transitions_and_identity(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {})
            for revision, command, moment in (
                (1, "start_mash", _SECOND),
                (2, "finish_mash", _FIRST),
            ):
                journal.execute(
                    self.batch_id,
                    command,
                    {},
                    expected_revision=revision,
                    occurred_at=moment,
                    confirm_skips=True,
                )
            observed = _FIRST + timedelta(minutes=5)
            inserted = journal.add_historical(
                self.batch_id,
                "mashing",
                "add_note",
                {"text": "Missing note"},
                expected_revision=3,
                occurred_at=_SECOND,
                observed_at=observed,
            )
            brew = inserted.payload["brew"]
            assert "started_at" in brew
            first, final, note = brew["journal"]
            before = store.read("batch", self.batch_id)
            for entry_id, changes, moment in (
                (first["id"], {}, _SECOND + timedelta(seconds=1)),
                (final["id"], {"text": "No time edits"}, _SECOND),
                (final["id"], {"to": "mashing"}, None),
                (note["id"], {"text": None}, None),
                (note["id"], {}, observed + timedelta(seconds=1)),
            ):
                with (
                    self.subTest(entry=entry_id, changes=changes),
                    self.assertRaises(ValueError),
                ):
                    journal.correct_entry(
                        self.batch_id,
                        entry_id,
                        changes,
                        expected_revision=inserted.revision,
                        observed_at=observed,
                        occurred_at=moment,
                    )
                self.assertEqual(store.read("batch", self.batch_id), before)
            with self.assertRaises(ValueError):
                journal.delete_entry(
                    self.batch_id,
                    final["id"],
                    expected_revision=inserted.revision,
                    observed_at=observed,
                )
            after = journal.correct_entry(
                self.batch_id,
                final["id"],
                {"text": "Confirmed"},
                expected_revision=inserted.revision,
                observed_at=observed,
            )
            changed = after.payload["brew"]
            assert "started_at" in changed
            self.assertEqual(changed["started_at"], brew["started_at"])
            self.assertEqual(
                changed["journal"],
                [
                    first,
                    {**final, "text": "Confirmed"},
                    note,
                ],
            )
            self.assertEqual(
                stage_intervals(
                    changed, list(changed["journal"]), observed_at=observed
                )["mashing"],
                (_SECOND, _FIRST),
            )
            closed = journal.add_historical(
                self.batch_id,
                "completed",
                "add_note",
                {"text": "After closing"},
                expected_revision=after.revision,
                occurred_at=observed,
                observed_at=observed,
            )
            with self.assertRaises(RevisionConflictError):
                journal.delete_entry(
                    self.batch_id,
                    note["id"],
                    expected_revision=after.revision,
                    observed_at=observed,
                )
            self.assertEqual(
                journal.inspect_commands(self.batch_id).revision, closed.revision
            )

    def test_historical_confirmation_ignores_prerequisites_on_cancelled_brew(
        self,
    ) -> None:
        with open_document_store(self.path) as store:
            journal = self._preparation_journal(store)
            cancelled = journal.execute(
                self.batch_id,
                "cancel",
                {},
                expected_revision=2,
                occurred_at=_FIRST,
            )
            before = store.read("batch", self.batch_id)
            for stage, command in (
                ("mashing", "add_note"),
                ("preparation", "attach_chiller"),
                ("preparation", "start_mash"),
            ):
                with (
                    self.subTest(stage=stage, command=command),
                    self.assertRaises(ValueError),
                ):
                    journal.add_historical(
                        self.batch_id,
                        stage,
                        command,
                        {},
                        expected_revision=cancelled.revision,
                        occurred_at=_SECOND,
                        observed_at=_FIRST,
                    )
                self.assertEqual(store.read("batch", self.batch_id), before)
            revision = cancelled.revision
            for command in ("clean_equipment", "check_equipment"):
                result = journal.add_historical(
                    self.batch_id,
                    "preparation",
                    command,
                    {},
                    expected_revision=revision,
                    occurred_at=_SECOND,
                    observed_at=_FIRST,
                )
                revision = result.revision
            brew = result.payload["brew"]
            assert "started_at" in brew
            with self.assertRaises(CommandUnavailable):
                journal.add_historical(
                    self.batch_id,
                    "preparation",
                    "clean_equipment",
                    {},
                    expected_revision=revision,
                    occurred_at=_SECOND,
                    observed_at=_FIRST,
                )
            deleted = journal.delete_entry(
                self.batch_id,
                brew["journal"][-1]["id"],
                expected_revision=revision,
                observed_at=_FIRST,
            )
            updated = deleted.payload["brew"]
            assert "started_at" in updated
            self.assertEqual(updated["journal"], brew["journal"][:-1])
            self.assertEqual(restore_stage(updated).stage, "cancelled")

    def test_historical_sparge_can_exceed_plan_and_recalculate_after_reopen(
        self,
    ) -> None:
        with open_document_store(self.path) as store:
            journal = self._start_lautering(store, 5.5)
            revision = journal.inspect_commands(self.batch_id).revision
            for _ in range(3):
                result = journal.add_historical(
                    self.batch_id,
                    "lautering",
                    "add_sparge_water",
                    {"volume": {"value": 2, "unit": "l"}},
                    expected_revision=revision,
                    occurred_at=_FIRST,
                    observed_at=_FIRST,
                )
                revision = result.revision
            full = sparge_progress(result.payload)
            assert full is not None
            self.assertAlmostEqual(full.added_l, recalculate_volume_l(6, 80, 20))
            self.assertEqual(full.remaining_l, 0)
            brew = result.payload["brew"]
            assert "started_at" in brew
            first = brew["journal"][-3]
            temperature_only = journal.correct_entry(
                self.batch_id,
                first["id"],
                {"volume": _tempered(2, 20)},
                expected_revision=revision,
                observed_at=_FIRST,
            )
            progress = sparge_progress(temperature_only.payload)
            assert progress is not None
            self.assertAlmostEqual(
                progress.added_l, 2 + recalculate_volume_l(4, 80, 20)
            )
            changed = journal.correct_entry(
                self.batch_id,
                first["id"],
                {"volume": _tempered(1, 60)},
                expected_revision=temperature_only.revision,
                observed_at=_FIRST,
            )
            progress = sparge_progress(changed.payload)
            assert progress is not None
            self.assertAlmostEqual(
                progress.added_l,
                recalculate_volume_l(1, 60, 20) + recalculate_volume_l(4, 80, 20),
            )
            self.assertGreater(progress.remaining_l, 0)
        with open_document_store(self.path) as store:
            current = store.read("batch", self.batch_id)
            assert current is not None
            self.assertEqual(
                sparge_progress(self.loader.batch_payload(current.payload)), progress
            )
            deleted = BrewJournal(store, self.loader, {}).delete_entry(
                self.batch_id,
                first["id"],
                expected_revision=current.revision,
                observed_at=_FIRST,
            )
            progress = sparge_progress(deleted.payload)
            assert progress is not None
            self.assertAlmostEqual(progress.added_l, recalculate_volume_l(4, 80, 20))

    def test_correct_density_uses_frozen_profiles_atomically(self) -> None:
        with open_document_store(self.path) as store:
            frozen = self._read_brew()["instruments"]
            self._set_gravity_target(store, 1.05, "sg")
            self._start_boil_with_volume(store)
            journal = BrewJournal(store, self.loader, {})
            revision = journal.inspect_commands(self.batch_id).revision
            result = journal.add_historical(
                self.batch_id,
                "boil",
                "measure_density",
                {
                    "instrument": "test_hydrometer",
                    "value": {"value": 1.06, "unit": "sg"},
                    "temperature": {"value": 20, "unit": "C"},
                },
                expected_revision=revision,
                occurred_at=_FIRST,
                observed_at=_FIRST,
            )
            initial_parameters = self._top_up_parameters(store)
            self.assertIn("recommended_top_up_volume", initial_parameters)
            brew = result.payload["brew"]
            assert "started_at" in brew
            entry_id = brew["journal"][-1]["id"]
            before = store.read("batch", self.batch_id)
            with self.assertRaises(ValueError):
                journal.correct_entry(
                    self.batch_id,
                    entry_id,
                    {"instrument": "refractometer_brix_atc_32"},
                    expected_revision=result.revision,
                    observed_at=_FIRST,
                )
            self.assertEqual(store.read("batch", self.batch_id), before)
            outside = {
                "instrument": "unselected_profile",
                "value": {"value": 12, "unit": "brix"},
                "temperature": {"value": 20, "unit": "C"},
            }
            with self.assertRaisesRegex(ValueError, "Missing instrument snapshot"):
                journal.correct_entry(
                    self.batch_id,
                    entry_id,
                    outside,
                    expected_revision=result.revision,
                    observed_at=_FIRST,
                )
            with self.assertRaisesRegex(ValueError, "Missing instrument snapshot"):
                journal.add_historical(
                    self.batch_id,
                    "boil",
                    "measure_density",
                    outside,
                    expected_revision=result.revision,
                    occurred_at=_FIRST,
                    observed_at=_FIRST,
                )
            self.assertEqual(store.read("batch", self.batch_id), before)
            replacement = {
                "instrument": "refractometer_brix_atc_32",
                "value": {"value": 11, "unit": "brix"},
                "temperature": {"value": 23, "unit": "C"},
            }
            with self.assertRaises(RevisionConflictError):
                journal.correct_entry(
                    self.batch_id,
                    entry_id,
                    replacement,
                    expected_revision=revision,
                    observed_at=_FIRST,
                )
            self.assertEqual(store.read("batch", self.batch_id), before)
            corrected = journal.correct_entry(
                self.batch_id,
                entry_id,
                replacement,
                expected_revision=result.revision,
                observed_at=_FIRST,
            )
            self.assertNotIn(
                "recommended_top_up_volume", self._top_up_parameters(store)
            )
            top_up = journal.add_historical(
                self.batch_id,
                "boil",
                "add_top_up_water",
                {"volume": _tempered(1, 20)},
                expected_revision=corrected.revision,
                occurred_at=_FIRST,
                observed_at=_FIRST,
            )
            deleted = journal.delete_entry(
                self.batch_id,
                entry_id,
                expected_revision=top_up.revision,
                observed_at=_FIRST,
            )
            updated = deleted.payload["brew"]
            assert "started_at" in updated
            self.assertEqual(updated["instruments"], frozen)
            self.assertNotIn(
                "recommended_top_up_volume", self._top_up_parameters(store)
            )

    def test_correct_boil_addition_time_and_transfer_temperature(self) -> None:
        boil_end = _FIRST + timedelta(minutes=11)
        cooling_end = boil_end + timedelta(minutes=10)
        observed = cooling_end + timedelta(minutes=10)
        with open_document_store(self.path) as store:
            self._ingredient_journal(store)
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            boil = next(
                stage for stage in brew["process"]["stages"] if stage["name"] == "boil"
            )
            boil["commands"].append(
                {
                    "name": "add_hop",
                    "type": "recipe_addition",
                    "on_stage_exit": "allow",
                    "parameters": {"ingredient_kind": "hop", "phase": "boil"},
                }
            )
            with store.transaction():
                stored = store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )
            journal = BrewJournal(store, self.loader, {})
            revision = stored.revision
            for name, occurred_at, payload in (
                ("start_boil", _FIRST, {}),
                ("finish_boil", boil_end, {}),
                (
                    "measure_temperature",
                    boil_end,
                    {"value": {"value": 25, "unit": "C"}},
                ),
                ("finish_cooling", cooling_end, {}),
                ("record_transfer", observed, {"volume": _tempered(14, 18)}),
            ):
                stored = journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=occurred_at,
                    confirm_skips=True,
                )
                revision = stored.revision
            added = journal.add_historical(
                self.batch_id,
                "boil",
                "add_hop",
                {"recipe_addition_index": 2},
                expected_revision=revision,
                occurred_at=boil_end - timedelta(minutes=10),
                observed_at=observed,
            )
            brew = added.payload["brew"]
            assert "started_at" in brew
            hop = brew["journal"][-1]
            self.assertEqual(
                boil_addition_durations(brew, observed_at=observed)[hop["id"]],
                timedelta(minutes=10),
            )
            with self.assertRaises(ValueError):
                journal.add_historical(
                    self.batch_id,
                    "boil",
                    "add_hop",
                    {"recipe_addition_index": 2},
                    expected_revision=added.revision,
                    occurred_at=boil_end,
                    observed_at=observed,
                )
            changed = journal.correct_entry(
                self.batch_id,
                hop["id"],
                {},
                expected_revision=added.revision,
                occurred_at=boil_end - timedelta(minutes=7),
                observed_at=observed,
            )
            brew = changed.payload["brew"]
            assert "started_at" in brew
            self.assertEqual(
                boil_addition_durations(brew, observed_at=observed)[hop["id"]],
                timedelta(minutes=7),
            )
            added_transfer = journal.add_historical(
                self.batch_id,
                "transfer",
                "record_transfer",
                {
                    "volume": {"value": 14, "unit": "l"},
                    "fermentation_device_id": "fermenter",
                },
                expected_revision=changed.revision,
                occurred_at=cooling_end,
                observed_at=observed,
            )
            brew = added_transfer.payload["brew"]
            assert "started_at" in brew
            transfer = brew["journal"][-1]
            assert transfer["type"] == "transfer"
            self.assertEqual(transfer["volume"], _tempered(14, 25))
            corrected = journal.correct_entry(
                self.batch_id,
                transfer["id"],
                {"volume": _tempered(14, 20)},
                expected_revision=added_transfer.revision,
                observed_at=observed,
            )
            updated = corrected.payload["brew"]
            assert "started_at" in updated
            self.assertAlmostEqual(
                transferred_volume_l(updated), 14 + recalculate_volume_l(14, 18, 20)
            )
            self.assertEqual(updated["journal"][:-1], brew["journal"][:-1])
            self.assertEqual(
                updated["journal"][-1], {**transfer, "volume": _tempered(14, 20)}
            )
            removed = journal.delete_entry(
                self.batch_id,
                transfer["id"],
                expected_revision=corrected.revision,
                observed_at=observed,
            )
            updated = removed.payload["brew"]
            assert "started_at" in updated
            self.assertAlmostEqual(
                transferred_volume_l(updated), recalculate_volume_l(14, 18, 20)
            )

    def test_correct_checkpoint_requires_measurement_in_pinned_stage(self) -> None:
        with open_document_store(self.path) as store:
            self._start_boil_with_volume(store)
            journal = BrewJournal(store, self.loader, {})
            boil_volume = self._read_brew()["journal"][-1]
            corrected = journal.correct_entry(
                self.batch_id,
                boil_volume["id"],
                {"checkpoint": "end"},
                expected_revision=journal.inspect_commands(self.batch_id).revision,
                observed_at=_FIRST,
            )
            self.assertEqual(
                self._read_brew()["journal"][-1], {**boil_volume, "checkpoint": "end"}
            )
            revision = corrected.revision
            for transition, measurement, invalid_point in (
                ("finish_boil", "measure_volume", "end"),
                ("finish_cooling", "measure_residual", "start"),
            ):
                moved = journal.execute(
                    self.batch_id,
                    transition,
                    {},
                    expected_revision=revision,
                    occurred_at=_FIRST,
                    confirm_skips=True,
                )
                measured = journal.execute(
                    self.batch_id,
                    measurement,
                    {"value": _tempered(3, 20)},
                    expected_revision=moved.revision,
                    occurred_at=_FIRST,
                )
                revision = measured.revision
                entry = self._read_brew()["journal"][-1]
                before = store.read("batch", self.batch_id)
                with (
                    self.subTest(measurement=measurement),
                    self.assertRaises(CommandUnavailable),
                ):
                    journal.correct_entry(
                        self.batch_id,
                        entry["id"],
                        {"checkpoint": invalid_point},
                        expected_revision=revision,
                        observed_at=_FIRST,
                    )
                self.assertEqual(store.read("batch", self.batch_id), before)

    def test_historical_milling_survives_without_weighing(self) -> None:
        with open_document_store(self.path) as store:
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            catalog = json.loads(
                (
                    Path(__file__).parent
                    / "fixtures"
                    / "process-with-separate-measurements.json"
                ).read_text()
            )
            preparation = next(
                stage for stage in catalog["stages"] if stage["name"] == "preparation"
            )
            brew["process"]["stages"][0]["commands"].extend(
                command
                for command in preparation["commands"]
                if command["name"] in {"weigh_grain", "condition_grain", "mill_grain"}
            )
            with store.transaction():
                stored = store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )
            journal = BrewJournal(store, self.loader, {})
            moved = journal.execute(
                self.batch_id,
                "start_mash",
                {},
                expected_revision=stored.revision,
                occurred_at=_FIRST,
                confirm_skips=True,
            )
            milled = journal.add_historical(
                self.batch_id,
                "preparation",
                "mill_grain",
                {},
                expected_revision=moved.revision,
                occurred_at=_SECOND,
                observed_at=_FIRST,
            )
            before_weighing = self._read_brew()["journal"]
            self.assertEqual(
                [entry["type"] for entry in before_weighing],
                ["transition", "operation_completed"],
            )
            self.assertEqual(before_weighing[-1].get("action"), "mill_grain")
            weighed = journal.add_historical(
                self.batch_id,
                "preparation",
                "weigh_grain",
                {},
                expected_revision=milled.revision,
                occurred_at=_START,
                observed_at=_FIRST,
            )
            weighing = self._read_brew()["journal"][-1]
            self.assertEqual(weighing.get("action"), "weigh_grain")
            journal.delete_entry(
                self.batch_id,
                weighing["id"],
                expected_revision=weighed.revision,
                observed_at=_FIRST,
            )
            self.assertEqual(self._read_brew()["journal"], before_weighing)

    def test_boil_boundary_freshness_after_persisted_journal_corrections(self) -> None:
        paired_at = _FIRST + timedelta(minutes=1)
        addition_at = _FIRST + timedelta(minutes=2)
        repeated_at = _FIRST + timedelta(minutes=3)
        observed_at = _FIRST + timedelta(minutes=4)
        density = {
            "instrument": "test_hydrometer",
            "value": {"value": 1.050, "unit": "sg"},
            "temperature": {"value": 20, "unit": "C"},
        }
        volume = {"value": {"value": 25, "unit": "l"}}
        with open_document_store(self.path) as store:
            for name, payload, occurred_at in (
                ("start_mash", {}, _FIRST),
                ("start_boil", {}, _FIRST),
                ("measure_start_volume", volume, _FIRST),
                ("measure_start_density", density, paired_at),
                ("measure_end_volume", volume, paired_at),
                ("measure_end_density", density, paired_at),
                ("add_top_up_water", {"volume": _tempered(2, 20)}, addition_at),
            ):
                self._submit_boil_command(store, name, payload, occurred_at=occurred_at)
            addition = self._read_brew()["journal"][-1]
            journal = BrewJournal(store, self.loader, {})
            revision = journal.inspect_commands(self.batch_id).revision
            for name, payload in (
                (
                    "measure_start_density",
                    {**density, "value": {"value": 1.046, "unit": "sg"}},
                ),
                ("measure_end_density", density),
            ):
                added = journal.add_historical(
                    self.batch_id,
                    "boil",
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=repeated_at,
                    observed_at=observed_at,
                )
                revision = added.revision
            brew = self._read_brew()
            start_pair = boil_checkpoint(brew, "start")
            assert start_pair.paired
            assert start_pair.volume is not None
            assert start_pair.density is not None
            self.assertEqual(start_pair.volume.to_dict(), _tempered(25, 100))
            self.assertAlmostEqual(start_pair.density.sg, 1.050)
            self.assertFalse(boil_checkpoint(brew, "end").paired)
            added = journal.add_historical(
                self.batch_id,
                "boil",
                "measure_end_volume",
                volume,
                expected_revision=revision,
                occurred_at=repeated_at,
                observed_at=observed_at,
            )
            self.assertTrue(boil_checkpoint(self._read_brew(), "end").paired)
            corrected = journal.correct_entry(
                self.batch_id,
                addition["id"],
                {},
                expected_revision=added.revision,
                occurred_at=_FIRST + timedelta(seconds=30),
                observed_at=observed_at,
            )
            self.assertFalse(boil_checkpoint(self._read_brew(), "start").paired)
            moved_again = journal.correct_entry(
                self.batch_id,
                addition["id"],
                {},
                expected_revision=corrected.revision,
                occurred_at=observed_at,
                observed_at=observed_at,
            )
            self.assertFalse(boil_checkpoint(self._read_brew(), "end").paired)
            journal.delete_entry(
                self.batch_id,
                addition["id"],
                expected_revision=moved_again.revision,
                observed_at=observed_at,
            )
        brew = self._read_brew()
        start_pair = boil_checkpoint(brew, "start")
        assert start_pair.paired
        assert start_pair.volume is not None
        assert start_pair.density is not None
        self.assertEqual(start_pair.volume.to_dict(), _tempered(25, 100))
        self.assertAlmostEqual(start_pair.density.sg, 1.046)
        self.assertTrue(boil_checkpoint(brew, "end").paired)

    def test_explicit_density_pair_is_atomic_and_recomputed_after_edits(self) -> None:
        hydro = {
            "instrument": "as3_0_25",
            "value": {"value": 12, "unit": "brix"},
            "temperature": {"value": 20, "unit": "C"},
        }
        optical = {
            "instrument": "refractometer_brix_atc_32",
            "value": {"value": 12.6, "unit": "brix"},
            "temperature": {"value": 20, "unit": "C"},
        }
        with open_document_store(self.path) as store:
            self._start_boil_with_volume(store)
            self._submit_boil_command(store, "measure_start_density", hydro)
            source_id = self._read_brew()["journal"][-1]["id"]
            self._submit_boil_command(store, "measure_start_density", optical)
            self.assertEqual(wort_correction_factors(self._read_brew()), ())
            journal = BrewJournal(store, self.loader, {})
            view = journal.inspect_commands(self.batch_id, observed_at=_FIRST)
            offer = next(
                item.command
                for item in view.payload
                if isinstance(item, ActionAvailability)
                and item.name == "measure_start_density"
            )
            assert offer is not None
            profiles = offer.parameters["instruments"]
            self.assertIsNone(offer.parameters["default_density_instrument"])
            sources = offer.parameters["pair_sources"]
            assert isinstance(profiles, list)
            assert isinstance(sources, dict)
            self.assertEqual(
                set(sources[source_id]),
                {
                    profile["name"]
                    for profile in profiles
                    if profile["principle"] == "refractometer"
                },
            )
            before = store.read("batch", self.batch_id)
            for name, payload in (
                ("measure_start_density", hydro),
                ("measure_end_density", optical),
            ):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    self._submit_boil_command(
                        store, name, {**payload, "paired_with": source_id}
                    )
                self.assertEqual(store.read("batch", self.batch_id), before)
            linked = {**optical, "paired_with": source_id}
            self._submit_boil_command(store, "measure_start_density", linked)
            brew = self._read_brew()
            secondary_id = brew["journal"][-1]["id"]
            (group,) = wort_correction_factors(brew)
            self.assertAlmostEqual(group.average, 1.05)
            self.assertEqual(group.applied_wcf, 1.04)
            self.assertEqual(group.count, 1)
            self.assertGreater(group.samples[0].sg_difference, 0)
            before = store.read("batch", self.batch_id)
            assert before is not None
            with self.assertRaises(ValueError):
                self._submit_boil_command(store, "measure_start_density", linked)
            self.assertEqual(store.read("batch", self.batch_id), before)
            zeroed = journal.correct_entry(
                self.batch_id,
                source_id,
                {"value": {"value": 0, "unit": "brix"}},
                expected_revision=before.revision,
                observed_at=_FIRST,
            )
            self.assertEqual(wort_correction_factors(self._read_brew()), ())
            restored = journal.correct_entry(
                self.batch_id,
                source_id,
                {"value": hydro["value"]},
                expected_revision=zeroed.revision,
                observed_at=_FIRST,
            )
            hot = journal.correct_entry(
                self.batch_id,
                secondary_id,
                {"temperature": {"value": 31, "unit": "C"}},
                expected_revision=restored.revision,
                observed_at=_FIRST,
            )
            self.assertEqual(wort_correction_factors(self._read_brew()), ())
            moved = journal.correct_entry(
                self.batch_id,
                secondary_id,
                {"checkpoint": "end"},
                expected_revision=hot.revision,
                observed_at=_FIRST,
            )
            self.assertNotIn("paired_with", self._read_brew()["journal"][-1])
            self._submit_boil_command(store, "measure_start_density", linked)
            journal.delete_entry(
                self.batch_id,
                source_id,
                expected_revision=moved.revision + 1,
                observed_at=_FIRST,
            )
        brew = self._read_brew()
        self.assertNotIn("paired_with", brew["journal"][-1])
        self.assertEqual(wort_correction_factors(brew), ())

    def test_wcf_counts_distinct_samples_in_either_instrument_order(self) -> None:
        with open_document_store(self.path) as store:
            self._start_boil_with_volume(store)
            for reading in (12, 12.6):
                self._submit_boil_command(
                    store,
                    "measure_start_density",
                    {
                        "instrument": "refractometer_brix_atc_32",
                        "value": {"value": reading, "unit": "brix"},
                        "temperature": {"value": 20, "unit": "C"},
                    },
                )
                source_id = self._read_brew()["journal"][-1]["id"]
                self._submit_boil_command(
                    store,
                    "measure_start_density",
                    {
                        "paired_with": source_id,
                        "instrument": "as3_0_25",
                        "value": {"value": 12, "unit": "brix"},
                        "temperature": {"value": 20, "unit": "C"},
                    },
                )
        (group,) = wort_correction_factors(self._read_brew())
        self.assertEqual(group.count, 2)
        self.assertAlmostEqual(group.minimum, 1)
        self.assertAlmostEqual(group.maximum, 1.05)
        self.assertAlmostEqual(group.average, 1.025)

    def test_paired_wcf_recomputes_with_pinned_corrections_after_reopen(self) -> None:
        catalog_data = json.loads(
            (SCHEMAS.parent / "data" / "instruments.json").read_text(encoding="utf-8")
        )
        catalog = self.path.with_name("instruments.json")
        catalog.write_text(json.dumps(catalog_data), encoding="utf-8")
        at_20_c = {"value": 20, "unit": "C"}
        hydro_name = "as3_0_25"
        optical_name = "refractometer_brix_atc_32"
        with patch("custom_components.brewery.documents.instruments._CATALOG", catalog):
            with open_document_store(self.path) as store:
                self._start_boil_with_volume(store)
                self._submit_boil_command(
                    store,
                    "measure_start_density",
                    {
                        "instrument": hydro_name,
                        "value": {"value": 12, "unit": "brix"},
                        "temperature": at_20_c,
                    },
                )
                source_id = self._read_brew()["journal"][-1]["id"]
                self._submit_boil_command(
                    store,
                    "measure_start_density",
                    {
                        "paired_with": source_id,
                        "instrument": optical_name,
                        "value": {"value": 12.6, "unit": "brix"},
                        "temperature": at_20_c,
                    },
                )
                brew = self._read_brew()
                optical_id = brew["journal"][-1]["id"]
                (initial,) = wort_correction_factors(brew)
                self.assertAlmostEqual(initial.average, 1.05)
                journal = BrewJournal(store, self.loader, {})
                revision = journal.inspect_commands(
                    self.batch_id, observed_at=_FIRST
                ).revision
                changed = journal.correct_entry(
                    self.batch_id,
                    optical_id,
                    {"value": {"value": 13.2, "unit": "brix"}},
                    expected_revision=revision,
                    observed_at=_FIRST,
                )
                updated = self._read_brew()
                (group,) = wort_correction_factors(updated)
                self.assertAlmostEqual(group.average, 1.10)
                self.assertEqual(group.samples[0].hydrometer_entry_id, source_id)
                self.assertEqual(group.samples[0].refractometer_entry_id, optical_id)
                pinned = updated["instruments"]

            replacement = next(
                profile
                for profile in catalog_data["profiles"]
                if profile["name"] == optical_name
            )
            replacement["wcf"] = 1.06
            # At 21 °C and 12 °Bx the original table adds 0.06 °P.
            catalog_data["tables"]["gost_6687_2_90"]["offsets"][6] = [0.20] * 5
            catalog.write_text(json.dumps(catalog_data), encoding="utf-8")

            with open_document_store(self.path) as store:
                self.assertEqual(self._read_brew()["instruments"], pinned)
                journal = BrewJournal(store, self.loader, {})
                warmed = journal.correct_entry(
                    self.batch_id,
                    source_id,
                    {"temperature": {"value": 21, "unit": "C"}},
                    expected_revision=changed.revision,
                    observed_at=_FIRST,
                )
                brew = self._read_brew()
                (group,) = wort_correction_factors(brew)
                self.assertEqual(brew["instruments"], pinned)
                self.assertEqual(group.applied_wcf, 1.04)
                self.assertAlmostEqual(group.average, 13.2 / 12.06)
                optical_sg = gravity_sg(13.2 / 1.04, "brix")
                hydro_sg = gravity_sg(12.06, "plato")
                assert optical_sg is not None
                assert hydro_sg is not None
                self.assertAlmostEqual(
                    group.samples[0].sg_difference, optical_sg - hydro_sg
                )
                journal.correct_entry(
                    self.batch_id,
                    source_id,
                    {"instrument": "as2_10_20"},
                    expected_revision=warmed.revision,
                    observed_at=_FIRST,
                )

        brew = self._read_brew()
        source, optical = brew["journal"][-2:]
        self.assertEqual(source["id"], source_id)
        self.assertEqual(source.get("instrument"), "as2_10_20")
        self.assertEqual(optical["id"], optical_id)
        self.assertNotIn("paired_with", optical)
        self.assertEqual(wort_correction_factors(brew), ())
