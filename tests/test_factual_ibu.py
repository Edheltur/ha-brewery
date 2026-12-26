"""Factual IBU archive, explicit calculation and revision isolation."""

from copy import deepcopy
from datetime import UTC, date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from brew_fixtures import completed_brew_batch, journal_entry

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
from custom_components.brewery.domain.efsm import CommandUnavailable
from custom_components.brewery.domain.storage.sqlite import (
    RevisionConflictError,
    open_document_store,
)

_KINETICS = "custom_components.brewery.documents.factual_ibu.prepare_hot_kinetics"
_CALCULATE = "custom_components.brewery.documents.brew_journal.calculate_factual_ibu"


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
        with patch(_KINETICS) as kinetics:
            projection = project_factual_ibu(
                self.batch, self.batch["brew"], "completed"
            )
            self.assertIsNone(projection["actual"])
            kinetics.assert_not_called()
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

        def concurrent_edit(batch, brew):
            with open_document_store(self.path) as other:
                BrewJournal(other, self.loader, {}).correct_entry(
                    self.batch_id,
                    "note",
                    {"text": "after"},
                    expected_revision=3,
                    observed_at=self.now,
                )
            return calculate_factual_ibu(batch, brew)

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
        with (
            patch(_KINETICS) as kinetics,
            self.assertRaisesRegex(CommandUnavailable, "missing_pinned_hop_inputs"),
        ):
            self.journal.calculate_factual_ibu(self.batch_id, expected_revision=1)
        kinetics.assert_not_called()
        stored = self.journal.read(self.batch_id)
        self.assertEqual(stored.revision, 1)
        self.assertNotIn("factual_ibu", stored.payload)

    def test_pinned_contribution_and_historical_plan_stay_separate_across_versions(
        self,
    ):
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
                    "observed_on": "2026-09-01",
                    "industrial_packed": {
                        "precision": "day",
                        "value": "2026-09-01",
                        "source": "label",
                    },
                    "purchased": {
                        "precision": "day",
                        "value": "2026-09-01",
                        "source": "label",
                    },
                    "declared_aa_pct": 6,
                }
            )
            .payload
        )
        package_id = passport["id"]
        package = snapshot_package(passport, date(2026, 12, 9))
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
        self._insert()
        result = self.journal.calculate_factual_ibu(self.batch_id, expected_revision=1)
        projection = project_factual_ibu(
            result.payload, result.payload["brew"], "completed"
        )
        self.assertEqual(projection["accepted"], original)
        self.assertEqual(projection["comparison_reason"], "incompatible_model_versions")
        actual = projection["actual"]
        self.assertEqual(actual["status"], "complete")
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
