import json
import sqlite3
import unittest
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from custom_components.brewery.adapters.planning import _project_kettle_volumes
from custom_components.brewery.documents.batch_planning import (
    BatchPlanning,
    BatchStartedError,
    DirectWaterCalculation,
    InverseWaterCalculation,
    LiquidBaseRequiredError,
    WaterPlanAcceptance,
    WaterPlanOutdatedError,
    WaterPlanRequiredError,
    WaterPlanStatus,
    WaterVolumesRequiredError,
)
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.process_registry import (
    ProcessSelectionError,
    select_process,
)
from custom_components.brewery.documents.recipe_catalog import (
    RecipeCatalog,
    RecipeInUseError,
)
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
    DocumentValidationError,
)
from custom_components.brewery.domain.calculations.brew_context import (
    build_brew_context,
)
from custom_components.brewery.domain.calculations.kettle_volume import (
    planned_post_boil_l,
)
from custom_components.brewery.domain.calculations.preparation import preparation_tasks
from custom_components.brewery.domain.calculations.recipe_scaling import (
    RecipeScalingError,
    scale_recipe,
    scale_water_volumes,
    validate_scaled_water_volumes,
)
from custom_components.brewery.domain.calculations.water_volumes import (
    UnsupportedMashError,
    water_volume_defaults,
)
from custom_components.brewery.domain.efsm import InvalidProcess
from custom_components.brewery.domain.efsm.addition_timing import build_action_time_plan
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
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

    def _mead_source(self):
        source = json.loads(self._beerjson())
        beer = source["beerjson"]["recipes"][0]
        beer["type"] = "mead"
        beer.pop("boil", None)
        ingredients = beer["ingredients"]
        ingredients["fermentable_additions"] = [
            {
                "name": "Honey",
                "type": "honey",
                "amount": {"unit": "kg", "value": 5},
                "color": {"unit": "EBC", "value": 6},
                "yield": {"potential": {"unit": "sg", "value": 1.035}},
            },
        ]
        water = {
            "name": "Water",
            **{
                ion: {"unit": "ppm", "value": 0}
                for ion in (
                    "calcium",
                    "magnesium",
                    "sodium",
                    "chloride",
                    "sulfate",
                    "bicarbonate",
                )
            },
        }
        ingredients["water_additions"] = [
            water | {"amount": {"unit": "l", "value": 12}},
            water | {"amount": {"unit": "ml", "value": 8000}},
        ]
        return source, ingredients

    def test_non_grain_total_water_scaling_and_reimport(self) -> None:
        source, ingredients = self._mead_source()
        recipe = self.catalog.import_new(json.dumps(source), 0)
        recipe_id = recipe.payload["id"]
        self.assertEqual(self.planning.defaults(recipe_id), (20, 0, 2))

        def preview(mash, sparge, *, restore=False):
            return self.planning.preview_scaling(
                recipe_id,
                None,
                None,
                enabled=True,
                restore=restore,
                expected_recipe_revision=recipe.revision,
                water=(mash, sparge),
            )

        for mash, sparge, scale in ((12, 8, 1), (16, 4, 1), (18, 12, 1.5)):
            with self.subTest(mash=mash, sparge=sparge):
                quote = preview(mash, sparge)
                self.assertEqual((quote.volumes, quote.scale), ((mash, sparge), scale))
                batch = self.planning.create(
                    recipe_id,
                    _PLANNED_AT,
                    expected_recipe_revision=recipe.revision,
                    recipe_scale=scale,
                    mash_water_volume=mash,
                    sparge_water_volume=sparge,
                    sparge_water_reserve_volume=3,
                )
                effective = self.planning.recipe(batch.payload)
                [honey] = effective["beerjson"]["ingredients"]["fermentable_additions"]
                self.assertEqual(honey["amount"]["value"], 5 * scale)
                [task] = preparation_tasks(batch.payload, recipe.payload)
                self.assertEqual(task.water_l, mash + sparge + 3)
        update = {
            "expected_recipe_revision": recipe.revision,
            "expected_revision": batch.revision,
            "recipe_scale": 1,
            "mash_water_volume": 20,
            "sparge_water_volume": 0,
            "sparge_water_reserve_volume": 3,
        }
        restored = self.planning.update_water_volumes(batch.payload["id"], **update)
        self.assertEqual(restored.revision, batch.revision + 1)
        self.assertEqual(
            preparation_tasks(restored.payload, recipe.payload)[0].water_l, 23
        )
        with self.assertRaises(RevisionConflictError):
            self.planning.update_water_volumes(batch.payload["id"], **update)
        self.assertEqual(self.planning.read(batch.payload["id"]), restored)
        batch = restored
        self.assertEqual(preview(None, None, restore=True).volumes, (20, 0))
        with self.assertRaises(RecipeScalingError):
            preview(0, 0)

        for amount, expected in ((None, None), ({"unit": "l", "value": 0}, 0)):
            water = ingredients["water_additions"][0]
            water.pop("amount", None)
            if amount is not None:
                water["amount"] = amount
            ingredients["water_additions"] = [water]
            recipe = self.catalog.reimport(
                recipe_id, json.dumps(source), 0, expected_revision=recipe.revision
            )
            self.assertEqual(self.planning.defaults(recipe_id), (expected, 0, 2))
            with self.assertRaises(RecipeScalingError):
                preview(16, 0)
            self.assertTrue(
                self.planning.scaling_outdated(batch.payload, recipe.payload)
            )
            self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)

    def test_extract_plans_from_water_additions(self) -> None:
        source, ingredients = self._mead_source()
        source["beerjson"]["recipes"][0]["type"] = "extract"
        ingredients["fermentable_additions"][0].update(
            name="Liquid malt extract", type="extract"
        )
        recipe = self.catalog.import_new(json.dumps(source), 0)
        recipe_id = recipe.payload["id"]
        batch = self.planning.create(
            recipe_id,
            _PLANNED_AT,
            expected_recipe_revision=recipe.revision,
            recipe_scale=1.5,
            mash_water_volume=18,
            sparge_water_volume=12,
            sparge_water_reserve_volume=2,
        )
        self.assertEqual(self.planning.defaults(recipe_id), (20, 0, 2))
        [extract] = self.planning.recipe(batch.payload)["beerjson"]["ingredients"][
            "fermentable_additions"
        ]
        self.assertEqual(extract["amount"]["value"], 7.5)
        self.assertEqual(
            preparation_tasks(batch.payload, recipe.payload)[0].water_l, 32
        )

    def test_non_grain_zero_water_requires_juice_and_only_mineralizes_reserve(
        self,
    ) -> None:
        source, ingredients = self._mead_source()
        del ingredients["water_additions"]
        ingredients["fermentable_additions"].append(
            {
                "name": "Apple juice",
                "type": "juice",
                "color": {"unit": "EBC", "value": 6},
                "yield": {"potential": {"unit": "sg", "value": 1.045}},
                "amount": {"unit": "l", "value": 20},
            }
        )
        process = {
            "initial_stage": "preparation",
            "stages": [
                {
                    "name": "preparation",
                    "commands": [{"name": "finish_test", "to": "completed"}],
                },
                {"name": "completed"},
            ],
        }
        path = self.path.with_name("test-mix.json")
        path.write_text(json.dumps(process), encoding="utf-8")
        with (
            patch.dict(
                "custom_components.brewery.documents.process_registry._CONFIGURATIONS",
                {"mix": path},
            ),
            patch(
                "custom_components.brewery.documents.process_registry._START_ENABLED",
                frozenset({"all_grain", "mix"}),
            ),
        ):
            for juice, confirmed, reserve in (
                (True, True, 0),
                (True, True, 2),
                (True, False, 0),
                (False, False, 0),
            ):
                with self.subTest(juice=juice, confirmed=confirmed, reserve=reserve):
                    ingredients["fermentable_additions"][-1]["amount"]["value"] = (
                        20 if juice else 0
                    )
                    recipe = self.catalog.import_new(json.dumps(source), 0)
                    recipe_id = recipe.payload["id"]
                    recipe = self.catalog.set_water_targets(
                        recipe_id, {"calcium": 40}, expected_revision=recipe.revision
                    )
                    batch = self.planning.create(
                        recipe_id,
                        _PLANNED_AT,
                        mash_water_volume=0,
                        sparge_water_volume=0,
                        sparge_water_reserve_volume=reserve,
                    )
                    batch_id = batch.payload["id"]
                    batch = self.planning.confirm_process(
                        batch_id,
                        expected_revision=batch.revision,
                        expected_recipe_revision=recipe.revision,
                        mode="mix",
                        liquid_base_confirmed=confirmed,
                    )

                    def start(
                        revision, recipe_revision=recipe.revision, *, batch_id=batch_id
                    ):
                        return self.planning.start(
                            batch_id,
                            expected_revision=revision,
                            expected_recipe_revision=recipe_revision,
                        )

                    if not juice:
                        with self.assertRaises(LiquidBaseRequiredError):
                            self.planning.confirm_process(
                                batch_id,
                                expected_revision=batch.revision,
                                expected_recipe_revision=recipe.revision,
                                mode="mix",
                                liquid_base_confirmed=True,
                            )
                    if not confirmed:
                        with self.assertRaises(LiquidBaseRequiredError):
                            start(batch.revision)
                        self.assertEqual(self.planning.read(batch_id), batch)
                        continue
                    if reserve:
                        with self.assertRaises(WaterPlanRequiredError):
                            start(batch.revision)
                        calculation = InverseWaterCalculation(())
                        quote = self.planning.preview_water_plan(
                            batch_id,
                            calculation,
                            expected_revision=batch.revision,
                        )
                        self.assertIsNone(quote.mineralization.mash)
                        self.assertEqual(
                            quote.mineralization.sparge.deviations_mg_l["calcium"], -40
                        )
                        batch = self.planning.accept_water_plan(
                            batch_id,
                            calculation,
                            confirmation=quote.confirmation,
                            expected_revision=batch.revision,
                        )
                    old_revision = recipe.revision
                    recipe = self.catalog.set_water_targets(
                        recipe_id, {"calcium": 50}, expected_revision=old_revision
                    )
                    self.assertEqual(recipe.revision, old_revision + 1)
                    with self.assertRaises(RevisionConflictError):
                        start(batch.revision)
                    with self.assertRaisesRegex(
                        ProcessSelectionError, "confirmation_required"
                    ):
                        start(batch.revision, recipe.revision)
                    self.assertEqual(self.planning.read(batch_id), batch)

                    batch = self.planning.confirm_process(
                        batch_id,
                        expected_revision=batch.revision,
                        expected_recipe_revision=recipe.revision,
                        mode="mix",
                        liquid_base_confirmed=True,
                    )
                    if reserve:
                        self.assertEqual(
                            self.planning.water_plan_status(batch.payload),
                            WaterPlanStatus.OUTDATED,
                        )
                        with self.assertRaises(WaterPlanOutdatedError):
                            start(batch.revision, recipe.revision)
                        with self.assertRaises(WaterPlanOutdatedError):
                            self.planning.accept_water_plan(
                                batch_id,
                                calculation,
                                confirmation=quote.confirmation,
                                expected_revision=batch.revision,
                            )
                        self.assertEqual(self.planning.read(batch_id), batch)
                        quote = self.planning.preview_water_plan(
                            batch_id, calculation, expected_revision=batch.revision
                        )
                        self.assertIsNone(quote.mineralization.mash)
                        self.assertEqual(
                            quote.mineralization.sparge.deviations_mg_l["calcium"], -50
                        )
                        batch = self.planning.accept_water_plan(
                            batch_id,
                            calculation,
                            confirmation=quote.confirmation,
                            expected_revision=batch.revision,
                        )
                    else:
                        self.assertEqual(
                            self.planning.water_plan_status(batch.payload),
                            WaterPlanStatus.MANUAL,
                        )
                    started = start(batch.revision, recipe.revision).payload
                    self.assertEqual(
                        started["brew"]["recipe"]["target_ions"],
                        recipe.payload["target_ions"],
                    )
                    if reserve:
                        self.assertEqual(
                            started["water_plan"]["calculated_profiles_mg_l"]["sparge"][
                                "calcium"
                            ],
                            0,
                        )
                    self.assertEqual(started["recipe_scale"], 1)
                    self.assertEqual(
                        "salt_additions" in started["water_plan"], bool(reserve)
                    )

    def test_extract_zero_profile_retains_empty_accepted_plan_after_restore(
        self,
    ) -> None:
        source, ingredients = self._mead_source()
        source["beerjson"]["recipes"][0]["type"] = "extract"
        ingredients["fermentable_additions"][0].update(name="Extract", type="extract")
        recipe = self.catalog.import_new(json.dumps(source), 0)
        recipe_id = recipe.payload["id"]
        catalog = self.loader.water_profiles(
            (SCHEMAS.parent / "data" / "extract_water_profiles.json").read_text()
        )
        e00 = next(
            profile
            for profile in catalog["profiles"]
            if profile["name"] == "extract_e00"
        )
        recipe = self.catalog.set_water_targets(
            recipe_id, e00["ions"]["values"], expected_revision=recipe.revision
        )
        batch = self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)
        batch_id = batch.payload["id"]
        test_graph = self.path.with_name("test-extract.json")
        test_graph.write_text(
            json.dumps(
                {
                    "initial_stage": "preparation",
                    "stages": [
                        {
                            "name": "preparation",
                            "commands": [{"name": "finish_test", "to": "completed"}],
                        },
                        {"name": "completed"},
                    ],
                }
            )
        )
        with (
            patch.dict(
                "custom_components.brewery.documents.process_registry._CONFIGURATIONS",
                {"mix": test_graph},
            ),
            patch(
                "custom_components.brewery.documents.process_registry._START_ENABLED",
                frozenset({"all_grain", "mix"}),
            ),
        ):
            batch = self.planning.confirm_process(
                batch_id,
                expected_revision=batch.revision,
                expected_recipe_revision=recipe.revision,
                mode="mix",
            )
            self.assertNotIn("salt_additions", batch.payload["water_plan"])
            self.assertEqual(
                self.planning.water_plan_status(batch.payload), WaterPlanStatus.REQUIRED
            )
            calculation = InverseWaterCalculation(())
            quote = self.planning.preview_water_plan(
                batch_id, calculation, expected_revision=batch.revision
            )
            accepted = self.planning.accept_water_plan(
                batch_id,
                calculation,
                confirmation=quote.confirmation,
                expected_revision=batch.revision,
            )
            with open_document_store(self.path) as reopened:
                planning = BatchPlanning(reopened, self.loader)
                restored = planning.read(batch_id)
                self.assertEqual(restored, accepted)
                self.assertEqual(
                    planning.water_plan_status(restored.payload),
                    WaterPlanStatus.ACCEPTED,
                )
                self.assertEqual(restored.payload["water_plan"]["salt_additions"], {})
                self.assertEqual(
                    planning.calculated_water_profiles(restored.payload),
                    dict.fromkeys(("mash", "sparge"), e00["ions"]["values"]),
                )
                started = planning.start(
                    batch_id,
                    expected_revision=restored.revision,
                    expected_recipe_revision=recipe.revision,
                )
                self.assertEqual(started.payload["water_plan"]["salt_additions"], {})
                self.assertEqual(
                    planning.water_plan_status(started.payload),
                    WaterPlanStatus.ACCEPTED,
                )

    def test_liquid_confirmation_requires_current_recipe_identity(self) -> None:
        source, ingredients = self._mead_source()
        juice = dict(ingredients["fermentable_additions"][0])
        juice.update(
            name="Apple juice", type="juice", amount={"value": 20, "unit": "l"}
        )
        ingredients["fermentable_additions"].append(juice)
        raw = json.dumps(source)
        first = self.catalog.import_new(raw, 0)
        second = self.catalog.import_new(raw, 0)
        first_id = first.payload["id"]
        batch = self.planning.create(
            first_id,
            _PLANNED_AT,
            mash_water_volume=0,
            sparge_water_volume=0,
            sparge_water_reserve_volume=0,
        )
        batch_id = batch.payload["id"]
        confirmed = self.planning.confirm_process(
            batch_id,
            expected_revision=batch.revision,
            expected_recipe_revision=first.revision,
            mode="mix",
            liquid_base_confirmed=True,
        )
        revised = self.catalog.reimport(
            first_id, raw, 0, expected_revision=first.revision
        )
        with self.assertRaisesRegex(ProcessSelectionError, "confirmation_required"):
            self.planning.start(
                batch_id,
                expected_revision=confirmed.revision,
                expected_recipe_revision=revised.revision,
            )
        relinked = self.planning.change_recipe(
            batch_id,
            second.payload["id"],
            expected_revision=confirmed.revision,
        )
        self.assertNotIn("process", relinked.payload["clarifications"])
        with self.assertRaisesRegex(ProcessSelectionError, "confirmation_required"):
            self.planning.start(
                batch_id,
                expected_revision=relinked.revision,
                expected_recipe_revision=second.revision,
            )

    def test_draft_freshness_is_local_to_volumes_and_shared_for_recipe_targets(
        self,
    ) -> None:
        recipe = self.catalog.import_new(self._beerjson(), 0)
        recipe_id = recipe.payload["id"]
        recipe = self.catalog.set_water_targets(
            recipe_id, {"calcium": 40}, expected_revision=recipe.revision
        )
        volumes = (18.5, 0.0, 3.0)
        calculation = InverseWaterCalculation(("calcium_chloride_dihydrate",))
        preview = self.planning.preview_draft_water_plan(
            recipe_id, volumes, calculation, expected_recipe_revision=recipe.revision
        )
        options = {
            "expected_recipe_revision": recipe.revision,
            "mineralization": WaterPlanAcceptance(calculation, preview.confirmation),
        }
        first, second, third = (
            self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES, **options)
            for _ in range(3)
        )
        changed = self.planning.update_water_volumes(
            first.payload["id"],
            expected_revision=first.revision,
            **(_VOLUMES | {"sparge_water_reserve_volume": 4}),
        )
        self.assertEqual(
            self.planning.water_plan_status(changed.payload), WaterPlanStatus.REQUIRED
        )
        self.assertEqual(
            self.planning.water_plan_status(second.payload), WaterPlanStatus.ACCEPTED
        )

        updated = self.catalog.set_water_targets(
            recipe_id, {"calcium": 50}, expected_revision=recipe.revision
        )
        self.assertEqual(
            self.planning.water_plan_status(changed.payload), WaterPlanStatus.REQUIRED
        )
        self.assertEqual(
            self.planning.water_plan_status(second.payload), WaterPlanStatus.OUTDATED
        )
        self.assertEqual(
            self.planning.water_plan_status(third.payload), WaterPlanStatus.OUTDATED
        )
        self.assertIsNone(self.planning.calculated_water_profiles(second.payload))
        self.assertEqual(self.planning.read(second.payload["id"]), second)

        with self.assertRaises(WaterPlanOutdatedError):
            self.planning.create(
                recipe_id,
                _PLANNED_AT,
                **_VOLUMES,
                expected_recipe_revision=updated.revision,
                mineralization=options["mineralization"],
            )

    def test_six_ion_acceptance_survives_catalog_upgrade_and_zero_k_changes_basis(
        self,
    ) -> None:
        recipe = self.catalog.import_new(self._beerjson(), 0)
        recipe_id = recipe.payload["id"]
        targets = {
            "calcium": 0,
            "magnesium": 0,
            "sodium": 14,
            "chloride": 0,
            "sulfate": 0,
            "bicarbonate": 37,
        }
        recipe = self.catalog.set_water_targets(
            recipe_id, targets, expected_revision=recipe.revision
        )
        calculation = InverseWaterCalculation(("sodium_bicarbonate",))
        volumes = (18.5, 0.0, 3.0)
        current_catalog = self.planning._salt_catalog
        old_catalog = {
            "salts": [
                salt
                for salt in current_catalog["salts"]
                if salt["name"] != "potassium_bicarbonate"
            ]
        }
        with patch.object(BatchPlanning, "_salt_catalog", old_catalog):
            old = BatchPlanning(self.store, self.loader).preview_draft_water_plan(
                recipe_id,
                volumes,
                calculation,
                expected_recipe_revision=recipe.revision,
            )
        planned = self.planning.create(
            recipe_id,
            _PLANNED_AT,
            **_VOLUMES,
            expected_recipe_revision=recipe.revision,
            mineralization=WaterPlanAcceptance(calculation, old.confirmation),
        )
        self.assertEqual(
            self.planning.water_plan_status(planned.payload), WaterPlanStatus.ACCEPTED
        )
        self.assertEqual(
            self.planning.calculated_water_profiles(planned.payload),
            old.water_plan["calculated_profiles_mg_l"],
        )

        updated = self.catalog.set_water_targets(
            recipe_id, targets | {"potassium": 0}, expected_revision=recipe.revision
        )
        self.assertEqual(
            self.planning.water_plan_status(planned.payload), WaterPlanStatus.OUTDATED
        )
        with self.assertRaises(WaterPlanOutdatedError):
            self.planning.create(
                recipe_id,
                _PLANNED_AT,
                **_VOLUMES,
                expected_recipe_revision=updated.revision,
                mineralization=WaterPlanAcceptance(calculation, old.confirmation),
            )
        preview = self.planning.preview_draft_water_plan(
            recipe_id, volumes, calculation, expected_recipe_revision=updated.revision
        )
        for vessel in ("mash", "sparge"):
            self.assertEqual(
                preview.water_plan["calculated_profiles_mg_l"][vessel]["potassium"], 0
            )
        self.assertEqual(self.planning.read(planned.payload["id"]), planned)

    def test_changed_available_salt_forms_invalidate_preview_and_planned_start(
        self,
    ) -> None:
        original = self.catalog.import_new(self._beerjson(), 0)
        recipe_id = original.payload["id"]
        recipe = self.catalog.set_water_targets(
            recipe_id, {"calcium": 50}, expected_revision=original.revision
        )
        salt = "calcium_chloride_dihydrate"
        calculation = InverseWaterCalculation((salt,))
        preview = self.planning.preview_draft_water_plan(
            recipe_id,
            (18.5, 0, 3),
            calculation,
            expected_recipe_revision=recipe.revision,
        )
        acceptance = WaterPlanAcceptance(calculation, preview.confirmation)
        options = {
            "expected_recipe_revision": recipe.revision,
            "mineralization": acceptance,
        }
        planned = self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES, **options)
        with patch.object(BatchPlanning, "_salt_catalog", {"salts": []}):
            planning = BatchPlanning(self.store, self.loader)
            with self.assertRaises(WaterPlanOutdatedError):
                planning.create(recipe_id, _PLANNED_AT, **_VOLUMES, **options)
            self.assertEqual(
                planning.water_plan_status(planned.payload), WaterPlanStatus.OUTDATED
            )
            with self.assertRaises(WaterPlanOutdatedError):
                planning.start(
                    planned.payload["id"],
                    expected_revision=planned.revision,
                    expected_recipe_revision=recipe.revision,
                )
            self.assertEqual(planning.read(planned.payload["id"]), planned)

    def test_water_save_rejects_a_changed_result_for_identical_inputs(self) -> None:
        original = self.catalog.import_new(self._beerjson(), 0)
        recipe_id = original.payload["id"]
        recipe = self.catalog.set_water_targets(
            recipe_id, {"calcium": 50}, expected_revision=original.revision
        )
        saved = self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)
        draft = {
            "batch_id": saved.payload["id"],
            "expected_revision": saved.revision,
            "expected_recipe_revision": recipe.revision,
        }
        salt = "calcium_chloride_dihydrate"
        calculation = InverseWaterCalculation((salt,))
        volumes = (20.0, 0.0, 3.0)
        preview = self.planning.preview_draft_water_plan(
            recipe_id, volumes, calculation, **draft
        )
        different = self.planning.preview_draft_water_plan(
            recipe_id, volumes, DirectWaterCalculation({salt: 0.01}), **draft
        )
        with (
            patch(
                "custom_components.brewery.documents.batch_planning.suggest_mineralization",
                return_value=different.mineralization,
            ),
            self.assertRaises(WaterPlanOutdatedError),
        ):
            self.planning.update_water_volumes(
                **draft,
                **(_VOLUMES | {"mash_water_volume": volumes[0]}),
                mineralization=WaterPlanAcceptance(calculation, preview.confirmation),
            )
        self.assertEqual(self.planning.read(saved.payload["id"]), saved)

    def test_proportional_water_volumes_and_recipe_from_either_anchor(self) -> None:
        recipe = self.catalog.import_new(
            self._beerjson(
                _step("infusion", {"value": 23000, "unit": "ml"}),
                _step("sparge", {"value": 15, "unit": "l"}),
            ),
            0,
        ).payload
        beerjson = recipe["beerjson"]
        size = beerjson["batch_size"]
        size["value"] = 28
        grain = beerjson["ingredients"]["fermentable_additions"][0]
        grain["amount"]["value"] = 5.3

        for scaled in (
            scale_water_volumes(recipe, "mash", 11.5),
            scale_water_volumes(recipe, "sparge", 7.5),
        ):
            self.assertEqual(scaled, (11.5, 7.5, 0.5))
            validate_scaled_water_volumes(
                recipe, scaled.scale, scaled.mash, scaled.sparge
            )
            effective = scale_recipe(recipe, scaled.scale)["beerjson"]
            self.assertEqual(effective["batch_size"]["value"], 14)
            self.assertEqual(
                effective["ingredients"]["fermentable_additions"][0]["amount"]["value"],
                2.65,
            )
            mash = effective["mash"]["mash_steps"][0]
            self.assertEqual(mash["amount"], {"value": 11500, "unit": "ml"})
            self.assertEqual(mash["step_temperature"], _TEMPERATURE)
        self.assertEqual(scale_water_volumes(recipe, "mash", 23), (23, 15, 1))
        self.assertEqual(size["value"], 28)
        self.assertEqual(grain["amount"]["value"], 5.3)
        with self.assertRaises(RecipeScalingError):
            validate_scaled_water_volumes(recipe, 0.5, 11.5, 8)

    def test_scaling_distinguishes_zero_from_unknown_original_water(self) -> None:
        mash = _step("infusion", {"value": 23, "unit": "l"})
        zero = _step("sparge", {"value": 0, "unit": "l"})
        recipe = self.catalog.import_new(self._beerjson(mash, zero), 0).payload
        self.assertEqual(scale_water_volumes(recipe, "mash", 11.5), (11.5, 0, 0.5))
        with self.assertRaisesRegex(RecipeScalingError, "zero"):
            scale_water_volumes(recipe, "sparge", 1)
        with self.assertRaisesRegex(RecipeScalingError, "positive"):
            scale_water_volumes(recipe, "mash", 0)
        recipe["beerjson"]["mash"]["mash_steps"].pop()
        with self.assertRaisesRegex(RecipeScalingError, "both"):
            scale_water_volumes(recipe, "mash", 11.5)

    def test_author_water_agents_are_reference_only_at_every_scale(self) -> None:
        source = json.loads(
            self._beerjson(
                _step("infusion", {"value": 23, "unit": "l"}),
                _step("sparge", {"value": 15, "unit": "l"}),
            )
        )
        timing = {"use": "add_to_mash", "time": {"value": 10, "unit": "min"}}
        additions = [
            {
                "name": name,
                "type": "water agent",
                "timing": timing,
                "amount": {"value": value, "unit": unit},
            }
            for name, value, unit in (
                ("calcium chloride", 4, "g"),
                ("lactic acid", 2, "ml"),
                ("Imported additive 17", 5, "mg"),
            )
        ]
        spice = {
            "name": "Coriander",
            "type": "spice",
            "timing": timing,
            "amount": {"value": 8, "unit": "g"},
        }
        source["beerjson"]["recipes"][0]["ingredients"]["miscellaneous_additions"] = [
            *additions,
            spice,
        ]
        recipe = self.catalog.import_new(json.dumps(source), 0)
        recipe_id = recipe.payload["id"]
        for enabled, mash, sparge, scale in (
            (True, 11.5, 7.5, 0.5),
            (True, 23, 15, 1),
            (False, 20, 12, 1),
        ):
            with self.subTest(enabled=enabled, scale=scale):
                preview = self.planning.preview_scaling(
                    recipe_id,
                    "mash",
                    mash,
                    enabled=enabled,
                    restore=False,
                    expected_recipe_revision=recipe.revision,
                )
                expected = [
                    *additions,
                    {**spice, "amount": {"value": 8 * scale, "unit": "g"}},
                ]
                batch = self.planning.create(
                    recipe_id,
                    _PLANNED_AT,
                    mash_water_volume=mash,
                    sparge_water_volume=sparge,
                    sparge_water_reserve_volume=2,
                    expected_recipe_revision=recipe.revision,
                    recipe_scale=scale if enabled else None,
                )
                started = self.planning.start(
                    batch.payload["id"],
                    expected_revision=batch.revision,
                    expected_recipe_revision=recipe.revision,
                )
                for effective in (
                    preview.effective,
                    self.planning.recipe(started.payload),
                ):
                    self.assertEqual(
                        effective["beerjson"]["ingredients"]["miscellaneous_additions"],
                        expected,
                    )
                brew = started.payload["brew"]
                assert "recipe" in brew
                self.assertEqual(
                    [
                        row.addition.index
                        for row in build_action_time_plan(brew)
                        if row.addition is not None
                        and row.addition.kind == "miscellaneous"
                    ],
                    [3],
                )
        self.assertEqual(self.catalog.read(recipe_id), recipe)
        self.assertEqual(
            recipe.payload["beerjson"]["ingredients"]["miscellaneous_additions"],
            [*additions, spice],
        )

    def test_unrepresentable_kettle_volume_keeps_the_saved_residue_and_finite_target(
        self,
    ):
        recipe = self.catalog.import_new(self._beerjson(), 0).payload
        batch = self.planning.create(recipe["id"], _PLANNED_AT, **_VOLUMES)
        saved = self.planning.update_water_volumes(
            batch.payload["id"],
            expected_revision=batch.revision,
            expected_kettle_residual_volume=1e308,
            **_VOLUMES,
        )
        for error in (ValueError, OverflowError):
            with (
                self.subTest(error=error),
                patch(
                    "custom_components.brewery.adapters.planning.Volume",
                    side_effect=error,
                ),
            ):
                view = {"batch": saved.payload}
                _project_kettle_volumes(view, saved.payload, recipe)
                self.assertNotIn("fermenter_target_l", view)
                self.assertNotIn("planned_kettle_post_boil_l", view)
        recipe["beerjson"]["batch_size"] = {"value": 1e308, "unit": "l"}
        view = {"batch": saved.payload}
        _project_kettle_volumes(view, saved.payload, recipe)
        self.assertEqual(view["fermenter_target_l"], 1e308)
        self.assertNotIn("planned_kettle_post_boil_l", view)
        self.assertEqual(self.planning.read(saved.payload["id"]), saved)

    def test_scaled_plan_checks_revisions_and_pins_effective_recipe(self) -> None:
        source = self._beerjson(
            _step("infusion", {"value": 23, "unit": "l"}),
            _step("sparge", {"value": 15, "unit": "l"}),
        )
        document = json.loads(source)
        document["beerjson"]["recipes"][0]["batch_size"] = {"value": 25, "unit": "l"}
        source = json.dumps(document)
        recipe = self.catalog.import_new(source, 0)
        recipe_id = recipe.payload["id"]
        batch = self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)
        batch_id = batch.payload["id"]
        preview = self.planning.preview_scaling(
            recipe_id,
            "mash",
            11.5,
            enabled=True,
            restore=False,
            expected_recipe_revision=recipe.revision,
            batch_id=batch_id,
            expected_revision=batch.revision,
        )
        self.assertEqual(preview.volumes, (11.5, 7.5))
        self.assertEqual(self.planning.read(batch_id), batch)

        accepted_quote = self.planning.preview_water_plan(
            batch_id, DirectWaterCalculation({}), expected_revision=batch.revision
        )
        accepted = self.planning.accept_water_plan(
            batch_id,
            DirectWaterCalculation({}),
            confirmation=accepted_quote.confirmation,
            expected_revision=batch.revision,
        )
        expected_residual = {
            "volume": {"value": 3, "unit": "l"},
            "temperature": {"value": 20, "unit": "C"},
        }
        original_water = accepted.payload["water_plan"]
        for invalid in (float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                self.planning.update_water_volumes(
                    batch_id,
                    expected_revision=accepted.revision,
                    expected_kettle_residual_volume=invalid,
                    **_VOLUMES,
                )
            self.assertEqual(self.planning.read(batch_id), accepted)
        accepted = self.planning.update_water_volumes(
            batch_id,
            expected_revision=accepted.revision,
            expected_kettle_residual_volume=3,
            **_VOLUMES,
        )
        self.assertEqual(accepted.payload["water_plan"], original_water)
        self.assertEqual(
            accepted.payload["clarifications"]["expected_kettle_residual_volume"],
            expected_residual,
        )
        water = {
            "mash_water_volume": 11.5,
            "sparge_water_volume": 7.5,
            "sparge_water_reserve_volume": 2,
        }
        with self.assertRaises(RevisionConflictError):
            self.planning.update_water_volumes(
                batch_id,
                expected_revision=batch.revision,
                expected_recipe_revision=recipe.revision,
                recipe_scale=preview.scale,
                **water,
            )
        with self.assertRaises(RecipeScalingError):
            self.planning.update_water_volumes(
                batch_id,
                expected_revision=accepted.revision,
                expected_recipe_revision=recipe.revision,
                recipe_scale=1,
                **water,
            )
        self.assertEqual(self.planning.read(batch_id), accepted)
        scaled = self.planning.update_water_volumes(
            batch_id,
            expected_revision=accepted.revision,
            expected_recipe_revision=recipe.revision,
            recipe_scale=preview.scale,
            **water,
        )
        self.assertEqual(scaled.payload["recipe_scale"], 0.5)
        self.assertEqual(
            scaled.payload["clarifications"]["expected_kettle_residual_volume"],
            expected_residual,
        )
        self.assertNotIn("salt_additions", scaled.payload["water_plan"])
        self.assertNotIn("calculated_profiles_mg_l", scaled.payload["water_plan"])
        effective = self.planning.recipe(scaled.payload)
        self.assertEqual(effective, preview.effective)
        self.assertEqual(
            effective["beerjson"]["batch_size"], {"value": 12.5, "unit": "l"}
        )
        self.assertEqual(
            planned_post_boil_l(
                effective["beerjson"]["batch_size"],
                scaled.payload["clarifications"]["expected_kettle_residual_volume"][
                    "volume"
                ]["value"],
            ),
            15.5,
        )
        self.assertEqual(self.catalog.read(recipe_id), recipe)
        with open_document_store(self.path) as reopened:
            self.assertEqual(
                BatchPlanning(reopened, self.loader).read(batch_id), scaled
            )

        changed = self.catalog.reimport(
            recipe_id,
            self._beerjson(
                _step("infusion", {"value": 24, "unit": "l"}),
                _step("sparge", {"value": 15, "unit": "l"}),
            ),
            0,
            expected_revision=recipe.revision,
        )
        self.assertTrue(self.planning.scaling_outdated(scaled.payload, changed.payload))
        updated_residual = self.planning.update_water_volumes(
            batch_id,
            expected_revision=scaled.revision,
            expected_recipe_revision=changed.revision,
            recipe_scale=0.5,
            expected_kettle_residual_volume=1,
            **water,
        )
        self.assertTrue(
            self.planning.scaling_outdated(updated_residual.payload, changed.payload)
        )
        self.assertEqual(
            updated_residual.payload["water_plan"], scaled.payload["water_plan"]
        )
        self.assertEqual(
            updated_residual.payload["clarifications"][
                "expected_kettle_residual_volume"
            ]["volume"]["value"],
            1,
        )
        scaled = self.planning.update_water_volumes(
            batch_id,
            expected_revision=updated_residual.revision,
            expected_recipe_revision=changed.revision,
            recipe_scale=0.5,
            expected_kettle_residual_volume=3,
            **water,
        )
        with self.assertRaises(RecipeScalingError):
            self.planning.start(
                batch_id,
                expected_revision=scaled.revision,
                expected_recipe_revision=changed.revision,
            )
        self.assertEqual(self.planning.read(batch_id), scaled)
        confirmed = self.planning.update_water_volumes(
            batch_id,
            expected_revision=scaled.revision,
            expected_recipe_revision=changed.revision,
            recipe_scale=0.5,
            **{**water, "mash_water_volume": 12},
        )
        started = self.planning.start(
            batch_id,
            expected_revision=confirmed.revision,
            expected_recipe_revision=changed.revision,
        )
        self.catalog.reimport(recipe_id, source, 0, expected_revision=changed.revision)
        self.assertEqual(
            self.planning.recipe(started.payload), scale_recipe(changed.payload, 0.5)
        )
        self.assertNotIn("hop_plan", started.payload)
        self.assertEqual(
            started.payload["clarifications"]["expected_kettle_residual_volume"],
            expected_residual,
        )
        with self.assertRaises(BatchStartedError):
            self.planning.update_water_volumes(
                batch_id,
                expected_revision=started.revision,
                clear_kettle_residual=True,
                **water,
            )

    def test_start_pins_recipe_process_and_preparation(self) -> None:
        recipe = self.catalog.import_new(self._beerjson(), 0)
        recipe_id = recipe.payload["id"]
        batch = self.planning.create(
            recipe_id,
            _PLANNED_AT,
            expected_recipe_revision=recipe.revision,
            clarifications={"milling_indices": [0]},
            **_VOLUMES,
        )
        batch_id = batch.payload["id"]
        calculation = DirectWaterCalculation({"calcium_chloride_dihydrate": 0.1})
        preview = self.planning.preview_water_plan(
            batch_id, calculation, expected_revision=batch.revision
        )
        accepted = self.planning.accept_water_plan(
            batch_id,
            calculation,
            confirmation=preview.confirmation,
            expected_revision=batch.revision,
        )

        with self.assertRaisesRegex(ValueError, "Unknown instrument"):
            self.planning.start(
                batch_id,
                expected_revision=accepted.revision,
                expected_recipe_revision=recipe.revision,
                instruments=["hydrometer_sg_20c", "nonexistent"],
            )
        self.assertEqual(self.planning.read(batch_id), accepted)
        with self.assertRaisesRegex(ValueError, "Duplicate instrument"):
            self.planning.start(
                batch_id,
                expected_revision=accepted.revision,
                expected_recipe_revision=recipe.revision,
                instruments=["hydrometer_sg_20c", "hydrometer_sg_20c"],
            )
        self.assertEqual(self.planning.read(batch_id), accepted)
        ph = {
            "name": "test_ph",
            "metric": "ph",
            "principle": "ph_meter",
            "unit": "pH",
            "reading": {"minimum": 0, "maximum": 14},
            "resolution": 0.01,
            "recommended_c": {"minimum": 10, "maximum": 30},
            "sources": ["https://example.test/fixture"],
        }
        original_catalog = SCHEMAS.parent / "data" / "instruments.json"
        catalog = self.path.with_name("instruments.json")
        data = json.loads(original_catalog.read_text(encoding="utf-8"))
        data["profiles"].append(ph)
        catalog.write_text(json.dumps(data), encoding="utf-8")
        before = datetime.now(UTC)
        with patch("custom_components.brewery.documents.instruments._CATALOG", catalog):
            started = self.planning.start(
                batch_id,
                expected_revision=accepted.revision,
                expected_recipe_revision=recipe.revision,
                instruments=[
                    "hydrometer_sg_20c",
                    "refractometer_brix_atc_32",
                    "test_ph",
                ],
            )
        brew = started.payload["brew"]
        assert "started_at" in brew
        self.assertEqual(
            [profile["name"] for profile in brew["instruments"]],
            ["hydrometer_sg_20c", "refractometer_brix_atc_32", "test_ph"],
        )
        self.assertEqual(brew["instruments"][-1], ph)
        self.assertNotIn("recipe_id", brew)
        self.assertEqual(brew["planned_at"], _PLANNED_AT)
        self.assertEqual(brew["journal"], [])
        process = self.loader.process(
            (SCHEMAS.parent / "data" / "processes" / "all_grain.json").read_text(
                encoding="utf-8"
            )
        )
        self.assertEqual(brew["process"], process)
        cooling = next(
            stage for stage in brew["process"]["stages"] if stage["name"] == "cooling"
        )
        self.assertEqual(
            cooling["default_start_temperature"], {"value": 100, "unit": "C"}
        )
        self.assertLessEqual(before, datetime.fromisoformat(brew["started_at"]))
        self.assertLessEqual(
            datetime.fromisoformat(brew["started_at"]), datetime.now(UTC)
        )
        self.assertEqual(brew["recipe"], recipe.payload)
        self.assertEqual(
            started.payload["clarifications"], accepted.payload["clarifications"]
        )
        self.assertEqual(started.payload["water_plan"], accepted.payload["water_plan"])
        self.assertEqual(self.catalog.read(recipe_id), recipe)
        with self.assertRaises(RevisionConflictError):
            self.planning.start(
                batch_id,
                expected_revision=accepted.revision,
                expected_recipe_revision=recipe.revision,
            )
        with self.assertRaises(BatchStartedError):
            self.planning.start(
                batch_id,
                expected_revision=started.revision,
                expected_recipe_revision=recipe.revision,
            )

        self.catalog.reimport(
            recipe_id,
            self._beerjson(_step("infusion", {"value": 22, "unit": "l"})),
            0,
            expected_revision=recipe.revision,
        )
        with (
            open_document_store(self.path) as reopened,
            patch.object(BatchPlanning, "_salt_catalog", {"salts": []}),
        ):
            planning = BatchPlanning(reopened, self.loader)
            reloaded = planning.read(batch_id)
            self.assertEqual(reloaded, started)
            self.assertEqual(planning.recipe(reloaded.payload), recipe.payload)
            self.assertEqual(
                planning.calculated_water_profiles(reloaded.payload),
                accepted.payload["water_plan"]["calculated_profiles_mg_l"],
            )

    def test_start_requires_all_volumes_and_current_recipe(self) -> None:
        recipe = self.catalog.import_new(self._beerjson(), 0)
        recipe_id = recipe.payload["id"]
        batch = self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)
        batch_id = batch.payload["id"]
        updated = self.catalog.reimport(
            recipe_id,
            self._beerjson(_step("infusion", {"value": 22, "unit": "l"})),
            0,
            expected_revision=recipe.revision,
        )
        with self.assertRaises(RevisionConflictError):
            self.planning.start(
                batch_id,
                expected_revision=batch.revision,
                expected_recipe_revision=recipe.revision,
            )
        self.assertEqual(self.planning.read(batch_id), batch)

        del batch.payload["water_plan"]["sparge_water_reserve_volume"]
        with self.store.transaction():
            incomplete = self.store.update(
                "batch",
                batch_id,
                batch.payload,
                summary={},
                expected_revision=batch.revision,
            )
        with self.assertRaises(WaterVolumesRequiredError):
            self.planning.start(
                batch_id,
                expected_revision=incomplete.revision,
                expected_recipe_revision=updated.revision,
            )
        self.assertEqual(self.store.read("batch", batch_id), incomplete)

    def test_start_rejects_invalid_grain_outside_milling_selection(self) -> None:
        for overrides, error in (
            (
                {"amount": {"value": -1, "unit": "kg"}},
                r"Fermentable addition #2 \(.*\): grain mass is negative",
            ),
            ({"name": ""}, "Fermentable addition #2: grain name is empty"),
        ):
            with self.subTest(overrides=overrides):
                document = json.loads(self._beerjson())
                additions = document["beerjson"]["recipes"][0]["ingredients"][
                    "fermentable_additions"
                ]
                invalid_grain = {**additions[0], **overrides}
                additions.append(invalid_grain)
                recipe = self.catalog.import_new(json.dumps(document), 0)
                recipe_id = recipe.payload["id"]
                self.assertEqual(
                    recipe.payload["beerjson"]["ingredients"]["fermentable_additions"][
                        1
                    ],
                    invalid_grain,
                )
                batch = self.planning.create(
                    recipe_id,
                    _PLANNED_AT,
                    expected_recipe_revision=recipe.revision,
                    clarifications={"milling_indices": [0]},
                    **_VOLUMES,
                )
                batch_id = batch.payload["id"]

                with self.assertRaisesRegex(ValueError, error):
                    self.planning.start(
                        batch_id,
                        expected_revision=batch.revision,
                        expected_recipe_revision=recipe.revision,
                    )

                self.assertEqual(self.planning.read(batch_id), batch)
                self.assertEqual(self.catalog.read(recipe_id), recipe)

    def test_start_write_failure_leaves_batch_planned(self) -> None:
        recipe = self.catalog.import_new(self._beerjson(), 0)
        batch = self.planning.create(recipe.payload["id"], _PLANNED_AT, **_VOLUMES)
        batch_id = batch.payload["id"]
        with closing(sqlite3.connect(self.path, autocommit=True)) as connection:
            connection.execute(
                "CREATE TRIGGER reject_update AFTER UPDATE ON documents "
                "BEGIN SELECT RAISE(FAIL, 'write failed'); END"
            )
            with self.assertRaisesRegex(sqlite3.IntegrityError, "write failed"):
                self.planning.start(
                    batch_id,
                    expected_revision=batch.revision,
                    expected_recipe_revision=recipe.revision,
                )
            self.assertEqual(self.planning.read(batch_id), batch)
            connection.execute("DROP TRIGGER reject_update")

        started = self.planning.start(
            batch_id,
            expected_revision=batch.revision,
            expected_recipe_revision=recipe.revision,
        )
        self.assertIn("started_at", started.payload["brew"])

    def test_unsupported_mash_can_be_imported_and_viewed(self) -> None:
        recipe = self.catalog.import_new(self._beerjson(_step("decoction")), 0)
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
        self.assertEqual(self.planning.defaults(recipe_id), (22, None, 2))
        moved_at = "2026-12-07T10:00:00Z"
        moved = self.planning.reschedule(batch["id"], moved_at, expected_revision=1)
        self.assertEqual(moved.payload["brew"]["planned_at"], moved_at)
        self.assertEqual(moved.payload["clarifications"], batch["clarifications"])
        self.assertEqual(
            moved.payload["water_plan"],
            {
                key: {
                    "volume": {"value": value, "unit": "l"},
                    "temperature": {"value": 20, "unit": "C"},
                }
                for key, value in _VOLUMES.items()
            },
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
            updated.payload["water_plan"]["mash_water_volume"]["volume"]["value"], 21
        )

    def test_reimport_invalidates_milling_only_when_indexed_grains_change(self) -> None:
        recipe = json.loads(self._beerjson())["beerjson"]["recipes"][0]
        grains = recipe["ingredients"]["fermentable_additions"]
        grains.append({**grains[0], "name": "Flaked oats", "grain_group": "flaked"})
        raw = json.dumps({"beerjson": {"version": 2.06, "recipes": [recipe]}})
        record = self.catalog.import_new(raw, 0)
        recipe_id = record.payload["id"]
        batch = self.planning.create(
            recipe_id,
            _PLANNED_AT,
            expected_recipe_revision=record.revision,
            clarifications={
                "milling_indices": [0],
                "chiller_type": "immersion",
                "grain_conditioning": {"unit": "%", "value": 2},
            },
            **_VOLUMES,
        )
        recipe["name"] = "Renamed"
        grains[0]["amount"] = {**grains[0]["amount"], "value": 4}
        grains[0]["color"] = {"unit": "SRM", "value": 42}
        renamed = self.catalog.reimport(
            recipe_id,
            json.dumps({"beerjson": {"version": 2.06, "recipes": [recipe]}}),
            0,
            expected_revision=record.revision,
        )
        self.assertEqual(self.planning.read(batch.payload["id"]), batch)

        grains.reverse()
        reimported = self.catalog.reimport(
            recipe_id,
            json.dumps({"beerjson": {"version": 2.06, "recipes": [recipe]}}),
            0,
            expected_revision=renamed.revision,
        )
        changed = self.planning.read(batch.payload["id"])
        assert changed is not None
        self.assertEqual(changed.revision, batch.revision + 1)
        self.assertEqual(
            changed.payload["clarifications"],
            {
                "chiller_type": "immersion",
                "milling_selection_outdated": True,
                "grain_conditioning": {"unit": "%", "value": 2},
                "mash_ph_target": {"lower": 5.2, "upper": 5.6},
            },
        )
        self.assertEqual(changed.payload["water_plan"], batch.payload["water_plan"])

        with self.assertRaises(RevisionConflictError) as conflict:
            self.planning.create(
                recipe_id,
                _PLANNED_AT,
                expected_recipe_revision=renamed.revision,
                clarifications={"milling_indices": []},
                **_VOLUMES,
            )
        self.assertEqual(conflict.exception.current, self.catalog.read(recipe_id))
        self.assertEqual(len(self.store.list_documents("batch")), 1)
        conditioned = self.planning.patch_milling(
            changed.payload["id"],
            expected_revision=changed.revision,
            expected_recipe_revision=reimported.revision,
            indices=None,
            conditioning_changed=True,
            conditioning=0,
        )
        self.assertTrue(
            conditioned.payload["clarifications"]["milling_selection_outdated"]
        )
        self.assertEqual(
            conditioned.payload["clarifications"]["grain_conditioning"]["value"], 0
        )
        started = self.planning.start(
            changed.payload["id"],
            expected_revision=conditioned.revision,
            expected_recipe_revision=reimported.revision,
        )
        self.assertNotIn("milling_indices", started.payload["clarifications"])
        fresh = self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)

        batch_id = fresh.payload["id"]
        with self.assertRaisesRegex(ValueError, "eligible grain"):
            self.planning.update_milling(
                batch_id,
                expected_revision=fresh.revision,
                expected_recipe_revision=reimported.revision,
                indices=[0],
                conditioning=2,
            )
        self.assertEqual(self.planning.read(batch_id), fresh)
        confirmed = self.planning.update_milling(
            batch_id,
            expected_revision=fresh.revision,
            expected_recipe_revision=reimported.revision,
            indices=[],
            conditioning=2,
        )
        self.assertEqual(confirmed.payload["clarifications"]["milling_indices"], [])
        self.assertNotIn(
            "milling_selection_outdated", confirmed.payload["clarifications"]
        )
        self.assertEqual(confirmed.payload["water_plan"], changed.payload["water_plan"])
        started = self.planning.start(
            batch_id,
            expected_revision=confirmed.revision,
            expected_recipe_revision=reimported.revision,
        )
        self.assertFalse(
            build_brew_context(started.payload)["grain"]["requires_milling"]
        )

        another = self.planning.create(
            recipe_id,
            _PLANNED_AT,
            expected_recipe_revision=reimported.revision,
            clarifications={"milling_indices": []},
            **_VOLUMES,
        )
        grains[1]["grain_group"] = "flaked"
        self.catalog.reimport(
            recipe_id,
            json.dumps({"beerjson": {"version": 2.06, "recipes": [recipe]}}),
            0,
            expected_revision=reimported.revision,
        )
        self.assertEqual(self.planning.read(batch_id), started)
        refreshed = self.planning.read(another.payload["id"])
        assert refreshed is not None
        self.assertEqual(
            refreshed.payload["clarifications"],
            {
                "milling_selection_outdated": True,
                "mash_ph_target": {"lower": 5.2, "upper": 5.6},
            },
        )

    def test_reimport_reuses_archive_revisions_and_rolls_back_all_batches(self) -> None:
        record = self.catalog.import_new(self._beerjson(), 0)
        recipe_id = record.payload["id"]
        other_recipe = self.catalog.import_new(self._beerjson(), 0)

        def create(recipe: str, revision: int):
            return self.planning.create(
                recipe,
                _PLANNED_AT,
                expected_recipe_revision=revision,
                clarifications={"milling_indices": [0]},
                **_VOLUMES,
            )

        first, second, already_started = (
            create(recipe_id, record.revision) for _ in range(3)
        )
        # Advance only one plan's revision before reimport.
        second = self.planning.reschedule(
            second.payload["id"],
            "2026-12-06T10:00:00+05:00",
            expected_revision=second.revision,
        )
        other = create(other_recipe.payload["id"], other_recipe.revision)
        started = self.planning.start(
            already_started.payload["id"],
            expected_revision=already_started.revision,
            expected_recipe_revision=record.revision,
        )
        source = json.loads(self._beerjson())
        recipe = source["beerjson"]["recipes"][0]
        recipe["name"] = "Reimported malt bill"
        recipe["ingredients"]["fermentable_additions"][0]["name"] = "Replacement malt"
        raw = json.dumps(source)

        with closing(sqlite3.connect(self.path, autocommit=True)) as connection:
            store = DocumentStore(connection)
            catalog = RecipeCatalog(store, self.loader)

            def snapshot():
                return {
                    document_id: (payload, summary, revision)
                    for document_id, payload, summary, revision in connection.execute(
                        "SELECT document_id, payload, summary, revision FROM documents"
                    )
                }

            before = snapshot()
            connection.execute(
                """
                CREATE TEMP TRIGGER fail_recipe_update BEFORE UPDATE ON documents
                WHEN OLD.document_type = 'recipe'
                BEGIN SELECT RAISE(ABORT, 'reimport interrupted'); END
                """
            )
            with self.assertRaisesRegex(sqlite3.IntegrityError, "reimport interrupted"):
                catalog.reimport(recipe_id, raw, 0, expected_revision=record.revision)
            self.assertEqual(snapshot(), before)

            connection.execute("DROP TRIGGER fail_recipe_update")
            statements: list[str] = []
            connection.set_trace_callback(statements.append)
            result = catalog.reimport(
                recipe_id, raw, 0, expected_revision=record.revision
            )
            connection.set_trace_callback(None)
            after = snapshot()

        batch_reads = [
            sql
            for sql in statements
            if sql.lstrip().startswith("SELECT payload")
            and "document_type = 'batch'" in sql
        ]
        [archive_read] = batch_reads
        self.assertIn("ORDER BY document_id", archive_read)

        payload, summary, revision = after[recipe_id]
        self.assertEqual(revision, before[recipe_id][2] + 1)
        self.assertEqual(result.revision, revision)
        self.assertEqual(json.loads(payload), {**record.payload, "beerjson": recipe})
        self.assertEqual(
            json.loads(summary),
            {**json.loads(before[recipe_id][1]), "name": recipe["name"]},
        )
        for original in (first, second):
            batch_id = original.payload["id"]
            payload, summary, revision = after[batch_id]
            self.assertEqual(revision, before[batch_id][2] + 1)
            self.assertEqual(summary, before[batch_id][1])
            expected = json.loads(before[batch_id][0])
            del expected["clarifications"]["milling_indices"]
            expected["clarifications"]["milling_selection_outdated"] = True
            self.assertEqual(json.loads(payload), expected)
        for untouched_id in (
            other.payload["id"],
            started.payload["id"],
            other_recipe.payload["id"],
        ):
            self.assertEqual(after[untouched_id], before[untouched_id])
        self.assertEqual(
            json.loads(after[started.payload["id"]][1])["recipe_name"],
            record.payload["beerjson"]["name"],
        )

    def test_milling_save_checks_each_revision_and_preserves_accepted_water(
        self,
    ) -> None:
        recipe = self.catalog.import_new(self._beerjson(), 0)
        recipe_id = recipe.payload["id"]
        calculation = DirectWaterCalculation({"calcium_chloride_dihydrate": 0.2})
        preview = self.planning.preview_draft_water_plan(
            recipe_id,
            (
                _VOLUMES["mash_water_volume"],
                _VOLUMES["sparge_water_volume"],
                _VOLUMES["sparge_water_reserve_volume"],
            ),
            calculation,
            expected_recipe_revision=recipe.revision,
        )
        batch = self.planning.create(
            recipe_id,
            _PLANNED_AT,
            **_VOLUMES,
            expected_recipe_revision=recipe.revision,
            mineralization=WaterPlanAcceptance(calculation, preview.confirmation),
        )
        batch_id = batch.payload["id"]
        rescheduled = self.planning.reschedule(
            batch_id, "2026-12-06T10:00:00+05:00", expected_revision=batch.revision
        )
        source = json.loads(self._beerjson())
        source["beerjson"]["recipes"][0]["name"] = "Renamed"
        current_recipe = self.catalog.reimport(
            recipe_id, json.dumps(source), 0, expected_revision=recipe.revision
        )
        self.assertEqual(
            self.planning.water_plan_status(rescheduled.payload),
            WaterPlanStatus.ACCEPTED,
        )
        change = {"indices": [0], "conditioning": 2}
        for batch_revision, recipe_revision in (
            (batch.revision, current_recipe.revision),
            (rescheduled.revision, recipe.revision),
        ):
            with self.subTest(
                batch_revision=batch_revision, recipe_revision=recipe_revision
            ):
                with self.assertRaises(RevisionConflictError):
                    self.planning.update_milling(
                        batch_id,
                        expected_revision=batch_revision,
                        expected_recipe_revision=recipe_revision,
                        **change,
                    )
                self.assertEqual(self.planning.read(batch_id), rescheduled)

        saved = self.planning.update_milling(
            batch_id,
            expected_revision=rescheduled.revision,
            expected_recipe_revision=current_recipe.revision,
            **change,
        )
        self.assertEqual(saved.revision, rescheduled.revision + 1)
        self.assertEqual(saved.payload["clarifications"]["milling_indices"], [0])
        self.assertEqual(saved.payload["water_plan"], batch.payload["water_plan"])
        water = saved.payload["water_plan"]
        self.assertGreater(
            water["salt_additions"]["calcium_chloride_dihydrate"]["mash"]["value"], 0
        )
        self.assertIn("salt_additions_basis", water)
        self.assertIn("calculated_profiles_mg_l", water)

    def test_confirms_water_plan_written_by_legacy_sqlite_writer(self) -> None:
        # Captured from the SQLite writer at 8f0c14b with fixed document IDs.
        fixture = json.loads(
            (Path(__file__).parent / "fixtures" / "legacy-water-plan.json").read_text(
                encoding="utf-8"
            )
        )
        with closing(sqlite3.connect(self.path, autocommit=True)) as connection:
            connection.executemany(
                """INSERT INTO documents
                (document_type, document_id, payload, revision, summary)
                VALUES (?, ?, ?, ?, ?)""",
                [
                    (
                        kind,
                        identifier,
                        json.dumps(payload),
                        revision,
                        json.dumps(summary),
                    )
                    for kind, identifier, payload, summary, revision in fixture["rows"]
                ],
            )
        [(_, batch_id, _, _, revision), (_, recipe_id, _, _, _)] = fixture["rows"]
        recipe = self.catalog.read(recipe_id).payload
        self.assertEqual(
            recipe["target_ions"], {"unit": "mg/l", "values": {"calcium": 50}}
        )
        self.assertIs(type(recipe["target_ions"]["values"]["calcium"]), int)

        batch = self.planning.read(batch_id)
        self.assertIs(type(batch.payload["clarifications"]["milling_indices"][0]), int)
        volume = batch.payload["water_plan"]["sparge_water_reserve_volume"]["volume"]
        self.assertEqual(volume, {"value": 3, "unit": "l"})
        self.assertIs(type(volume["value"]), int)
        self.assertEqual(
            self.planning.water_plan_status(batch.payload), WaterPlanStatus.ACCEPTED
        )

        calculation = DirectWaterCalculation({"calcium_chloride_dihydrate": 0.2})
        accepted = self.planning.accept_water_plan(
            batch_id,
            calculation,
            confirmation=fixture["confirmation"],
            expected_revision=revision,
        )
        self.assertEqual(self.planning.read(batch_id), accepted)
        self.assertEqual(accepted.revision, revision + 1)
        self.assertEqual(accepted.payload["water_plan"], batch.payload["water_plan"])

        changed = self.planning.update_water_volumes(
            batch_id,
            expected_revision=accepted.revision,
            **(_VOLUMES | {"sparge_water_reserve_volume": 4}),
        )
        with self.assertRaises(WaterPlanOutdatedError):
            self.planning.accept_water_plan(
                batch_id,
                calculation,
                confirmation=fixture["confirmation"],
                expected_revision=changed.revision,
            )
        self.assertEqual(self.planning.read(batch_id), changed)

    def test_direct_water_plan_weights_include_reserve(self) -> None:
        recipe_id = self.catalog.import_new(self._beerjson(), 0).payload["id"]
        batch = self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)
        batch_id = batch.payload["id"]
        self.assertEqual(
            self.planning.water_plan_status(batch.payload), WaterPlanStatus.MANUAL
        )

        salt = "calcium_chloride_dihydrate"
        calculation = DirectWaterCalculation({salt: 0.2})
        preview = self.planning.preview_water_plan(
            batch_id, calculation, expected_revision=1
        )
        self.assertEqual(preview.mineralization.mash.masses_g, {salt: 3.7})
        self.assertEqual(preview.mineralization.sparge.masses_g, {salt: 0.6})
        accepted = self.planning.accept_water_plan(
            batch_id,
            calculation,
            confirmation=preview.confirmation,
            expected_revision=1,
        )
        with open_document_store(self.path) as reopened:
            planning = BatchPlanning(reopened, self.loader)
            self.assertEqual(planning.read(batch_id), accepted)
            self.assertEqual(
                planning.water_plan_status(accepted.payload), WaterPlanStatus.ACCEPTED
            )
        plan = accepted.payload["water_plan"]
        self.assertEqual(
            plan["sparge_water_volume"],
            {
                "volume": {"value": 0, "unit": "l"},
                "temperature": {"value": 20, "unit": "C"},
            },
        )
        self.assertEqual(
            plan["salt_additions"],
            {
                salt: {
                    "mash": {"value": 3.7, "unit": "g"},
                    "sparge": {"value": 0.6, "unit": "g"},
                }
            },
        )

        unchanged = self.planning.update_water_volumes(
            batch_id, expected_revision=accepted.revision, **_VOLUMES
        )
        self.assertEqual(unchanged.payload["water_plan"], plan)
        changed = self.planning.update_water_volumes(
            batch_id,
            expected_revision=unchanged.revision,
            **{**_VOLUMES, "sparge_water_reserve_volume": 0},
        )
        self.assertNotIn("salt_additions", changed.payload["water_plan"])
        self.assertNotIn("salt_additions_basis", changed.payload["water_plan"])
        self.assertNotIn("calculated_profiles_mg_l", changed.payload["water_plan"])
        self.assertIsNone(self.planning.calculated_water_profiles(changed.payload))
        with self.assertRaises(WaterPlanOutdatedError):
            self.planning.accept_water_plan(
                batch_id,
                calculation,
                confirmation=preview.confirmation,
                expected_revision=changed.revision,
            )
        self.assertEqual(self.planning.read(batch_id), changed)
        zero_sparge = self.planning.preview_water_plan(
            batch_id, calculation, expected_revision=changed.revision
        )
        self.assertIsNone(zero_sparge.mineralization.sparge)
        prepared = self.planning.accept_water_plan(
            batch_id,
            calculation,
            confirmation=zero_sparge.confirmation,
            expected_revision=changed.revision,
        )
        self.assertEqual(
            self.planning.calculated_water_profiles(prepared.payload),
            {"mash": zero_sparge.mineralization.mash.concentrations_mg_l},
        )

    def test_sparge_reserve_preserves_decimal_mass_tie(self) -> None:
        recipe_id = self.catalog.import_new(self._beerjson(), 0).payload["id"]
        batch = self.planning.create(
            recipe_id,
            _PLANNED_AT,
            mash_water_volume=18.5,
            sparge_water_volume=8.2,
            sparge_water_reserve_volume=2.1,
        )
        batch_id = batch.payload["id"]
        salt = "calcium_chloride_dihydrate"
        calculation = DirectWaterCalculation({salt: 0.05})
        preview = self.planning.preview_water_plan(
            batch_id, calculation, expected_revision=batch.revision
        )
        accepted = self.planning.accept_water_plan(
            batch_id,
            calculation,
            confirmation=preview.confirmation,
            expected_revision=batch.revision,
        )
        plan = accepted.payload["water_plan"]
        self.assertEqual(
            plan["salt_additions"][salt]["sparge"], {"value": 0.52, "unit": "g"}
        )
        self.assertEqual(
            plan["calculated_profiles_mg_l"],
            {
                "mash": preview.mineralization.mash.concentrations_mg_l,
                "sparge": preview.mineralization.sparge.concentrations_mg_l,
            },
        )
        concentrations = plan["calculated_profiles_mg_l"]
        self.assertNotEqual(concentrations["mash"], concentrations["sparge"])
        self.assertEqual(len(concentrations["sparge"]), 6)
        self.assertEqual(
            plan["sparge_water_volume"],
            {
                "volume": {"value": 8.2, "unit": "l"},
                "temperature": {"value": 20, "unit": "C"},
            },
        )

    def test_inverse_plan_accepts_deviations_and_tracks_live_targets(self) -> None:
        imported = self.catalog.import_new(self._beerjson(), 0)
        recipe = imported.payload
        recipe_id = recipe["id"]
        recipe["target_ions"] = {
            "unit": "ppb",
            "values": {"sulfate": 50000, "chloride": 50000},
        }
        with self.store.transaction():
            stored = self.store.update(
                "recipe", recipe_id, recipe, summary={}, expected_revision=1
            )
        batch = self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)
        batch_id = batch.payload["id"]
        self.assertEqual(
            self.planning.water_plan_status(batch.payload), WaterPlanStatus.REQUIRED
        )

        with self.assertRaises(WaterPlanRequiredError):
            self.planning.start(
                batch_id, expected_revision=1, expected_recipe_revision=stored.revision
            )

        salt = "calcium_chloride_dihydrate"
        calculation = InverseWaterCalculation((salt, "calcium_chloride_anhydrous"))
        preview = self.planning.preview_water_plan(
            batch_id, calculation, expected_revision=1
        )
        self.assertEqual(set(preview.mineralization.doses_g_l), {salt})
        self.assertEqual(preview.mineralization.mash.deviations_mg_l["sulfate"], -50)
        self.assertAlmostEqual(
            preview.mineralization.mash.deviations_mg_l["chloride"], 0, delta=0.15
        )
        accepted = self.planning.accept_water_plan(
            batch_id,
            calculation,
            confirmation=preview.confirmation,
            expected_revision=1,
        )
        moved = self.planning.reschedule(
            batch_id, "2026-12-07T10:00:00Z", expected_revision=accepted.revision
        )
        recipe["target_ions"] = {
            "unit": "mg/l",
            "values": {"chloride": 50, "sulfate": 50},
        }
        with self.store.transaction():
            equivalent = self.store.update(
                "recipe",
                recipe_id,
                recipe,
                summary={},
                expected_revision=stored.revision,
            )
        self.assertEqual(
            self.planning.water_plan_status(moved.payload), WaterPlanStatus.ACCEPTED
        )

        recipe["target_ions"]["values"]["sulfate"] = 0
        with self.store.transaction():
            changed = self.store.update(
                "recipe",
                recipe_id,
                recipe,
                summary={},
                expected_revision=equivalent.revision,
            )
        self.assertEqual(
            self.planning.water_plan_status(moved.payload), WaterPlanStatus.OUTDATED
        )
        self.assertIsNone(self.planning.calculated_water_profiles(moved.payload))
        with self.assertRaises(WaterPlanOutdatedError):
            self.planning.start(
                batch_id,
                expected_revision=moved.revision,
                expected_recipe_revision=changed.revision,
            )
        with self.assertRaises(WaterPlanOutdatedError):
            self.planning.accept_water_plan(
                batch_id,
                calculation,
                confirmation=preview.confirmation,
                expected_revision=moved.revision,
            )
        self.assertEqual(self.planning.read(batch_id), moved)

        empty = DirectWaterCalculation({})
        empty_preview = self.planning.preview_water_plan(
            batch_id, empty, expected_revision=moved.revision
        )
        accepted_empty = self.planning.accept_water_plan(
            batch_id,
            empty,
            confirmation=empty_preview.confirmation,
            expected_revision=moved.revision,
        )
        self.assertEqual(accepted_empty.payload["water_plan"]["salt_additions"], {})
        self.assertEqual(
            self.planning.calculated_water_profiles(accepted_empty.payload),
            {
                vessel: dict.fromkeys(
                    (
                        "calcium",
                        "magnesium",
                        "sodium",
                        "chloride",
                        "sulfate",
                        "bicarbonate",
                    ),
                    0.0,
                )
                for vessel in ("mash", "sparge")
            },
        )
        self.assertEqual(
            self.planning.water_plan_status(accepted_empty.payload),
            WaterPlanStatus.ACCEPTED,
        )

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
        batch = self.planning.create(
            first,
            _PLANNED_AT,
            expected_recipe_revision=1,
            clarifications={"milling_indices": [0], "chiller_type": "immersion"},
            **_VOLUMES,
        ).payload
        batch_id = batch["id"]
        batch["water_plan"]["salt_additions"] = {}
        batch["water_plan"]["calculated_profiles_mg_l"] = None
        with self.store.transaction():
            prepared = self.store.update(
                "batch", batch_id, batch, summary={}, expected_revision=1
            )
        with self.assertRaises(RecipeInUseError):
            self.catalog.delete(first, expected_revision=1)
        relinked = self.planning.change_recipe(
            batch_id, second, expected_revision=prepared.revision
        )
        self.assertEqual(
            relinked.payload["clarifications"],
            {
                "chiller_type": "immersion",
                "milling_selection_outdated": True,
                "mash_ph_target": {"lower": 5.2, "upper": 5.6},
            },
        )
        self.assertEqual(
            relinked.payload["water_plan"],
            {
                key: {
                    "volume": {"value": value, "unit": "l"},
                    "temperature": {"value": 20, "unit": "C"},
                }
                for key, value in _VOLUMES.items()
            },
        )
        self.catalog.delete(first, expected_revision=1)
        with self.assertRaises(RecipeInUseError):
            self.catalog.delete(second, expected_revision=1)
        self.planning.delete(batch_id, expected_revision=relinked.revision)
        self.catalog.delete(second, expected_revision=1)
        self.assertEqual(self.catalog.list(), [])

    def test_create_rejects_process_confirmation_even_with_recipe_cas(self) -> None:
        source = json.loads(self._beerjson())
        beer = source["beerjson"]["recipes"][0]
        beer["type"] = "extract"
        beer.pop("boil", None)
        without_boil = self.catalog.import_new(json.dumps(source), 0)
        beer["boil"] = {"name": "Boil", "boil_time": {"unit": "min", "value": 15}}
        with_boil = self.catalog.import_new(json.dumps(source), 0)

        for recipe, cas in (
            (without_boil, {}),
            (without_boil, {"expected_recipe_revision": without_boil.revision}),
            (with_boil, {"expected_recipe_revision": with_boil.revision}),
        ):
            recipe_id = recipe.payload["id"]
            with (
                self.subTest(recipe_id=recipe_id, cas=cas),
                self.assertRaisesRegex(
                    ProcessSelectionError, "Confirm the process after creating"
                ),
            ):
                self.planning.create(
                    recipe_id,
                    _PLANNED_AT,
                    **_VOLUMES,
                    **cas,
                    clarifications={
                        "process": {
                            "recipe_id": recipe_id,
                            "recipe_revision": recipe.revision,
                            "mode": "mix",
                        }
                    },
                )
        self.assertEqual(self.planning.list(), [])
        batch = self.planning.create(
            without_boil.payload["id"], _PLANNED_AT, **_VOLUMES
        )
        self.assertNotIn("process", batch.payload["clarifications"])

    def test_process_selection_accepts_explicit_heat_and_boil_parameters(self) -> None:
        source = json.loads(self._beerjson())
        beer = source["beerjson"]["recipes"][0]
        beer["type"] = "extract"
        beer.pop("boil", None)
        recipe = self.catalog.import_new(json.dumps(source), 0)
        for mode, duration, temperature, status in (
            ("heat", 30, 65, "unavailable"),
            ("boil", 30, None, "unavailable"),
            ("other", 30, None, "incompatible_mode"),
            ("boil", 0, None, "parameters_required"),
            ("heat", -1, 65, "parameters_required"),
            ("heat", 30, "65", "parameters_required"),
            ("heat", 30, True, "parameters_required"),
            ("heat", 30, float("inf"), "parameters_required"),
            ("heat", 30, float("nan"), "parameters_required"),
        ):
            with self.subTest(mode=mode, duration=duration, temperature=temperature):
                clarification = {
                    "recipe_id": recipe.payload["id"],
                    "recipe_revision": recipe.revision,
                    "mode": mode,
                    "duration_seconds": duration,
                    "temperature_c": temperature,
                }
                selected = select_process(
                    self.loader, recipe.payload, recipe.revision, clarification
                )
                expected = {"status": status}
                if mode != "other":
                    expected["mode"] = mode
                self.assertEqual(selected.selection, expected)
                self.assertIsNone(selected.process)

        beer["type"] = "partial mash"
        unsupported = self.catalog.import_new(json.dumps(source), 0)
        self.assertEqual(
            select_process(
                self.loader, unsupported.payload, unsupported.revision
            ).selection,
            {"status": "unsupported_type"},
        )

    def test_process_confirmation_checks_both_revisions_and_reimport(self) -> None:
        source = json.loads(self._beerjson())
        beer = source["beerjson"]["recipes"][0]
        beer["type"] = "extract"
        beer.pop("boil", None)
        recipe = self.catalog.import_new(json.dumps(source), 0)
        recipe_id = recipe.payload["id"]
        batch = self.planning.create(recipe_id, _PLANNED_AT, **_VOLUMES)
        batch_id = batch.payload["id"]

        def confirm(batch_revision, recipe_revision, **selection):
            return self.planning.confirm_process(
                batch_id,
                expected_revision=batch_revision,
                expected_recipe_revision=recipe_revision,
                **selection,
            )

        with self.assertRaisesRegex(ProcessSelectionError, "parameters_required"):
            confirm(batch.revision, recipe.revision, mode="heat", duration_seconds=30)
        with self.assertRaisesRegex(ProcessSelectionError, "parameters_required"):
            confirm(batch.revision, recipe.revision, mode="boil")
        with self.assertRaisesRegex(ProcessSelectionError, "incompatible_mode"):
            confirm(batch.revision, recipe.revision, mode="all_grain")
        self.assertEqual(self.planning.read(batch_id), batch)

        accepted = confirm(batch.revision, recipe.revision, mode="mix")
        clarification = accepted.payload["clarifications"]["process"]
        self.assertEqual(clarification["recipe_revision"], recipe.revision)
        self.assertEqual(
            select_process(
                self.loader, recipe.payload, recipe.revision, clarification
            ).selection,
            {"status": "unavailable", "mode": "mix"},
        )
        with self.assertRaisesRegex(ProcessSelectionError, "unavailable"):
            self.planning.start(
                batch_id,
                expected_revision=accepted.revision,
                expected_recipe_revision=recipe.revision,
            )
        with self.assertRaises(RevisionConflictError):
            confirm(batch.revision, recipe.revision, mode="mix")
        revised = self.catalog.reimport(
            recipe_id, json.dumps(source), 0, expected_revision=recipe.revision
        )
        with self.assertRaises(RevisionConflictError):
            confirm(accepted.revision, recipe.revision, mode="mix")
        with self.assertRaisesRegex(ProcessSelectionError, "confirmation_required"):
            self.planning.start(
                batch_id,
                expected_revision=accepted.revision,
                expected_recipe_revision=revised.revision,
            )
        self.assertEqual(self.planning.read(batch_id), accepted)
        confirmed_again = confirm(accepted.revision, revised.revision, mode="mix")
        self.assertEqual(
            confirmed_again.payload["clarifications"]["process"]["recipe_revision"],
            revised.revision,
        )

        alternate = {
            "initial_stage": "preparation",
            "stages": [
                {
                    "name": "preparation",
                    "commands": [{"name": "finish_test", "to": "completed"}],
                },
                {"name": "completed"},
            ],
        }
        path = self.path.with_name("test-process.json")
        path.write_text(json.dumps(alternate), encoding="utf-8")
        calculation = DirectWaterCalculation({"calcium_chloride_dihydrate": 0.1})
        draft = self.planning.preview_water_plan(
            batch_id, calculation, expected_revision=confirmed_again.revision
        )
        reviewed = self.planning.accept_water_plan(
            batch_id,
            calculation,
            confirmation=draft.confirmation,
            expected_revision=confirmed_again.revision,
        )
        with (
            patch.dict(
                "custom_components.brewery.documents.process_registry._CONFIGURATIONS",
                {"mix": path},
            ),
            patch(
                "custom_components.brewery.documents.process_registry._START_ENABLED",
                frozenset({"all_grain", "mix"}),
            ),
        ):
            preview = select_process(
                self.loader,
                revised.payload,
                revised.revision,
                reviewed.payload["clarifications"]["process"],
            )
            started = self.planning.start(
                batch_id,
                expected_revision=reviewed.revision,
                expected_recipe_revision=revised.revision,
            )
        self.assertEqual(preview.selection, {"status": "ready", "mode": "mix"})
        self.assertEqual(started.payload["brew"]["process"], preview.process)
        self.assertEqual(started.payload["brew"]["process"], alternate)
        with open_document_store(self.path) as reopened:
            self.assertEqual(
                BrewJournal(reopened, self.loader, {}).read(batch_id), started
            )

    def test_mead_with_author_boil_rejects_heat_and_mix(self) -> None:
        source = json.loads(self._beerjson())
        beer = source["beerjson"]["recipes"][0]
        beer["type"] = "mead"
        beer["boil"] = {"name": "Boil", "boil_time": {"unit": "min", "value": 15}}
        recipe = self.catalog.import_new(json.dumps(source), 0)
        batch = self.planning.create(recipe.payload["id"], _PLANNED_AT, **_VOLUMES)
        self.assertEqual(
            select_process(self.loader, recipe.payload, recipe.revision).selection,
            {"status": "unavailable", "mode": "boil"},
        )
        for mode, parameters in (
            ("mix", {}),
            ("heat", {"duration_seconds": 180, "temperature_c": 70}),
        ):
            with (
                self.subTest(mode=mode),
                self.assertRaisesRegex(ProcessSelectionError, "recipe_conflict"),
            ):
                self.planning.confirm_process(
                    batch.payload["id"],
                    expected_revision=batch.revision,
                    expected_recipe_revision=recipe.revision,
                    mode=mode,
                    **parameters,
                )

    def test_restart_executes_each_pinned_graph_including_legacy_extract(self) -> None:
        example = json.loads((SCHEMAS / "brew.json").read_text())["examples"][-1]
        example["recipe"]["beerjson"]["type"] = "extract"
        alternative = {
            "initial_stage": "preparation",
            "stages": [
                {
                    "name": "preparation",
                    "commands": [{"name": "finish_test", "to": "completed"}],
                },
                {"name": "completed"},
            ],
        }
        for batch_id, snapshot in (
            ("completed", example),
            (
                "legacy",
                {
                    **example,
                    "journal": [],
                    "process": self.loader.process(
                        (
                            SCHEMAS.parent / "data" / "processes" / "all_grain.json"
                        ).read_text(encoding="utf-8")
                    ),
                },
            ),
            ("alternate", {**example, "journal": [], "process": alternative}),
            (
                "invalid",
                {
                    **example,
                    "journal": [],
                    "process": {**alternative, "initial_stage": "absent"},
                },
            ),
        ):
            batch = self.loader.batch_payload({"id": batch_id, "brew": snapshot})
            self.store.insert("batch", batch_id, batch, summary={})

        with open_document_store(self.path) as reopened:
            journal = BrewJournal(reopened, self.loader, {})
            self.assertEqual(journal.read("completed").payload["brew"], example)
            self.assertEqual(
                [
                    command.name
                    for command in journal.inspect_commands("alternate").payload
                ],
                ["finish_test"],
            )
            self.assertNotIn(
                "finish_test",
                {
                    command.name
                    for command in journal.inspect_commands("legacy").payload
                },
            )
            with self.assertRaisesRegex(InvalidProcess, "Unknown initial stage"):
                journal.inspect_commands("invalid")

    def test_completed_batch_keeps_snapshot_and_rejects_planning_changes(self) -> None:
        recipe = self.catalog.import_new(self._beerjson(), 0).payload
        brew = json.loads((SCHEMAS / "brew.json").read_text())["examples"][-1]
        brew["recipe"] = recipe
        batch = self.loader.batch_payload({"id": "started", "brew": brew})
        self.store.insert("batch", batch["id"], batch, summary={})
        before = self.planning.read(batch["id"])

        self.catalog.delete(recipe["id"], expected_revision=1)
        self.assertEqual(self.planning.recipe(batch), recipe)
        with self.assertRaises(BatchStartedError):
            self.planning.update_water_volumes(
                batch["id"], expected_revision=1, **_VOLUMES
            )
        with self.assertRaises(BatchStartedError):
            self.planning.reschedule(batch["id"], _PLANNED_AT, expected_revision=1)
        self.assertEqual(self.planning.read(batch["id"]), before)
        self.planning.delete(batch["id"], expected_revision=1)
        self.assertIsNone(self.planning.read(batch["id"]))

    def _beerjson(self, *steps: dict[str, object]) -> str:
        recipe = {key: value for key, value in self.recipe.items() if key != "mash"}
        if steps:
            recipe["mash"] = {
                "name": "Mash",
                "grain_temperature": _TEMPERATURE,
                "mash_steps": steps,
            }
        return json.dumps({"beerjson": {"version": 2.06, "recipes": [recipe]}})


class WaterVolumeDefaultsTest(unittest.TestCase):
    def test_suggestions_distinguish_zero_missing_and_mixed_units(self) -> None:
        example = json.loads((SCHEMAS / "recipe.json").read_text())["examples"][0]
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
                beerjson = dict(example["beerjson"])
                beerjson.pop("mash", None)
                if steps:
                    beerjson["mash"] = {"mash_steps": steps}
                recipe = {**example, "beerjson": beerjson}
                self.assertEqual(water_volume_defaults(recipe), expected)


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
