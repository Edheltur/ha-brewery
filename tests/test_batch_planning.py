import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from custom_components.brewery.documents.batch_planning import (
    BatchPlanning,
    BatchStartedError,
)
from custom_components.brewery.documents.recipe_catalog import (
    RecipeCatalog,
    RecipeInUseError,
)
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from custom_components.brewery.domain.calculations.water_volumes import (
    UnsupportedMashError,
)
from custom_components.brewery.domain.storage.sqlite import (
    RevisionConflictError,
    open_document_store,
)
from scripts.catalog_validation.schemas import SCHEMAS

_PLANNED_AT = "2026-12-05T10:00:00+05:00"
_VOLUMES = {
    "mash_water_volume": 18.5,
    "sparge_water_volume": 0.0,
    "sparge_water_reserve_volume": 3.0,
}
_TEMPERATURE = {"value": 67, "unit": "C"}


class BatchPlanningTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = DocumentLoader(SCHEMAS)
        cls.recipe = json.loads((SCHEMAS / "recipe.json").read_text())["examples"][0][
            "beerjson"
        ]

    def setUp(self) -> None:
        directory = self.enterContext(TemporaryDirectory())
        self.path = Path(directory) / "brewery.db"
        self.store = self.enterContext(open_document_store(self.path))
        self.catalog = RecipeCatalog(self.store, self.loader)
        self.planning = BatchPlanning(self.store, self.loader)

    def test_suggestions_distinguish_zero_missing_and_mixed_units(self) -> None:
        infusion = _step("infusion", {"value": 19, "unit": "l"})
        second_infusion = _step("infusion", {"value": 500, "unit": "ml"})
        sparge = _step("sparge", {"value": 0, "unit": "l"})
        for steps, expected in (
            ([], (None, None, 2)),
            ([infusion, second_infusion, _step("temperature"), sparge], (19.5, 0, 2)),
            ([infusion, _step("infusion"), sparge], (None, 0, 2)),
            ([infusion, sparge, _step("sparge")], (19, None, 2)),
            ([_step("temperature")], (None, None, 2)),
        ):
            with self.subTest(steps=steps):
                recipe = self.catalog.import_new(self._beerjson(*steps), 0).payload
                self.assertEqual(self.planning.defaults(recipe["id"]), expected)

    def test_unsupported_mash_can_be_imported_and_viewed(self) -> None:
        for kind in ("decoction", "souring mash", "souring wort", "drain mash tun"):
            with self.subTest(kind=kind):
                recipe = self.catalog.import_new(self._beerjson(_step(kind)), 0)
                recipe_id = recipe.payload["id"]
                self.assertEqual(self.catalog.read(recipe_id), recipe)
                with self.assertRaises(UnsupportedMashError):
                    self.planning.defaults(recipe_id)
                with self.assertRaises(UnsupportedMashError):
                    self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)
        self.assertEqual(self.store.list_documents("batch"), [])

    def test_reimport_and_reschedule_preserve_saved_plan(self) -> None:
        recipe_id = self.catalog.import_new(self._beerjson(), 0).payload["id"]
        batch = self.planning.create(
            recipe_id,
            _PLANNED_AT,
            clarifications={"chiller_type": "immersion"},
            **_VOLUMES,
        ).payload
        self.catalog.reimport(
            recipe_id,
            self._beerjson(_step("infusion", {"value": 22, "unit": "l"})),
            0,
            expected_revision=1,
        )
        self.assertEqual(
            self.planning.recipe(batch)["beerjson"]["mash"]["mash_steps"][0]["amount"][
                "value"
            ],
            22,
        )
        moved_at = "2026-12-07T10:00:00Z"
        moved = self.planning.reschedule(batch["id"], moved_at, expected_revision=1)
        self.assertEqual(moved.payload["brew"]["planned_at"], moved_at)
        self.assertEqual(moved.payload["clarifications"], batch["clarifications"])
        self.assertEqual(
            moved.payload["water_plan"],
            {key: {"value": value, "unit": "l"} for key, value in _VOLUMES.items()},
        )
        with self.assertRaises(RevisionConflictError):
            self.planning.update_water_volumes(
                batch["id"], expected_revision=1, **_VOLUMES
            )
        updated = self.planning.update_water_volumes(
            batch["id"],
            expected_revision=moved.revision,
            **{**_VOLUMES, "mash_water_volume": 21},
        )
        with open_document_store(self.path) as reopened:
            self.assertEqual(
                BatchPlanning(reopened, self.loader).read(batch["id"]), updated
            )
        self.assertEqual(
            updated.payload["water_plan"]["mash_water_volume"]["value"], 21
        )

    def test_volume_change_invalidates_accepted_salts(self) -> None:
        batch = json.loads((SCHEMAS / "batch.json").read_text())["examples"][0]
        self.store.insert("batch", batch["id"], batch)
        original = {field: batch["water_plan"][field]["value"] for field in _VOLUMES}
        confirmed = self.planning.update_water_volumes(
            batch["id"], expected_revision=1, **original
        )
        self.assertIn("salt_additions", confirmed.payload["water_plan"])
        changed = self.planning.update_water_volumes(
            batch["id"],
            expected_revision=confirmed.revision,
            **{**original, "sparge_water_reserve_volume": 0},
        )
        self.assertNotIn("salt_additions", changed.payload["water_plan"])

    def test_creation_rejects_bad_volumes_and_date(self) -> None:
        recipe_id = self.catalog.import_new(self._beerjson(), 0).payload["id"]
        for invalid in (-1, float("inf"), float("nan"), True):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.planning.create(
                    recipe_id,
                    _PLANNED_AT,
                    **{**_VOLUMES, "sparge_water_volume": invalid},
                )
        with self.assertRaises(DocumentValidationError):
            self.planning.create(recipe_id, "2026-12-05T10:00:00", **_VOLUMES)
        self.assertEqual(self.store.list_documents("batch"), [])

    def test_recipe_deletion_requires_relink_or_removal(self) -> None:
        first = self.catalog.import_new(self._beerjson(), 0).payload["id"]
        second = self.catalog.import_new(self._beerjson(), 0).payload["id"]
        batch_id = self.planning.create(first, _PLANNED_AT, **_VOLUMES).payload["id"]
        with self.assertRaises(RecipeInUseError):
            self.catalog.delete(first, expected_revision=1)
        relinked = self.planning.change_recipe(batch_id, second, expected_revision=1)
        self.catalog.delete(first, expected_revision=1)
        with self.assertRaises(RecipeInUseError):
            self.catalog.delete(second, expected_revision=1)
        self.planning.delete(batch_id, expected_revision=relinked.revision)
        self.catalog.delete(second, expected_revision=1)
        self.assertEqual(self.catalog.list(), [])

    def test_started_batch_keeps_snapshot_and_rejects_planning_changes(self) -> None:
        recipe = self.catalog.import_new(self._beerjson(), 0).payload
        brew = json.loads((SCHEMAS / "brew.json").read_text())["examples"][-1]
        brew["recipe"] = recipe
        batch = self.loader.batch_payload({"id": "started", "brew": brew})
        self.store.insert("batch", batch["id"], batch)

        self.catalog.delete(recipe["id"], expected_revision=1)
        self.assertEqual(self.planning.recipe(batch), recipe)
        with self.assertRaises(BatchStartedError):
            self.planning.update_water_volumes(
                batch["id"], expected_revision=1, **_VOLUMES
            )
        with self.assertRaises(BatchStartedError):
            self.planning.reschedule(batch["id"], _PLANNED_AT, expected_revision=1)
        with self.assertRaises(BatchStartedError):
            self.planning.delete(batch["id"], expected_revision=1)

    def _beerjson(self, *steps: dict[str, object]) -> str:
        recipe = {key: value for key, value in self.recipe.items() if key != "mash"}
        if steps:
            recipe["mash"] = {
                "name": "Mash",
                "grain_temperature": _TEMPERATURE,
                "mash_steps": steps,
            }
        return json.dumps({"beerjson": {"version": 2.06, "recipes": [recipe]}})


def _step(kind: str, amount: dict[str, object] | None = None) -> dict[str, object]:
    result = {
        "name": kind,
        "type": kind,
        "step_temperature": _TEMPERATURE,
        "step_time": {"value": 10, "unit": "min"},
    }
    if amount is not None:
        result["amount"] = amount
    return result
