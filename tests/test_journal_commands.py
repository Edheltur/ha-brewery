"""Exercise brew journal commands against SQLite."""

import json
import sqlite3
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta
from threading import Barrier

from journal_support import (
    _FIRST,
    _SECOND,
    _START,
    JournalTestCase,
    NoteHandler,
    _tempered,
)

from custom_components.brewery.documents.brew_journal import BrewJournal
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
from custom_components.brewery.domain.efsm.journal import restore_stage
from custom_components.brewery.domain.storage.sqlite import (
    RevisionConflictError,
    open_document_store,
)
from custom_components.brewery.models.generated.batch import Batch
from custom_components.brewery.models.generated.process import Action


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


class JournalCommandsTest(JournalTestCase):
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
