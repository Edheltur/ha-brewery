import json
import sqlite3
import unittest
from contextlib import closing
from copy import deepcopy
from dataclasses import asdict, replace
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from zoneinfo import ZoneInfo

from brew_fixtures import BREW_START, completed_brew_batch, journal_entry

from custom_components.brewery.adapters.brew_report import report_result
from custom_components.brewery.adapters.brew_state import project
from custom_components.brewery.adapters.websocket import _export_command
from custom_components.brewery.documents.batch_planning import (
    BatchPlanning,
    BatchStartedError,
)
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.documents.hop_catalog import (
    hop_candidates,
    hop_card_details,
)
from custom_components.brewery.documents.hop_packages import HopPackages
from custom_components.brewery.documents.hop_plan import (
    HopPlanOutdatedError,
    HopPlanStatus,
    hop_plan_basis,
    snapshot_package,
)
from custom_components.brewery.documents.recipe_catalog import RecipeCatalog
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.hop_aging import retention
from custom_components.brewery.domain.storage.sqlite import (
    RevisionConflictError,
    open_document_store,
)
from scripts.catalog_validation.schemas import SCHEMAS

_DAY = {"precision": "day", "value": "2026-01-01", "source": "label"}
_PLANNED = "2026-06-30T10:00:00+05:00"
_VOLUMES = {
    "mash_water_volume": 20,
    "sparge_water_volume": 0,
    "sparge_water_reserve_volume": 2,
}


def _hop(name, value, unit, use, minutes):
    return {
        "name": name,
        "amount": {"value": value, "unit": unit},
        "timing": {"use": use, "time": {"value": minutes, "unit": "min"}},
        "alpha_acid": {"value": 10, "unit": "%"},
    }


class HopPlanTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.path = Path(directory) / "brewery.sqlite3"
        self.store = self.enterContext(open_document_store(self.path))
        self.loader = DocumentLoader()
        self.catalog = RecipeCatalog(self.store, self.loader)
        self.planning = BatchPlanning(self.store, self.loader)
        self.packages = HopPackages(self.store, self.loader)
        self.beer = json.loads((SCHEMAS / "recipe.json").read_text())["examples"][0][
            "beerjson"
        ]
        self.beer["ingredients"]["hop_additions"] = [
            _hop("Cascade", 15, "g", "add_to_boil", 60),
            _hop("Extract", 3, "ifloz", "add_to_boil", 15),
            _hop("Cascade", 30, "g", "add_to_fermentation", 0),
        ]
        self.beer["mash"] = {
            "name": "Mash",
            "grain_temperature": {"value": 20, "unit": "C"},
            "mash_steps": [
                {
                    "name": kind,
                    "type": kind,
                    "amount": {"value": value, "unit": "l"},
                    "step_temperature": {"value": 67, "unit": "C"},
                    "step_time": {"value": 10, "unit": "min"},
                }
                for kind, value in (("infusion", 20), ("sparge", 0))
            ],
        }
        self.beer["boil"] = {"boil_time": {"value": 60, "unit": "min"}}
        self.recipe = self.catalog.import_new(self.beerjson(), 0)
        self.batch = self.planning.create(
            self.recipe.payload["id"], _PLANNED, **_VOLUMES
        )
        self.batch_id = self.batch.payload["id"]
        self.additions = [
            {
                "recipe_addition_index": 0,
                "variety": "Cascade",
                "grams": 31,
                "in_correction_group": True,
            },
            {
                "recipe_addition_index": 1,
                "variety": "Extract",
                "unsupported_amount": {"value": 3, "unit": "ifloz"},
                "in_correction_group": False,
            },
            {
                "recipe_addition_index": 2,
                "variety": "Cascade",
                "grams": 42,
                "in_correction_group": False,
            },
        ]

    def beerjson(self):
        return json.dumps({"beerjson": {"version": 2.06, "recipes": [self.beer]}})

    def reimport(self):
        self.recipe = self.catalog.reimport(
            self.recipe.payload["id"],
            self.beerjson(),
            0,
            expected_revision=self.recipe.revision,
        )

    def save_manual(self):
        return self.planning.accept_hop_plan(
            self.planning.draft_hop_plan(
                self.batch_id, self.additions, expected_revision=self.batch.revision
            )
        )

    def test_manual_plan_is_inert_and_cas_rejects_stale_draft(self):
        self.assertNotIn("hop_plan", self.batch.payload)
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id),
            (self.batch, HopPlanStatus.ABSENT),
        )
        invalid = deepcopy(self.additions)
        invalid[1].pop("unsupported_amount")
        invalid[1]["grams"] = 3
        with self.assertRaisesRegex(ValueError, "Volume hop doses"):
            self.planning.draft_hop_plan(self.batch_id, invalid, expected_revision=1)
        with self.assertRaisesRegex(ValueError, "cover every original"):
            self.planning.draft_hop_plan(
                self.batch_id, self.additions[::2], expected_revision=1
            )

        saved = self.save_manual()
        plan = saved.payload["hop_plan"]
        self.assertEqual(plan["packages"], {})
        self.assertEqual(plan["additions"], self.additions)
        self.assertEqual(plan["unavailable_reason"], "manual_plan")
        draft = self.planning.draft_hop_plan(
            self.batch_id, self.additions, expected_revision=saved.revision
        )
        self.assertEqual(self.planning.read(self.batch_id), saved)
        started = self.planning.start(
            self.batch_id,
            expected_revision=saved.revision,
            expected_recipe_revision=self.recipe.revision,
        )
        self.assertEqual(started.payload["brew"]["recipe"], self.recipe.payload)
        self.assertEqual(started.payload["hop_plan_at_start"], "plan")
        self.assertEqual(started.payload["hop_plan"], plan)
        with self.assertRaises(RevisionConflictError):
            self.planning.accept_hop_plan(draft)
        with self.assertRaises(BatchStartedError):
            self.planning.refresh_hop_plan_aging(
                self.batch_id, expected_revision=started.revision
            )

    def test_reimport_checks_inputs_without_rewriting_batches(self):
        saved = self.save_manual()
        hops = self.beer["ingredients"]["hop_additions"]

        self.beer.update(name="New name", notes="Recipe notes")
        self.reimport()
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (saved, HopPlanStatus.CURRENT)
        )
        draft = self.planning.draft_hop_plan(
            self.batch_id, self.additions, expected_revision=saved.revision
        )

        hops[0]["alpha_acid"]["value"] = 12
        self.reimport()
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (saved, HopPlanStatus.RECONFIRM)
        )
        with self.assertRaises(HopPlanOutdatedError):
            self.planning.accept_hop_plan(draft)

        hops[0]["timing"]["time"]["value"] = 30
        self.reimport()
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (saved, HopPlanStatus.REASSIGN)
        )
        with self.assertRaises(HopPlanOutdatedError):
            self.planning.refresh_hop_plan_aging(
                self.batch_id, expected_revision=saved.revision
            )

        hops[0]["timing"]["time"]["value"] = 60
        hops[0]["alpha_acid"]["value"] = 10
        hops.reverse()
        self.reimport()
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (saved, HopPlanStatus.REASSIGN)
        )
        hops.reverse()
        hops.pop()
        self.reimport()
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (saved, HopPlanStatus.REASSIGN)
        )
        hops.append(_hop("Cascade", 30, "g", "add_to_fermentation", 0))
        self.reimport()
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (saved, HopPlanStatus.CURRENT)
        )

    def test_date_refresh_uses_shared_pinned_passport_and_preserves_grams(self):
        facts = {
            "name": "Cascade",
            "observed_on": "2026-01-01",
            "purchased": _DAY,
            "industrial_packed": _DAY,
            "declared_aa_pct": 10,
            "home_storage": {"temperature_c": 20, "packaging": "air"},
        }
        key = hop_candidates(name="Cascade")[0].key
        details = hop_card_details(key)
        card = deepcopy(details.card)
        card["storage"].update(
            applicability="approximate",
            loss_pct={"kind": "range", "min": 12.5, "max": 25},
        )
        with patch(
            "custom_components.brewery.documents.hop_packages.hop_card_details",
            return_value=replace(details, card=card),
        ):
            package = self.packages.create(facts, asdict(key))
        package_id = package.payload["id"]
        self.additions[0]["package_id"] = self.additions[2]["package_id"] = package_id
        saved = self.save_manual()
        original = saved.payload["hop_plan"]
        self.assertEqual(list(original["packages"]), [package_id])
        snapshot = original["packages"][package_id]
        self.assertEqual(snapshot["passport"], package.payload)
        aging = snapshot["aging"]
        self.assertEqual(aging["exposures"], [{"days": 180, "retail_c": None}])
        self.assertEqual(aging["loss"]["base"], 0.125)
        self.assertEqual(aging["loss"]["alternatives"], [0.25])
        self.assertAlmostEqual(aging["factor"], 0.875)
        self.assertAlmostEqual(aging["remaining_aa"], 0.0875)

        moved = self.planning.reschedule(
            self.batch_id, "2026-12-27T10:00:00+05:00", expected_revision=saved.revision
        )
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (moved, HopPlanStatus.CURRENT)
        )
        self.assertEqual(moved.payload["hop_plan"], original)
        updated = self.packages.update(
            package_id,
            package.revision,
            {**facts, "declared_aa_pct": 50},
            preserve_selection=False,
        )
        self.packages.delete(package_id, updated.revision)
        with patch(
            "custom_components.brewery.documents.hop_packages.hop_card_details",
            side_effect=AssertionError(
                "Pinned snapshots must not resolve the live catalog"
            ),
        ):
            draft = self.planning.refresh_hop_plan_aging(
                self.batch_id, expected_revision=moved.revision
            )
        self.assertEqual(self.planning.read(self.batch_id), moved)
        self.assertEqual(draft.plan["additions"], self.additions)
        refreshed = draft.plan["packages"][package_id]
        self.assertEqual(refreshed["passport"], package.payload)
        self.assertEqual(refreshed["evaluated_on"], "2026-12-27")
        self.assertAlmostEqual(refreshed["aging"]["factor"], 0.875**2)

        confirmed = self.planning.accept_hop_plan(draft)
        backup = self.path.with_name("restored.sqlite3")
        with (
            closing(sqlite3.connect(self.path)) as source,
            closing(sqlite3.connect(backup)) as target,
        ):
            source.backup(target)
        for path in (self.path, backup):
            with open_document_store(path) as restored:
                planning = BatchPlanning(restored, DocumentLoader())
                self.assertEqual(
                    planning.read_hop_plan(self.batch_id),
                    (confirmed, HopPlanStatus.CURRENT),
                )

    def test_legacy_month_snapshots_change_only_when_refreshed_and_accepted(self):
        day = {"precision": "day", "value": "2026-06-30", "source": "label"}
        month = {"precision": "month", "value": "2026-06", "source": "label"}
        facts = {
            "name": "Cascade",
            "observed_on": "2026-06-30",
            "industrial_packed": {**day, "value": "2026-06-01"},
            "purchased": day,
            "declared_aa_pct": 10,
        }
        retail = self.packages.create({**facts, "retail_repacked": month}).payload
        unavailable = self.packages.create({**facts, "purchased": month}).payload
        self.additions[0]["package_id"] = retail["id"]
        self.additions[2]["package_id"] = unavailable["id"]
        historical = {
            "basis": hop_plan_basis(self.batch.payload, self.recipe.payload),
            "additions": deepcopy(self.additions),
            "packages": {
                retail["id"]: {
                    "passport": retail,
                    "evaluated_on": "2026-06-30",
                    "aging_version": "garetz-1",
                    "aging": {
                        "start": "2026-06-01",
                        "retail": "2026-06-30",
                        "start_source": "industrial_date",
                        "calendar_hemisphere": None,
                        "period_days": [29, 0, 0],
                        # Independent legacy reference: 29 days at +2 °C, SF=.05.
                        "factor": 0.9989917847136192,
                        "remaining_aa": 0.09989917847136193,
                        "ba": {
                            "base": 0.0475,
                            "alternatives": [0.02, 0.09],
                            "from_catalog": False,
                            "reference_conditions_unconfirmed": False,
                        },
                        "loss": {
                            "base": 0.25,
                            "alternatives": [0.35, 0.40],
                            "from_catalog": False,
                            "reference_conditions_unconfirmed": False,
                        },
                        "exposures": [{"days": 0.63114915838969, "retail_c": None}],
                    },
                },
                unavailable["id"]: {
                    "passport": unavailable,
                    "evaluated_on": "2026-06-30",
                    "aging_version": "garetz-1",
                    "unavailable_reason": "day_required_for_purchase_or_industrial",
                },
            },
            "forecast": {
                "baseline_ibu": 23,
                "model_version": "smph-1",
                "input_basis": "0" * 64,
            },
        }
        batch = self.loader.batch_payload(
            {**self.batch.payload, "hop_plan": historical}
        )
        with self.store.transaction():
            revision = self.store.replace(
                "batch",
                self.batch_id,
                batch,
                expected_revision=self.batch.revision,
                summary=batch_summary(batch),
            )

        def assert_read_and_restore(expected, label):
            backup = self.path.with_name(f"{label}.sqlite3")
            with (
                closing(sqlite3.connect(self.path)) as source,
                closing(sqlite3.connect(backup)) as target,
            ):
                source.backup(target)
            for path in (self.path, backup):
                with open_document_store(path) as restored:
                    planning = BatchPlanning(restored, DocumentLoader())
                    document, status = planning.read_hop_plan(self.batch_id)
                    self.assertEqual(status, HopPlanStatus.CURRENT)
                    self.assertEqual(document.payload["hop_plan"], expected)

        assert_read_and_restore(historical, "legacy")
        draft = self.planning.refresh_hop_plan_aging(
            self.batch_id, expected_revision=revision
        )
        self.assertEqual(draft.plan["additions"], self.additions)
        self.assertNotIn("forecast", draft.plan)
        for package in (retail, unavailable):
            new = draft.plan["packages"][package["id"]]
            self.assertEqual(new["passport"], package)
            self.assertEqual(new["evaluated_on"], "2026-06-30")
            self.assertEqual(new["aging_version"], "garetz-1/month-midpoint-1")
            self.assertNotIn("unavailable_reason", new)
        self.assertEqual(
            draft.plan["packages"][retail["id"]]["aging"]["period_days"], [14, 15, 0]
        )
        self.assertEqual(
            draft.plan["packages"][unavailable["id"]]["aging"]["purchase"], "2026-06-15"
        )
        assert_read_and_restore(historical, "pending")
        accepted = self.planning.accept_hop_plan(draft)
        self.assertEqual(accepted.payload["hop_plan"], draft.plan)
        assert_read_and_restore(draft.plan, "accepted")

    def test_unknown_aa_and_technology_changes_preserve_absolute_doses(self):
        package = self.packages.create(
            {
                "name": "Cascade",
                "observed_on": "2026-01-01",
                "industrial_packed": _DAY,
                "purchased": _DAY,
            }
        )
        package_id = package.payload["id"]
        self.additions[0]["package_id"] = package_id
        saved = self.save_manual()
        plan = saved.payload["hop_plan"]
        self.assertIsNone(plan["packages"][package_id]["aging"]["remaining_aa"])
        cooled = self.planning.update_cooling(
            self.batch_id,
            expected_revision=saved.revision,
            cooling={"chiller_type": "plate"},
        )
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id),
            (cooled, HopPlanStatus.RECONFIRM),
        )
        self.assertEqual(cooled.payload["hop_plan"], plan)
        scaled = self.planning.update_water_volumes(
            self.batch_id,
            expected_revision=cooled.revision,
            **(_VOLUMES | {"mash_water_volume": 40}),
            expected_recipe_revision=self.recipe.revision,
            recipe_scale=2,
        )
        self.assertEqual(scaled.payload["hop_plan"], plan)
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id),
            (scaled, HopPlanStatus.RECONFIRM),
        )

    def test_author_ibu_and_prechiller_do_not_change_calculation_basis(self):
        author = {"method": "Tinseth", "value": {"value": 20, "unit": "IBUs"}}
        self.beer["ibu_estimate"] = author
        self.reimport()
        initial = self.planning.update_cooling(
            self.batch_id,
            expected_revision=self.batch.revision,
            cooling={"chiller_type": "immersion", "use_prechiller": False},
        )
        saved = self.planning.accept_hop_plan(
            self.planning.draft_hop_plan(
                self.batch_id,
                self.additions,
                expected_revision=initial.revision,
            )
        )
        draft = self.planning.draft_hop_plan(
            self.batch_id, self.additions, expected_revision=saved.revision
        )
        changed_author = {"method": "Other", "value": {"value": 35, "unit": "IBUs"}}
        self.beer["ibu_estimate"] = changed_author
        self.reimport()
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (saved, HopPlanStatus.CURRENT)
        )
        accepted = self.planning.accept_hop_plan(draft)
        self.assertEqual(accepted.payload["hop_plan"]["author_ibu"], author)

        toggled = self.planning.update_cooling(
            self.batch_id,
            expected_revision=accepted.revision,
            cooling={"chiller_type": "immersion", "use_prechiller": True},
        )
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (toggled, HopPlanStatus.CURRENT)
        )
        prepared = self.planning.draft_hop_plan(
            self.batch_id, self.additions, expected_revision=toggled.revision
        )
        self.assertEqual(prepared.plan["basis"], draft.plan["basis"])
        reconfirmed = self.planning.accept_hop_plan(prepared)
        self.assertEqual(reconfirmed.payload["hop_plan"]["author_ibu"], changed_author)
        changed = self.planning.update_cooling(
            self.batch_id,
            expected_revision=reconfirmed.revision,
            cooling={"chiller_type": "plate"},
        )
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id),
            (changed, HopPlanStatus.RECONFIRM),
        )

    def test_scaled_plan_reads_as_history_after_source_recipe_is_pinned(self):
        scaled = self.planning.update_water_volumes(
            self.batch_id,
            expected_revision=self.batch.revision,
            **(_VOLUMES | {"mash_water_volume": 40}),
            expected_recipe_revision=self.recipe.revision,
            recipe_scale=2,
        )
        saved = self.planning.accept_hop_plan(
            self.planning.draft_hop_plan(
                self.batch_id,
                self.additions,
                expected_revision=scaled.revision,
            )
        )
        plan = saved.payload["hop_plan"]
        self.assertEqual(
            self.planning.read_hop_plan(self.batch_id), (saved, HopPlanStatus.CURRENT)
        )
        started = self.planning.start(
            self.batch_id,
            expected_revision=saved.revision,
            expected_recipe_revision=self.recipe.revision,
        )
        historical, status = self.planning.read_hop_plan(self.batch_id)
        self.assertEqual(status, HopPlanStatus.HISTORICAL)
        self.assertEqual(historical, started)
        self.assertEqual(historical.payload["hop_plan"], plan)
        source_hops = historical.payload["brew"]["recipe"]["beerjson"]["ingredients"][
            "hop_additions"
        ]
        self.assertEqual(source_hops[0]["amount"], {"value": 30, "unit": "g"})
        self.assertEqual(plan["additions"][0]["grams"], 31)

    def test_accept_refuses_unconfirmed_calculations_without_writing(self):
        saved = self.save_manual()
        draft = self.planning.draft_hop_plan(
            self.batch_id, self.additions, expected_revision=saved.revision
        )
        with_forecast = deepcopy(draft.plan)
        del with_forecast["unavailable_reason"]
        with_forecast["forecast"] = {
            "baseline_ibu": 123,
            "model_version": "invented",
            "input_basis": "0" * 64,
        }
        for plan in (
            with_forecast,
            {**draft.plan, "target_ibu": 99},
            {**draft.plan, "unavailable_reason": "invented"},
        ):
            with self.subTest(plan=plan):
                with self.assertRaisesRegex(ValueError, "Only manual hop plans"):
                    self.planning.accept_hop_plan(draft._replace(plan=plan))
                self.assertEqual(self.planning.read(self.batch_id), saved)

    def test_export_uses_only_the_current_or_pinned_accepted_forecast(self):
        self._prepare_export_plan("Saaz")
        manual = self._export_hops()
        self.assertEqual(manual["ibu_estimate"], self.beer["ibu_estimate"])
        self.assertIn("manual_plan", manual["notes"])

        # Represent a future accepted direct forecast without opening acceptance here.
        updated = deepcopy(self.batch.payload)
        plan = updated["hop_plan"]
        del plan["unavailable_reason"]
        plan["forecast"] = {
            "baseline_ibu": 0,
            "model_version": "smph-1",
            "input_basis": "0" * 64,
        }
        validated = self.loader.batch_payload(updated)
        with self.store.transaction():
            revision = self.store.replace(
                "batch",
                self.batch_id,
                validated,
                expected_revision=self.batch.revision,
                summary=batch_summary(validated),
            )

        expected = {"method": "Other", "value": {"unit": "IBUs", "value": 0}}
        current = self._export_hops()
        self.assertEqual(current["ibu_estimate"], expected)
        self.assertIn("accepted hop plan (smph-1, day 42)", current["notes"])
        self.assertIn("pinned package", current["notes"])
        self.assertEqual(current["ingredients"], manual["ingredients"])

        original_gravity = self.beer.get("original_gravity")
        self.beer["original_gravity"] = {"unit": "sg", "value": 1.075}
        self.reimport()
        stale = self._export_hops()
        self.assertEqual(stale["ibu_estimate"], self.beer["ibu_estimate"])
        self.assertIn("saved hop plan is not current", stale["notes"])
        if original_gravity is None:
            self.beer.pop("original_gravity")
        else:
            self.beer["original_gravity"] = original_gravity
        self.reimport()

        started = self.planning.start(
            self.batch_id,
            expected_revision=revision,
            expected_recipe_revision=self.recipe.revision,
        )
        self.assertEqual(self._export_hops()["ibu_estimate"], expected)
        BrewJournal(self.store, self.loader, {}).execute(
            self.batch_id,
            "cancel_brew",
            {},
            expected_revision=started.revision,
            occurred_at=BREW_START + timedelta(hours=1),
        )
        self.assertEqual(self._export_hops()["ibu_estimate"], expected)

    def test_magnum_months_pin_resolution_and_storage_exposure(self):
        def month(value):
            return {"precision": "month", "value": value, "source": "reported"}

        for packaging, expected in (
            (None, (13.6448866141, 13.3756542123)),
            ("vacuum", (13.6448866141, 13.3756542123)),
            ("air", (13.49475254, 13.11544331)),
        ):
            with self.subTest(packaging=packaging):
                retail = {"temperature_c": 4}
                if packaging:
                    retail["packaging"] = packaging
                package = self.packages.create(
                    {
                        "name": "Magnum",
                        "declared_aa_pct": 14,
                        "observed_on": "2026-12-28",
                        "harvest_year": {"value": 2025, "source": "reported"},
                        "industrial_packed": month("2025-11"),
                        "retail_repacked": month("2026-11"),
                        "purchased": month("2026-12"),
                        "retail_storage": retail,
                        "home_storage": {"temperature_c": -18, "packaging": "vacuum"},
                    }
                )
                evaluated_on = date(2026, 12, 28)
                snapshot = snapshot_package(package.payload, evaluated_on)
                aging = snapshot["aging"]
                self.assertEqual(snapshot["passport"], package.payload)
                self.assertEqual(snapshot["aging_version"], "garetz-1/month-midpoint-1")
                self.assertEqual(
                    (aging["start"], aging["retail"], aging["purchase"]),
                    ("2025-11-15", "2026-11-15", "2026-12-14"),
                )
                self.assertEqual(aging["period_days"], [365, 29, 14])
                self.assertEqual(
                    aging["reported_intervals"][-1],
                    {"fact": "purchased", "first": "2026-12-01", "last": "2026-12-31"},
                )
                self.assertAlmostEqual(
                    aging["remaining_aa"] * 100, expected[0], places=7
                )
                self.assertAlmostEqual(
                    14 * retention(aging["exposures"][0]["days"], 0.40),
                    expected[1],
                    places=7,
                )
                self.assertEqual(
                    snapshot_package(package.payload, evaluated_on), snapshot
                )

        moved = self.planning.reschedule(
            self.batch_id,
            "2026-12-28T10:00:00+05:00",
            expected_revision=self.batch.revision,
        )
        package_id = package.payload["id"]
        self.additions[0]["package_id"] = package_id
        draft = self.planning.draft_hop_plan(
            self.batch_id,
            self.additions,
            expected_revision=moved.revision,
        )
        self.assertEqual(draft.plan["packages"][package_id], snapshot)
        accepted = self.planning.accept_hop_plan(draft)
        self.packages.update(
            package_id,
            package.revision,
            {**package.payload["facts"], "declared_aa_pct": 10},
        )
        reopened, status = self.planning.read_hop_plan(self.batch_id)
        self.assertEqual(status, HopPlanStatus.CURRENT)
        self.assertEqual(reopened.payload["hop_plan"]["packages"][package_id], snapshot)

        moved = self.planning.reschedule(
            self.batch_id,
            "2026-12-30T10:00:00+05:00",
            expected_revision=accepted.revision,
        )
        refreshed = self.planning.refresh_hop_plan_aging(
            self.batch_id,
            expected_revision=moved.revision,
        )
        self.assertEqual(refreshed.plan["additions"], self.additions)
        new_snapshot = refreshed.plan["packages"][package_id]
        self.assertEqual(new_snapshot["passport"], package.payload)
        self.assertEqual(new_snapshot["aging"]["purchase"], "2026-12-15")
        self.assertEqual(
            self.planning.read(self.batch_id).payload["hop_plan"]["packages"][
                package_id
            ],
            snapshot,
        )

    def test_month_boundaries_propagate_exact_dates_both_ways(self):
        for observed, industrial, retail, expected in (
            (
                "2024-02-29",
                "2024-02",
                "2024-02-29",
                ("2024-02-15", "2024-02-29", "2024-02-29"),
            ),
            ("2025-02-28", "2025-02-28", "2025-02", ("2025-02-28",) * 3),
            (
                "2026-01-31",
                "2026-01",
                "2026-01",
                ("2026-01-04", "2026-01-08", "2026-01-16"),
            ),
            ("2026-01-14", "2026-01-15", "2026-01", None),
        ):
            with self.subTest(observed=observed):
                facts = {"name": "Magnum", "observed_on": observed}
                for key, value in (
                    ("industrial_packed", industrial),
                    ("retail_repacked", retail),
                    ("purchased", observed[:7]),
                ):
                    facts[key] = {
                        "value": value,
                        "precision": "month" if len(value) == 7 else "day",
                        "source": "reported",
                    }
                package = self.packages.create(facts)
                snapshot = snapshot_package(
                    package.payload, date.fromisoformat(observed)
                )
                if expected is None:
                    self.assertEqual(
                        snapshot["unavailable_reason"],
                        "industrial_after_retail_purchase_or_observation",
                    )
                else:
                    aging = snapshot["aging"]
                    self.assertEqual(
                        (aging["start"], aging["retail"], aging["purchase"]), expected
                    )
                    before = snapshot_package(
                        package.payload,
                        date.fromisoformat(observed[:7] + "-01") - timedelta(days=1),
                    )
                    self.assertEqual(
                        before["unavailable_reason"], "brew_before_purchase"
                    )

    def test_partial_dates_distinguish_conflicts_and_keep_original_precision(self):
        month = {"precision": "month", "value": "2026-01", "source": "label"}
        facts = {"name": "Cascade", "observed_on": "2026-03-01", "purchased": month}
        for industrial, reason in (
            (_DAY, None),
            (
                {**_DAY, "value": "2026-02-01"},
                "industrial_after_retail_purchase_or_observation",
            ),
            (
                {**month, "value": "2026-02"},
                "industrial_after_retail_purchase_or_observation",
            ),
        ):
            with self.subTest(industrial=industrial):
                package = self.packages.create(
                    {**facts, "industrial_packed": industrial}
                )
                package_id = package.payload["id"]
                self.additions[0]["package_id"] = package_id
                draft = self.planning.draft_hop_plan(
                    self.batch_id, self.additions, expected_revision=self.batch.revision
                )
                snapshot = draft.plan["packages"][package_id]
                self.assertEqual(snapshot["passport"], package.payload)
                if reason is None:
                    self.assertEqual(snapshot["aging"]["purchase"], "2026-01-16")
                    self.assertNotIn("unavailable_reason", snapshot)
                else:
                    self.assertEqual(snapshot["unavailable_reason"], reason)
                    self.assertNotIn("aging", snapshot)

    def _export_hops(self):
        result = _export_command(
            self.store, {"type": "brewery/batches/export", "batch_id": self.batch_id}
        )
        return json.loads(result["document"])["beerjson"]["recipes"][0]

    def _create_recipe_from_brew(self):
        return _export_command(
            self.store,
            {
                "type": "brewery/batches/create_recipe",
                "batch_id": self.batch_id,
                "name": "Fact",
            },
        )

    def _prepare_export_plan(self, variety, origin=None):
        dry = _hop("Dry", 13, "g", "add_to_fermentation", 0)
        source = _hop("Saaz", 20, "g", "add_to_boil", 60)
        source.update(
            alpha_acid={"unit": "%", "value": 6},
            form="leaf",
            year="2024",
            product_id="lot-A",
            origin="Old place",
            producer="Old supplier",
            beta_acid={"unit": "%", "value": 3},
        )
        self.beer["ingredients"]["hop_additions"] = [dry, source]
        self.beer["ibu_estimate"] = {
            "method": "Tinseth",
            "value": {"unit": "IBUs", "value": 27},
        }
        self.reimport()
        facts = {
            "name": variety,
            "declared_aa_pct": 9,
            "observed_on": "2026-06-30",
            "form": {"kind": "pellet", "source": "label"},
            "harvest_year": {"value": 2026, "source": "label"},
        }
        if origin is not None:
            facts["growing_origin"] = {"place": origin, "source": "label"}
        pkg = self.packages.create(facts)
        self.additions = [
            {
                "recipe_addition_index": 0,
                "grams": 13,
                "variety": "Dry",
                "in_correction_group": False,
            },
            {
                "recipe_addition_index": 1,
                "grams": 30,
                "variety": variety,
                "package_id": pkg.payload["id"],
                "in_correction_group": True,
            },
        ]
        self.batch = self.save_manual()
        return dry, source

    def _replace_brew(self, started, journal):
        fixture = completed_brew_batch()["brew"]
        updated = deepcopy(started.payload)
        fixture["recipe"] = updated["brew"]["recipe"]
        updated["brew"] = {**fixture, "journal": journal}
        validated = self.loader.batch_payload(updated)
        with self.store.transaction():
            return self.store.replace(
                "batch",
                self.batch_id,
                validated,
                expected_revision=started.revision,
                summary=batch_summary(validated),
            )

    def test_hop_export_round_trip_and_unknown_actual_identity(self):
        dry, original = self._prepare_export_plan("B", "Yakima")
        planned = self._export_hops()
        self.assertEqual(planned["ingredients"]["hop_additions"][0], dry)
        selected = planned["ingredients"]["hop_additions"][1]
        self.assertEqual(
            selected,
            {
                "name": "B",
                "alpha_acid": {"unit": "%", "value": 9},
                "amount": {"unit": "g", "value": 30},
                "timing": original["timing"],
                "form": "pellet",
                "year": "2026",
                "origin": "Yakima",
            },
        )
        self.assertEqual(planned["ibu_estimate"], self.beer["ibu_estimate"])
        started = self.planning.start(
            self.batch_id,
            expected_revision=self.batch.revision,
            expected_recipe_revision=self.recipe.revision,
        )
        self.assertEqual(
            self._export_hops()["ingredients"]["hop_additions"][1], selected
        )
        entries = completed_brew_batch()["brew"]["journal"]
        actual = journal_entry(
            90,
            "boil",
            "ingredient_added",
            id="hop-actual",
            ingredient_kind="hop",
            recipe_addition_index=1,
            amount={"unit": "g", "value": 35},
            actual_hop={"variety": "B"},
        )
        self._replace_brew(started, [*entries, actual])
        completed = self._export_hops()
        self.assertEqual(completed["ingredients"]["hop_additions"], [dry, original])
        self.assertIn("B (hop #2), 35 g: AA unknown", completed["notes"])
        self.assertEqual(self._export_hops(), completed)
        self.assertIn("Recorded 42 min before end of boil", completed["notes"])
        created = self._create_recipe_from_brew()["recipe"]["beerjson"]
        self.assertIn("Recorded 42 min before end of boil", created["notes"])
        self.assertEqual(created["ingredients"]["hop_additions"], [dry, original])
        self.assertEqual(created["notes"], completed["notes"])
        self.assertEqual(
            self.catalog.read(self.recipe.payload["id"]).payload["beerjson"][
                "ingredients"
            ]["hop_additions"],
            [dry, original],
        )

    def test_completed_exports_distinguish_skipped_and_unmeasured_hops(self):
        dry, original = self._prepare_export_plan("B")
        started = self.planning.start(
            self.batch_id,
            expected_revision=self.batch.revision,
            expected_recipe_revision=self.recipe.revision,
        )
        entries = completed_brew_batch()["brew"]["journal"]
        legacy_fact = journal_entry(
            90,
            "boil",
            "ingredient_added",
            id="legacy-hop",
            ingredient_kind="hop",
            recipe_addition_index=1,
            actual_hop={"variety": "B"},
        )
        for facts, expected in (
            (entries, "B (hop #2): no recorded addition; planned 30 g"),
            ([*entries, legacy_fact], "B (hop #2), dose unknown: AA unknown"),
        ):
            with self.subTest(expected=expected):
                self._replace_brew(started, facts)
                exported = self._export_hops()
                created = self._create_recipe_from_brew()["recipe"]["beerjson"]
                for recipe in (exported, created):
                    self.assertEqual(
                        recipe["ingredients"]["hop_additions"], [dry, original]
                    )
                    self.assertEqual(recipe["ibu_estimate"], self.beer["ibu_estimate"])
                    self.assertIn(expected, recipe["notes"])
                    self.assertNotIn("B (hop #2), 20 g", recipe["notes"])
                started = self.planning.read(self.batch_id)

    def test_completed_exports_distinguish_negative_and_zero_actual_mass(self):
        _, original = self._prepare_export_plan("B")
        started = self.planning.start(
            self.batch_id,
            expected_revision=self.batch.revision,
            expected_recipe_revision=self.recipe.revision,
        )
        entries = completed_brew_batch()["brew"]["journal"]
        note = "B (hop #2): actual mass unavailable; recipe dose retained."
        for mass, expected, unavailable in (
            (-1, original["amount"], True),
            (0, {"unit": "g", "value": 0}, False),
        ):
            with self.subTest(mass=mass):
                fact = journal_entry(
                    90,
                    "boil",
                    "ingredient_added",
                    id="legacy-hop",
                    ingredient_kind="hop",
                    recipe_addition_index=1,
                    actual_hop={"variety": "B", "declared_aa_pct": 9},
                    amount={"unit": "g", "value": mass},
                )
                self._replace_brew(started, [*entries, fact])
                for recipe in (
                    self._export_hops(),
                    self._create_recipe_from_brew()["recipe"]["beerjson"],
                ):
                    hop = recipe["ingredients"]["hop_additions"][1]
                    self.assertEqual(hop["name"], "B")
                    self.assertEqual(hop["alpha_acid"], {"unit": "%", "value": 9})
                    self.assertEqual(hop["amount"], expected)
                    self.assertEqual(note in recipe["notes"], unavailable)
                started = self.planning.read(self.batch_id)

    def test_same_sort_new_lot_survives_creation_and_reimport(self):
        dry, original = self._prepare_export_plan("Saaz", "Žatec")
        started = self.planning.start(
            self.batch_id,
            expected_revision=self.batch.revision,
            expected_recipe_revision=self.recipe.revision,
        )
        self._replace_brew(
            started,
            [
                *completed_brew_batch()["brew"]["journal"],
                journal_entry(
                    90,
                    "boil",
                    "ingredient_added",
                    id="saaz-lot",
                    ingredient_kind="hop",
                    recipe_addition_index=1,
                    amount={"unit": "g", "value": 30},
                ),
            ],
        )
        result = self._create_recipe_from_brew()
        created = result["recipe"]
        reimported = self.catalog.reimport(
            created["id"],
            json.dumps(
                {"beerjson": {"version": 3.0, "recipes": [self._export_hops()]}}
            ),
            0,
            expected_revision=result["revision"],
        ).payload["beerjson"]
        expected = [
            dry,
            {
                "name": "Saaz",
                "form": "pellet",
                "year": "2026",
                "origin": "Žatec",
                "alpha_acid": {"unit": "%", "value": 9},
                "amount": {"unit": "g", "value": 30},
                "timing": {
                    "use": "add_to_boil",
                    "time": {"unit": "sec", "value": 2520},
                },
            },
        ]
        for recipe in (self._export_hops(), created["beerjson"], reimported):
            self.assertEqual(recipe["ingredients"]["hop_additions"], expected)
            self.assertEqual(recipe["ibu_estimate"], self.beer["ibu_estimate"])
        self.assertEqual(
            self.catalog.read(self.recipe.payload["id"]).payload["beerjson"][
                "ingredients"
            ]["hop_additions"],
            [dry, original],
        )

    def test_effective_dose_reaches_program_journal_report_and_cancelled_export(self):
        _, original = self._prepare_export_plan("B")
        started = self.planning.start(
            self.batch_id,
            expected_revision=self.batch.revision,
            expected_recipe_revision=self.recipe.revision,
        )
        entries = completed_brew_batch()["brew"]["journal"]
        cutoff = BREW_START + timedelta(minutes=90)
        revision = self._replace_brew(
            started,
            [entry for entry in entries if entry["occurred_at"] < cutoff.isoformat()],
        )
        journal = BrewJournal(self.store, self.loader, {})
        current = journal.read(self.batch_id)
        state = project(journal, current, cutoff, ZoneInfo("UTC"))
        row = next(item for item in state["additions"] if item["index"] == 1)
        self.assertEqual(row["name"], "B")
        recorded = journal.execute(
            self.batch_id,
            "add_hop",
            {"recipe_addition_index": 1},
            expected_revision=revision,
            occurred_at=cutoff,
        )
        addition = recorded.payload["brew"]["journal"][-1]
        self.assertEqual(addition["recipe_addition_index"], 1)
        self.assertEqual(addition["amount"], {"unit": "g", "value": 30})
        self.assertEqual(
            recorded.payload["brew"]["recipe"], started.payload["brew"]["recipe"]
        )
        later = cutoff + timedelta(minutes=1)
        corrected = journal.correct_entry(
            self.batch_id,
            addition["id"],
            {"amount": {"unit": "g", "value": 35}},
            expected_revision=recorded.revision,
            observed_at=later,
        )
        report = report_result(corrected, later)
        self.assertEqual(
            report["planned_hops"][1],
            {"index": 1, "name": "B", "amount": {"unit": "g", "value": 30}},
        )
        state = project(journal, corrected, later, ZoneInfo("UTC"))
        fact = next(
            row
            for stage in state["journal"]
            for row in stage["entries"]
            if row["entry"]["id"] == addition["id"]
        )
        self.assertEqual(fact["ingredient"]["name"], "B")
        self.assertEqual(fact["entry"]["amount"], {"unit": "g", "value": 35})
        journal.execute(
            self.batch_id,
            "cancel_brew",
            {},
            expected_revision=corrected.revision,
            occurred_at=later,
        )
        cancelled = self._export_hops()["ingredients"]["hop_additions"][1]
        self.assertEqual(cancelled["name"], "B")
        self.assertEqual(cancelled["amount"], {"unit": "g", "value": 30})
        self.assertEqual(cancelled["timing"], original["timing"])

    def test_same_sort_package_and_unknown_actual_aa(self):
        _, original = self._prepare_export_plan("Saaz")
        planned = self._export_hops()["ingredients"]["hop_additions"][1]
        self.assertEqual(
            (planned["name"], planned["form"], planned["year"]),
            ("Saaz", "pellet", "2026"),
        )
        self.assertFalse(
            {"origin", "product_id", "producer", "beta_acid"} & planned.keys()
        )
        started = self.planning.start(
            self.batch_id,
            expected_revision=self.batch.revision,
            expected_recipe_revision=self.recipe.revision,
        )
        entries = completed_brew_batch()["brew"]["journal"]
        self._replace_brew(
            started,
            [
                *entries,
                journal_entry(
                    90,
                    "boil",
                    "ingredient_added",
                    id="hop-actual",
                    ingredient_kind="hop",
                    recipe_addition_index=1,
                    amount={"unit": "g", "value": 35},
                    actual_hop={"variety": "Saaz"},
                ),
            ],
        )
        completed = self._export_hops()
        hop = completed["ingredients"]["hop_additions"][1]
        self.assertEqual(hop["alpha_acid"], original["alpha_acid"])
        self.assertEqual(hop["amount"], {"unit": "g", "value": 35})
        self.assertEqual(hop["timing"]["time"], {"unit": "sec", "value": 42 * 60})
        self.assertIn("package AA unknown; recipe AA retained", completed["notes"])

    def test_cultivation_hemisphere_is_explicit_and_pinned(self):
        moved = self.planning.reschedule(
            self.batch_id,
            "2026-12-16T10:00:00+05:00",
            expected_revision=self.batch.revision,
        )
        self.batch = moved
        facts = {
            "name": "Cascade",
            "observed_on": "2026-12-16",
            "purchased": {**_DAY, "value": "2026-12-16"},
            "retail_repacked": {**_DAY, "value": "2026-10-20"},
            "growing_origin": {"place": "Yakima", "source": "reported"},
        }
        for hemisphere, days in ((None, 172), ("south", 172), ("north", 353)):
            with self.subTest(hemisphere=hemisphere):
                origin = dict(facts["growing_origin"])
                if hemisphere is not None:
                    origin["hemisphere"] = hemisphere
                package = self.packages.create({**facts, "growing_origin": origin})
                package_id = package.payload["id"]
                self.additions[0]["package_id"] = package_id
                self.batch = self.save_manual()
                plan = self.batch.payload["hop_plan"]
                snapshot = plan["packages"][package_id]
                self.assertEqual(
                    snapshot["passport"]["facts"]["growing_origin"], origin
                )
                self.assertEqual(snapshot["aging"]["period_days"], [days, 57, 0])
                self.packages.update(package_id, package.revision, facts)
                self.assertEqual(
                    self.planning.read_hop_plan(self.batch_id),
                    (self.batch, HopPlanStatus.CURRENT),
                )

    def test_stale_plan_requires_explicit_recipe_choice_after_recipe_cas(self):
        saved = self.save_manual()
        old_revision = self.recipe.revision
        self.beer["ingredients"]["hop_additions"][0]["alpha_acid"]["value"] = 12
        self.reimport()
        with self.assertRaises(RevisionConflictError):
            self.planning.start(
                self.batch_id,
                expected_revision=saved.revision,
                expected_recipe_revision=old_revision,
                use_recipe_hops=True,
            )
        with self.assertRaises(HopPlanOutdatedError):
            self.planning.start(
                self.batch_id,
                expected_revision=saved.revision,
                expected_recipe_revision=self.recipe.revision,
            )
        self.assertEqual(self.planning.read(self.batch_id), saved)
        started = self.planning.start(
            self.batch_id,
            expected_revision=saved.revision,
            expected_recipe_revision=self.recipe.revision,
            use_recipe_hops=True,
        )
        self.assertEqual(started.payload["hop_plan_at_start"], "recipe")
        self.assertEqual(started.payload["hop_plan"], saved.payload["hop_plan"])
        self.assertEqual(started.payload["brew"]["recipe"], self.recipe.payload)

    def test_unknown_hemisphere_uses_both_calendars_for_retail_month(self):
        moved = self.planning.reschedule(
            self.batch_id,
            "2026-12-27T10:00:00+05:00",
            expected_revision=self.batch.revision,
        )
        for month, start, hemisphere in (
            ("10", "2026-05-01", "south"),
            ("11", "2026-11-01", "north"),
        ):
            with self.subTest(month=month):
                package = self.packages.create(
                    {
                        "name": "Cascade",
                        "observed_on": "2026-12-05",
                        "purchased": {**_DAY, "value": "2026-12-05"},
                        "retail_repacked": {
                            "precision": "month",
                            "value": f"2026-{month}",
                            "source": "retail_manufacture_assumption",
                        },
                    }
                )
                package_id = package.payload["id"]
                self.additions[0]["package_id"] = package_id
                draft = self.planning.draft_hop_plan(
                    self.batch_id, self.additions, expected_revision=moved.revision
                )
                snapshot = draft.plan["packages"][package_id]
                self.assertEqual(snapshot["passport"], package.payload)
                self.assertEqual(snapshot["aging"]["start_source"], "harvest_calendar")
                self.assertEqual(snapshot["aging"]["start"], start)
                self.assertEqual(snapshot["aging"]["calendar_hemisphere"], hemisphere)
