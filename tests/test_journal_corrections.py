"""Exercise brew journal corrections against SQLite."""

import json
from datetime import timedelta
from pathlib import Path

from journal_support import (
    _FIRST,
    _SECOND,
    _START,
    JournalTestCase,
    _tempered,
)

from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.domain.efsm import (
    CommandUnavailable,
)
from custom_components.brewery.domain.efsm.journal import restore_stage
from custom_components.brewery.domain.efsm.journal_corrections import (
    boil_addition_durations,
    stage_intervals,
)
from custom_components.brewery.domain.efsm.transfer import (
    transferred_volume_l,
)
from custom_components.brewery.domain.storage.sqlite import (
    RevisionConflictError,
    open_document_store,
)
from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l


class JournalCorrectionsTest(JournalTestCase):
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
