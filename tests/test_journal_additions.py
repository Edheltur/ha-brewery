"""Exercise brew journal additions against SQLite."""

import json
from collections.abc import Mapping
from datetime import timedelta

from journal_support import (
    _FIRST,
    _SECOND,
    JournalTestCase,
    NoteHandler,
    _tempered,
)

from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.domain.efsm import (
    ActionAvailability,
    AvailableTransition,
    CommandUnavailable,
    StageState,
)
from custom_components.brewery.domain.efsm.journal import restore_stage
from custom_components.brewery.domain.efsm.sparge import sparge_progress
from custom_components.brewery.domain.storage.sqlite import (
    StoredDocument,
    open_document_store,
)
from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l
from custom_components.brewery.models.generated.batch import Batch
from scripts.catalog_validation.schemas import SCHEMAS


class JournalAdditionsTest(JournalTestCase):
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
        process = json.loads(
            (data / "processes" / "brewing" / "all_grain.json").read_text()
        )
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
