import json
import sqlite3
import unittest
from contextlib import closing
from copy import deepcopy
from dataclasses import asdict, replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from custom_components.brewery.documents.batch_planning import (
    BatchPlanning,
    BatchStartedError,
)
from custom_components.brewery.documents.hop_catalog import (
    hop_candidates,
    hop_card_details,
)
from custom_components.brewery.documents.hop_packages import HopPackages
from custom_components.brewery.documents.hop_plan import (
    HopPlanOutdatedError,
    HopPlanStatus,
)
from custom_components.brewery.documents.recipe_catalog import RecipeCatalog
from custom_components.brewery.documents.schema_loader import DocumentLoader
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
