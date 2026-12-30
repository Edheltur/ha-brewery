"""Factual IBU archive, explicit calculation and revision isolation."""

import json
from copy import deepcopy
from datetime import UTC, date, datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import UUID

from brew_fixtures import (
    BREW_START,
    completed_brew_batch,
    journal_entry,
    tempered_volume_at,
)

from custom_components.brewery.adapters.brew_report import report_result
from custom_components.brewery.adapters.websocket import _export_command
from custom_components.brewery.documents.beerjson_export import export_batch
from custom_components.brewery.documents.beerjson_import import import_recipe
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.documents.factual_ibu import (
    calculate_factual_ibu,
    project_factual_ibu,
)
from custom_components.brewery.documents.hop_packages import HopPackages
from custom_components.brewery.documents.hop_plan import (
    hop_plan_basis,
    snapshot_package,
)
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations._smph_model import BudgetExhausted
from custom_components.brewery.domain.calculations.smph_forecast import (
    ForecastUnavailable,
)
from custom_components.brewery.domain.efsm import CommandUnavailable
from custom_components.brewery.domain.storage.sqlite import (
    RevisionConflictError,
    StoredDocument,
    open_document_store,
)

_KINETICS = "custom_components.brewery.documents.factual_ibu.prepare_hot_kinetics"
_CALCULATE = "custom_components.brewery.documents.brew_journal.calculate_factual_ibu"
_FORECAST = "custom_components.brewery.documents.factual_ibu.forecast_batch"
_HOT_PROFILE = (
    "custom_components.brewery.documents.actual_smph_context.build_hot_profile"
)
_MODEL_VERSION = "custom_components.brewery.documents.factual_ibu.MODEL_VERSION"


class FactualIbuTest(TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.path = Path(directory) / "brewery.sqlite3"
        self.store = self.enterContext(open_document_store(self.path))
        self.loader = DocumentLoader()
        self.journal = BrewJournal(self.store, self.loader, {})
        self.now = datetime.now(UTC)
        self.batch = completed_brew_batch()
        self.batch["brew"]["recipe"]["beerjson"]["ingredients"]["hop_additions"] = []
        self.batch["brew"]["journal"] = [
            entry
            for entry in self.batch["brew"]["journal"]
            if entry["type"] != "top_up_water_added"
        ]
        self.batch["brew"]["journal"].insert(
            -1, journal_entry(160, "transfer", "note", id="note", text="before")
        )
        self.batch_id = self.batch["id"]

    def _insert(self):
        batch = self.loader.batch_payload(self.batch)
        with self.store.transaction():
            self.store.insert(
                "batch", self.batch_id, batch, summary=batch_summary(batch)
            )

    def test_explicit_first_result_is_archived_and_preserves_journal_and_plan(self):
        self._insert()
        with patch(_HOT_PROFILE) as profile, patch(_KINETICS) as kinetics:
            projection = project_factual_ibu(
                self.batch, self.batch["brew"], "completed"
            )
            self.assertIsNone(projection["actual"])
            self.assertEqual(projection["calculation"], {"action": "first"})
            self.assertEqual(projection["comparison_reason"], "no_accepted_forecast")
            profile.assert_not_called()
            kinetics.assert_not_called()
        self.assertEqual(self.journal.read(self.batch_id).revision, 1)
        result = self.journal.calculate_factual_ibu(self.batch_id, expected_revision=1)
        actual = result.payload["factual_ibu"]
        self.assertEqual(actual["status"], "complete")
        self.assertEqual(actual["age_days"], 42)
        self.assertEqual(actual["ibu_42"], actual["malt_ibu"])
        self.assertEqual(actual["age_a"], 0)
        self.assertEqual(actual["age_b"], actual["ibu_42"])
        self.assertEqual(result.payload["brew"], self.batch["brew"])
        self.assertEqual(result.payload.get("hop_plan"), self.batch.get("hop_plan"))
        with (
            open_document_store(self.path) as reopened,
            patch(_KINETICS) as kinetics,
            patch(
                "custom_components.brewery.documents.factual_ibu.MODEL_VERSION", "next"
            ),
        ):
            batch = BrewJournal(reopened, self.loader, {}).read(self.batch_id).payload
            projection = project_factual_ibu(batch, batch["brew"], "completed")
            self.assertEqual(projection["actual"], actual)
            self.assertEqual(projection["comparison_reason"], "no_accepted_forecast")
            kinetics.assert_not_called()
        with self.assertRaises(CommandUnavailable):
            self.journal.calculate_factual_ibu(self.batch_id, expected_revision=2)

    def test_calendar_forecasts_use_each_pitch_and_only_compatible_archived_coefficients(
        self,
    ):
        transfer, second = self._prepare_calendar_batch()
        self._insert()
        stored = self.journal.read(self.batch_id)
        pitched_at = datetime.fromisoformat(transfer["yeast_occurred_at"])
        # 17:36 at UTC+05 is the same instant as 12:36 UTC.
        offset_pitch = pitched_at.astimezone(timezone(timedelta(hours=5)))
        batch = deepcopy(stored.payload)
        for entry in batch["brew"]["journal"]:
            if entry["id"] == transfer["id"]:
                entry["yeast_occurred_at"] = offset_pitch.isoformat()
        stored = StoredDocument(batch, stored.revision)

        def read(at, current=stored):
            return report_result(current, at)["factual_ibu"]

        with patch(_KINETICS) as kinetics, patch(_MODEL_VERSION, "next"):
            [first, other] = read(pitched_at + timedelta(days=42))["fermenters"]
            self.assertEqual(first["today_ibu"], batch["factual_ibu"]["ibu_42"])
            self.assertLess(first["in_30_days_ibu"], first["today_ibu"])
            self.assertGreater(other["today_ibu"], first["today_ibu"])
            observed_at = pitched_at + timedelta(days=42)
            future_batch = deepcopy(batch)
            future_pitch = next(
                entry
                for entry in future_batch["brew"]["journal"]
                if entry["id"] == second["id"]
            )
            future_pitch["yeast_occurred_at"] = (
                (observed_at + timedelta(seconds=1))
                .astimezone(timezone(timedelta(hours=-5)))
                .isoformat()
            )
            future = read(observed_at, StoredDocument(future_batch, stored.revision))
            self.assertEqual(
                future["fermenters"][1], {"id": second["id"], "name": second["name"]}
            )
            # One second before the absolute threshold still has two calendar points.
            plateau = pitched_at + timedelta(days=105)
            self.assertIn(
                "in_30_days_ibu",
                read(plateau - timedelta(seconds=1))["fermenters"][0],
            )
            at_limit = {
                "id": transfer["id"],
                "name": transfer["name"],
                "today_ibu": 8.372312606449448,
            }
            self.assertEqual(read(plateau)["fermenters"][0], at_limit)
            self.assertEqual(
                read(plateau + timedelta(days=10))["fermenters"][0], at_limit
            )

            partial_batch = deepcopy(batch)
            partial_batch["factual_ibu"]["status"] = "partial"
            unknown = next(
                entry
                for entry in partial_batch["brew"]["journal"]
                if entry["id"] == second["id"]
            )
            unknown["yeast_index"] = None
            del unknown["yeast_occurred_at"]
            partial = StoredDocument(partial_batch, stored.revision)
            projected = read(observed_at, partial)
            self.assertEqual(projected["actual"]["status"], "partial")
            self.assertEqual(
                projected["fermenters"],
                [first, {"id": second["id"], "name": second["name"]}],
            )
            partial_batch["factual_ibu"]["model_version"] = "unknown"
            unknown_version = read(observed_at, partial)
            self.assertEqual(unknown_version["actual"]["ibu_42"], first["today_ibu"])
            self.assertEqual(
                unknown_version["fermenters"][0],
                {"id": transfer["id"], "name": transfer["name"]},
            )
            kinetics.assert_not_called()

    def _prepare_calendar_batch(self):
        with patch(
            "custom_components.brewery.documents.hop_packages.uuid4",
            return_value=UUID("3cfa9c09-e396-46cc-8b5f-62f64203926a"),
        ):
            self._pin_saaz(calendar_archive=True)
        brew = self.batch["brew"]
        stage = next(
            stage for stage in brew["process"]["stages"] if stage["name"] == "transfer"
        )
        command = next(
            command
            for command in stage["commands"]
            if command["name"] == "record_transfer"
        )
        command["type"] = "wort_transfer"
        transfer = next(
            entry for entry in brew["journal"] if entry["type"] == "transfer"
        )
        pair = transfer.pop("volume")
        transfer.update(
            name="Cornelius",
            measured_volume=pair["volume"],
            temperature=pair["temperature"],
            yeast_index=0,
            yeast_occurred_at=transfer["occurred_at"],
        )
        second_pitch = (BREW_START + timedelta(minutes=158)).isoformat()
        second = {
            **transfer,
            "id": "second",
            "name": "Second",
            "measured_volume": {"unit": "l", "value": 2},
            "occurred_at": second_pitch,
            "yeast_occurred_at": second_pitch,
        }
        brew["journal"].insert(-1, second)
        # The archived basis predates the dry sugar fingerprint on hop plans.
        del self.batch["hop_plan"]["basis"]["conditions"]["sugar_inputs"]
        # Archive values from BrewJournal.calculate_factual_ibu. The synthetic
        # dates above retain its storage durations under the exact-day contract.
        self.batch["factual_ibu"] = json.loads(
            (
                Path(__file__).parent / "fixtures" / "factual-ibu-smph-1-archive.json"
            ).read_text(encoding="utf-8")
        )
        return transfer, second

    def test_export_distinguishes_historical_complete_partial_stale_and_unknown(self):
        self._prepare_calendar_batch()
        self._insert()
        batch = self.journal.read(self.batch_id).payload

        def export(current):
            return export_batch(
                current, None, profiles=None, observed_at=self.now, loader=self.loader
            ).document["beerjson"]["recipes"][0]

        with (
            patch(_MODEL_VERSION, "next"),
            patch(_KINETICS, side_effect=AssertionError("archive read only")),
        ):
            complete = export(batch)
            self.assertEqual(
                complete["ibu_estimate"],
                {
                    "method": "Other",
                    "value": {"unit": "IBUs", "value": batch["factual_ibu"]["ibu_42"]},
                },
            )
            self.assertIn("estimated remaining AA", complete["notes"])

            author = batch["brew"]["recipe"]["beerjson"].get("ibu_estimate")
            stale = deepcopy(batch)
            stale["factual_ibu"]["input_basis"] = "0" * 64
            output = export(stale)
            self.assertEqual(output.get("ibu_estimate"), author)
            self.assertIn("saved factual forecast is stale", output["notes"])

            unknown = deepcopy(batch)
            archived = unknown["factual_ibu"]
            for field in ("ibu_42", "age_a", "age_b", "malt_ibu", "contributions"):
                del archived[field]
            archived.update(status="unavailable", reason="outside_model")
            output = export(self.loader.batch_payload(unknown))
            self.assertEqual(output.get("ibu_estimate"), author)
            self.assertIn("outside_model", output["notes"])
        self.assertEqual(self.journal.read(self.batch_id).payload, batch)

    def _add_export_hop(self, *, stage, grams):
        brew = self.batch["brew"]
        recipe = brew["recipe"]
        additions = recipe["beerjson"]["ingredients"]["hop_additions"]
        additions.append(
            {
                **deepcopy(additions[0]),
                "name": "Hallertau",
                "amount": {"unit": "g", "value": 12},
                "timing": {
                    "use": "add_to_boil",
                    "time": {"unit": "min", "value": 0 if stage == "cooling" else 20},
                },
            }
        )
        plan = self.batch["hop_plan"]
        passport = deepcopy(next(iter(plan["packages"].values()))["passport"])
        passport["id"] = "14223a2b-845b-49e1-9ae9-91e994807d3f"
        passport["facts"]["name"] = "Hallertau"
        package_id = passport["id"]
        plan["packages"][package_id] = snapshot_package(passport, date(2026, 12, 9))
        plan["additions"].append(
            {
                "recipe_addition_index": 1,
                "package_id": package_id,
                "grams": 12,
                "variety": "Hallertau",
                "in_correction_group": False,
            }
        )
        plan["basis"] = hop_plan_basis(self.batch, recipe)
        brew["journal"].insert(
            -1,
            journal_entry(
                135 if stage == "cooling" else 112,
                stage,
                "ingredient_added",
                id="adjacent",
                ingredient_kind="hop",
                recipe_addition_index=1,
                amount={"unit": "g", "value": grams},
            ),
        )
        return package_id

    def test_both_exports_document_model_assumptions_and_only_contributing_packages(
        self,
    ):
        self._pin_saaz()
        unused = self._add_export_hop(stage="boil", grams=0)
        self._insert()
        saved = self.journal.calculate_factual_ibu(self.batch_id, expected_revision=1)
        actual = saved.payload["factual_ibu"]
        self.assertEqual(actual["status"], "complete")
        self.assertEqual([hop["index"] for hop in actual["contributions"]], [0])
        modeled = saved.payload["hop_plan"]["additions"][0]["package_id"]
        command = {"type": "brewery/batches/export", "batch_id": self.batch_id}
        with patch(_KINETICS, side_effect=AssertionError("archive read only")) as model:
            document = _export_command(self.store, command)["document"]
            self.assertEqual(_export_command(self.store, command)["document"], document)
            created = _export_command(
                self.store,
                {**command, "type": "brewery/batches/create_recipe", "name": "Factual"},
            )
        model.assert_not_called()
        exported = import_recipe(document, 0, loader=self.loader)
        self.assertEqual(created["recipe"]["beerjson"], {**exported, "name": "Factual"})
        self.assertEqual(exported["ibu_estimate"]["value"]["value"], actual["ibu_42"])
        notes = exported["notes"]
        self.assertIn("42 days after yeast pitching", notes)
        self.assertIn("room-temperature beer storage", notes)
        self.assertIn(
            "Modeled hop #1: package form unknown. SMPH assumes pellets.", notes
        )
        self.assertIn(f"Modeled hop #1 Saaz, pinned package {modeled}", notes)
        self.assertEqual(notes.count("AA retention factor"), 1)
        self.assertNotIn(unused, notes)
        self.assertEqual(self.journal.read(self.batch_id), saved)

    def test_cooling_addition_preserves_author_estimate_or_absence(self):
        self._pin_saaz()
        self._add_export_hop(stage="cooling", grams=12)
        author = {"method": "Tinseth", "value": {"unit": "IBUs", "value": 27}}
        for estimate in (author, None):
            with self.subTest(estimate=estimate):
                batch = deepcopy(self.batch)
                brew = batch["brew"]
                beer = brew["recipe"]["beerjson"]
                if estimate is None:
                    beer.pop("ibu_estimate", None)
                else:
                    beer["ibu_estimate"] = estimate
                batch = self.loader.batch_payload(batch)
                actual = calculate_factual_ibu(batch, batch["brew"])
                self.assertEqual(actual["status"], "partial")
                self.assertEqual(actual["issues"], ["hop_use"])
                self.assertEqual([hop["index"] for hop in actual["contributions"]], [0])
                batch = self.loader.batch_payload({**batch, "factual_ibu": actual})
                with patch(
                    _KINETICS, side_effect=AssertionError("archive read only")
                ) as model:
                    [output] = export_batch(
                        batch,
                        None,
                        profiles=None,
                        observed_at=self.now,
                        loader=self.loader,
                    ).document["beerjson"]["recipes"]
                model.assert_not_called()
                self.assertEqual(output.get("ibu_estimate"), estimate)
                self.assertIn(
                    "Hop additions during cooling and other unsupported uses are outside the model.",
                    output["notes"],
                )

    def test_correcting_only_pitch_time_keeps_the_archived_calculation(self):
        transfer, second = self._prepare_calendar_batch()
        self._insert()
        original = self.journal.read(self.batch_id)
        original_pitch = datetime.fromisoformat(transfer["yeast_occurred_at"])
        observed_at = original_pitch + timedelta(days=42)
        corrected_pitch = (
            (original_pitch + timedelta(minutes=1))
            .astimezone(timezone(timedelta(hours=5)))
            .isoformat()
        )

        with (
            patch(_MODEL_VERSION, "next"),
            patch(_CALCULATE) as calculate,
            patch(_HOT_PROFILE) as profile,
            patch(_KINETICS) as kinetics,
            patch(_FORECAST) as forecast,
        ):
            before = report_result(original, observed_at)
            corrected = self.journal.correct_entry(
                self.batch_id,
                transfer["id"],
                {"yeast_occurred_at": corrected_pitch},
                expected_revision=original.revision,
                observed_at=observed_at,
            )
            after = report_result(corrected, observed_at)
            for smph in (calculate, profile, kinetics, forecast):
                smph.assert_not_called()

        archived = self.batch["factual_ibu"]
        pinned = original.payload["hop_plan"]
        self.assertGreater(archived["age_a"], 0)
        self.assertTrue(pinned["packages"])
        self.assertEqual(self.journal.read(self.batch_id), corrected)
        self.assertEqual(corrected.revision, original.revision + 1)
        expected = deepcopy(original.payload)
        entry = next(
            item for item in expected["brew"]["journal"] if item["id"] == transfer["id"]
        )
        entry["yeast_occurred_at"] = corrected_pitch
        self.assertEqual(corrected.payload, expected)
        self.assertEqual(before["observed_at"], observed_at.isoformat())
        self.assertEqual(after["observed_at"], before["observed_at"])
        old, new = before["factual_ibu"], after["factual_ibu"]
        self.assertEqual(old["actual"], archived)
        self.assertEqual(new["actual"], archived)
        self.assertEqual(old["accepted"], pinned["forecast"])
        self.assertEqual(new["accepted"], pinned["forecast"])
        first, control = old["fermenters"]
        updated, unchanged = new["fermenters"]
        self.assertEqual(first["today_ibu"], archived["ibu_42"])
        self.assertEqual(updated["id"], transfer["id"])
        self.assertGreater(updated["today_ibu"], first["today_ibu"])
        self.assertGreater(updated["in_30_days_ibu"], first["in_30_days_ibu"])
        self.assertEqual(control["id"], second["id"])
        self.assertEqual(unchanged, control)

    def test_budget_retry_and_late_result(self):
        self._insert()
        with patch(_KINETICS, side_effect=BudgetExhausted):
            failed = self.journal.calculate_factual_ibu(
                self.batch_id, expected_revision=1
            )
            again = self.journal.calculate_factual_ibu(
                self.batch_id, expected_revision=2
            )
        self.assertEqual(failed.payload["factual_ibu"]["reason"], "budget")
        self.assertEqual(failed.payload, again.payload)

        def concurrent_edit(batch, brew, *, explicit):
            with open_document_store(self.path) as other:
                BrewJournal(other, self.loader, {}).correct_entry(
                    self.batch_id,
                    "note",
                    {"text": "after"},
                    expected_revision=3,
                    observed_at=self.now,
                )
            return calculate_factual_ibu(batch, brew, explicit=explicit)

        with (
            patch(_CALCULATE, side_effect=concurrent_edit),
            self.assertRaises(RevisionConflictError),
        ):
            self.journal.calculate_factual_ibu(self.batch_id, expected_revision=3)
        latest = self.journal.read(self.batch_id)
        self.assertEqual(latest.revision, 4)
        self.assertEqual(latest.payload["factual_ibu"], failed.payload["factual_ibu"])
        recovered = self.journal.calculate_factual_ibu(
            self.batch_id, expected_revision=4
        )
        self.assertEqual(recovered.payload["factual_ibu"]["status"], "complete")
        self.assertEqual(recovered.payload["brew"], latest.payload["brew"])

    def test_permanent_retry_result_is_committed_only_at_the_expected_revision(self):
        self._insert()
        with (
            patch(_FORECAST, side_effect=RuntimeError("temporary failure")),
            self.assertLogs("custom_components.brewery.documents.factual_ibu", "ERROR"),
        ):
            failed = self.journal.calculate_factual_ibu(
                self.batch_id, expected_revision=1
            )
        self.assertEqual(failed.payload["factual_ibu"]["reason"], "calculation_failed")

        def outside_model_after_edit(*args, **kwargs):
            with open_document_store(self.path) as other:
                BrewJournal(other, self.loader, {}).correct_entry(
                    self.batch_id,
                    "note",
                    {"text": "concurrent edit"},
                    expected_revision=2,
                    observed_at=self.now,
                )
            return ForecastUnavailable.OUTSIDE_MODEL

        with (
            patch(_FORECAST, side_effect=outside_model_after_edit),
            self.assertRaises(RevisionConflictError),
        ):
            self.journal.calculate_factual_ibu(self.batch_id, expected_revision=2)
        current = self.journal.read(self.batch_id)
        self.assertEqual(current.revision, 3)
        self.assertEqual(current.payload["factual_ibu"], failed.payload["factual_ibu"])
        self.assertIn(
            "concurrent edit",
            [entry.get("text") for entry in current.payload["brew"]["journal"]],
        )
        self.assertEqual(
            project_factual_ibu(current.payload, current.payload["brew"], "completed")[
                "calculation"
            ],
            {"action": "retry"},
        )

        with (
            patch(_FORECAST, return_value=ForecastUnavailable.OUTSIDE_MODEL),
            patch(_MODEL_VERSION, "next"),
        ):
            self.journal.calculate_factual_ibu(self.batch_id, expected_revision=3)
        stored = self.journal.read(self.batch_id)
        result = stored.payload["factual_ibu"]
        self.assertEqual(stored.revision, 4)
        self.assertEqual(stored.payload["brew"], current.payload["brew"])
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["reason"], "outside_model")
        self.assertEqual(result["model_version"], "next")
        self.assertEqual(
            project_factual_ibu(stored.payload, stored.payload["brew"], "completed")[
                "calculation"
            ],
            {"action": None, "reason": "outside_model"},
        )
        with (
            patch(_FORECAST) as forecast,
            self.assertRaisesRegex(CommandUnavailable, "outside_model"),
        ):
            self.journal.calculate_factual_ibu(self.batch_id, expected_revision=4)
        forecast.assert_not_called()
        self.assertEqual(self.journal.read(self.batch_id), stored)

    def test_renaming_transfer_preserves_history_but_changing_volume_recalculates(self):
        brew = self.batch["brew"]
        brew["journal"] = [
            entry
            for entry in brew["journal"]
            if not (
                entry["stage"] == "boil"
                and entry.get("checkpoint") == "end"
                and entry.get("metric") == "volume"
            )
        ]
        transfer = next(
            entry for entry in brew["journal"] if entry["type"] == "transfer"
        )
        transfer["name"] = "First"
        self._insert()
        original = self.journal.calculate_factual_ibu(
            self.batch_id, expected_revision=1
        )
        archived = original.payload["factual_ibu"]
        self.assertEqual(
            archived["inputs"]["volume"]["source"], "transfers_and_residual"
        )

        with patch(_MODEL_VERSION, "next"):
            with patch(_KINETICS) as kinetics:
                renamed = self.journal.correct_entry(
                    self.batch_id,
                    transfer["id"],
                    {"name": "Second"},
                    expected_revision=2,
                    observed_at=self.now,
                )
                kinetics.assert_not_called()
            self.assertEqual(renamed.payload["factual_ibu"], archived)
            saved = next(
                entry
                for entry in renamed.payload["brew"]["journal"]
                if entry["id"] == transfer["id"]
            )
            self.assertEqual(saved, {**transfer, "name": "Second"})
            edited = self.journal.correct_entry(
                self.batch_id,
                transfer["id"],
                {"volume": tempered_volume_at(21, 25)},
                expected_revision=3,
                observed_at=self.now,
            )
        estimate = edited.payload["factual_ibu"]
        self.assertEqual(estimate["model_version"], "next")
        self.assertAlmostEqual(estimate["inputs"]["volume"]["value"], 21)
        self.assertNotEqual(estimate["input_basis"], archived["input_basis"])

    def test_completion_and_factual_correction_replace_an_unavailable_estimate(self):
        self.batch["brew"]["journal"].pop()
        self._insert()
        with (
            patch(_KINETICS, side_effect=RuntimeError("temporary failure")),
            self.assertLogs("custom_components.brewery.documents.factual_ibu", "ERROR"),
        ):
            finished = self.journal.execute(
                self.batch_id,
                "finish_brew",
                {},
                expected_revision=1,
                occurred_at=self.now,
                confirm_skips=True,
            )
        self.assertEqual(finished.payload["factual_ibu"]["status"], "retryable")
        retried = self.journal.calculate_factual_ibu(self.batch_id, expected_revision=2)
        self.assertEqual(retried.payload["factual_ibu"]["status"], "complete")
        self.assertEqual(retried.payload["brew"], finished.payload["brew"])

        before = retried.payload["brew"]["journal"]
        target = next(
            entry
            for entry in before
            if entry["stage"] == "boil"
            and entry.get("checkpoint") == "end"
            and entry.get("metric") == "volume"
        )
        changed_volume = deepcopy(target["value"])
        changed_volume["volume"]["value"] -= 1
        corrected = self.journal.correct_entry(
            self.batch_id,
            target["id"],
            {"value": changed_volume},
            expected_revision=3,
            observed_at=self.now,
        )
        self.assertEqual(corrected.payload["factual_ibu"]["status"], "complete")
        self.assertNotEqual(
            corrected.payload["factual_ibu"]["input_basis"],
            retried.payload["factual_ibu"]["input_basis"],
        )

    def test_missing_pinned_retention_rejects_first_calculation(self):
        beer = self.batch["brew"]["recipe"]["beerjson"]
        beer["ingredients"]["hop_additions"] = [
            {
                "name": "Saaz",
                "amount": {"unit": "g", "value": 20},
                "alpha_acid": {"unit": "%", "value": 6},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 30}},
            }
        ]
        self.batch["brew"]["journal"].insert(
            -1,
            journal_entry(
                102,
                "boil",
                "ingredient_added",
                id="hop",
                ingredient_kind="hop",
                recipe_addition_index=0,
                amount={"unit": "g", "value": 20},
            ),
        )
        self._insert()
        with patch(_HOT_PROFILE) as profile, patch(_KINETICS) as kinetics:
            projection = project_factual_ibu(
                self.batch, self.batch["brew"], "completed"
            )
            self.assertIsNone(projection["actual"])
            self.assertIsNone(projection["accepted"])
            self.assertEqual(projection["comparison_reason"], "no_accepted_forecast")
            self.assertEqual(
                projection["calculation"],
                {"action": None, "reason": "missing_pinned_hop_inputs"},
            )
            profile.assert_not_called()
            kinetics.assert_not_called()
        with (
            patch(_HOT_PROFILE) as profile,
            patch(_KINETICS) as kinetics,
            self.assertRaisesRegex(CommandUnavailable, "missing_pinned_hop_inputs"),
        ):
            self.journal.calculate_factual_ibu(self.batch_id, expected_revision=1)
        profile.assert_not_called()
        kinetics.assert_not_called()
        stored = self.journal.read(self.batch_id)
        self.assertEqual(stored.revision, 1)
        self.assertNotIn("factual_ibu", stored.payload)

    def _pin_saaz(self, *, calendar_archive=False):
        # Aug 15 → Aug 29 → Nov 22 keeps the archive's 14 industrial and
        # 85 home storage days with a valid, synthetic exact purchase day.
        packed, purchase, evaluated_on = (
            ("2026-08", "2026-08-29", date(2026, 11, 22))
            if calendar_archive
            else ("2026-09", "2026-09-01", date(2026, 12, 9))
        )
        brew = self.batch["brew"]
        recipe = brew["recipe"]
        recipe["beerjson"]["ingredients"]["hop_additions"] = [
            {
                "name": "Saaz",
                "amount": {"unit": "g", "value": 20},
                "alpha_acid": {"unit": "%", "value": 6},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 30}},
            }
        ]
        brew["journal"].insert(
            -1,
            journal_entry(
                102,
                "boil",
                "ingredient_added",
                id="hop",
                ingredient_kind="hop",
                recipe_addition_index=0,
                amount={"unit": "g", "value": 25},
            ),
        )
        passport = (
            HopPackages(self.store, self.loader)
            .create(
                {
                    "name": "Saaz",
                    "observed_on": purchase,
                    "industrial_packed": {
                        "precision": "month",
                        "value": packed,
                        "source": "reported",
                    },
                    "purchased": {
                        "precision": "day",
                        "value": purchase,
                        "source": "reported",
                    },
                    "declared_aa_pct": 6,
                }
            )
            .payload
        )
        package_id = passport["id"]
        package = snapshot_package(passport, evaluated_on)
        original = {
            "baseline_ibu": 18,
            "model_version": "previous",
            "input_basis": "0" * 64,
        }
        self.batch.update(
            hop_plan_at_start="plan",
            hop_plan={
                "basis": hop_plan_basis(self.batch, recipe),
                "packages": {package_id: package},
                "additions": [
                    {
                        "recipe_addition_index": 0,
                        "package_id": package_id,
                        "grams": 20,
                        "variety": "Saaz",
                        "in_correction_group": True,
                    }
                ],
                "forecast": original,
            },
        )
        return original

    def test_pinned_contribution_and_historical_plan_stay_separate_across_versions(
        self,
    ):
        original = self._pin_saaz()
        recipe = self.batch["brew"]["recipe"]
        without_forecast = deepcopy(self.batch)
        del without_forecast["hop_plan"]["forecast"]
        without_forecast["hop_plan"]["unavailable_reason"] = "manual_plan"
        with patch(_HOT_PROFILE) as profile, patch(_FORECAST) as forecast:
            legacy = project_factual_ibu(
                without_forecast, without_forecast["brew"], "completed"
            )
        profile.assert_not_called()
        forecast.assert_not_called()
        self.assertEqual(legacy["calculation"], {"action": "first"})
        self.assertEqual(legacy["comparison_reason"], "manual_plan")
        self.assertIsNone(legacy["accepted"])
        self._insert()
        result = self.journal.calculate_factual_ibu(self.batch_id, expected_revision=1)
        projection = project_factual_ibu(
            result.payload, result.payload["brew"], "completed"
        )
        self.assertEqual(projection["accepted"], original)
        self.assertEqual(
            projection["comparison_reason"],
            "incompatible_model_versions_without_pinned_forecast_inputs",
        )
        actual = projection["actual"]
        self.assertEqual(actual["status"], "complete")
        same_version = deepcopy(result.payload)
        same_version["hop_plan"]["forecast"]["model_version"] = actual["model_version"]
        comparable = project_factual_ibu(
            same_version, same_version["brew"], "completed"
        )
        self.assertNotIn("comparison_reason", comparable)
        [dose] = actual["contributions"]
        self.assertEqual(dose["index"], 0)
        self.assertEqual(dose["grams"], 25)
        self.assertEqual(dose["minute"], 30)
        self.assertAlmostEqual(dose["aa_pct"], 6)
        self.assertLess(dose["remaining_aa_pct"], dose["aa_pct"])
        self.assertGreater(dose["ibu"], 0)
        self.assertGreater(actual["age_a"], 0)
        self.assertAlmostEqual(actual["ibu_42"], actual["malt_ibu"] + dose["ibu"])

        with_dry_hop = deepcopy(result.payload["brew"])
        dry_hop = deepcopy(recipe["beerjson"]["ingredients"]["hop_additions"][0])
        dry_hop["timing"]["use"] = "add_to_fermentation"
        with_dry_hop["recipe"]["beerjson"]["ingredients"]["hop_additions"].append(
            dry_hop
        )
        partial = calculate_factual_ibu(result.payload, with_dry_hop)
        self.assertEqual(partial["status"], "partial")
        self.assertIn("hop_fact", partial["issues"])
        self.assertEqual(partial["contributions"], [dose])

        corrected = self.journal.correct_entry(
            self.batch_id,
            "hop",
            {"amount": {"unit": "g", "value": 30}},
            expected_revision=2,
            observed_at=self.now,
        )
        self.assertEqual(corrected.payload["hop_plan"], result.payload["hop_plan"])
        self.assertGreater(corrected.payload["factual_ibu"]["ibu_42"], actual["ibu_42"])
