"""Acceptance tests for pure BeerJSON enrichment and reimport."""

import json
from copy import deepcopy
from datetime import timedelta
from unittest import TestCase

from brew_fixtures import (
    BREW_START as _START,
)
from brew_fixtures import (
    completed_brew_batch as _batch,
)
from brew_fixtures import (
    completed_brew_with_mash_water_on_heating as _batch_with_mash_water_on_heating,
)
from brew_fixtures import (
    journal_entry as _entry,
)
from brew_fixtures import (
    quantity as _quantity,
)
from brew_fixtures import (
    tempered_volume_at as _volume,
)
from schema_support import stock_example

from custom_components.brewery.documents.beerjson_export import (
    RecipeExport,
    export_batch,
    export_recipe,
)
from custom_components.brewery.documents.beerjson_import import import_recipe
from custom_components.brewery.documents.recipe_water import water_addition_mg_l
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.recipe_scaling import scale_recipe
from custom_components.brewery.domain.efsm.addition_timing import build_action_time_plan
from custom_components.brewery.serialization.strict_json import dumps
from scripts.catalog_validation.schemas import DATA

_OBSERVED = _START + timedelta(hours=5)


def _water_agent(name: str, amount: float, unit: str) -> dict:
    return {"name": name, "type": "water agent", "amount": _quantity(amount, unit)}


def _step(kind: str, volume: float) -> dict:
    return {
        "name": kind,
        "type": kind,
        "amount": _quantity(volume, "l"),
        "step_temperature": _quantity(66, "C"),
        "step_time": _quantity(30, "min"),
    }


def _planned() -> dict:
    return {
        "id": "export_batch",
        "brew": {
            "recipe_id": "cascade_smash",
            "planned_at": _START.isoformat(),
            "journal": [],
        },
        "water_plan": {
            "mash_water_volume": _volume(20, 66),
            "sparge_water_volume": _volume(10, 78),
            "sparge_water_reserve_volume": _volume(3, 20),
            "calculated_profiles_mg_l": None,
            "salt_additions_basis": "a" * 64,
            "salt_additions": {
                "calcium_sulfate_dihydrate": {"mash": _quantity(3, "g")}
            },
        },
    }


class BeerJsonExportTest(TestCase):
    def setUp(self) -> None:
        self.loader = DocumentLoader()

    def _batch_recipe(self, raw: dict, **profiles: dict) -> RecipeExport:
        return export_batch(
            self.loader.batch_payload(raw),
            self.loader.recipe_payload(stock_example("recipe.json")),
            profiles=profiles or None,
            observed_at=_OBSERVED,
            loader=self.loader,
        )

    def test_planned_export_uses_effective_recipe_and_resolves_each_vessel(
        self,
    ) -> None:
        raw = stock_example("recipe.json")
        raw["target_ions"]["values"] = {"calcium": 80, "sulfate": 100, "bicarbonate": 0}
        recipe = raw["beerjson"]
        recipe["notes"] = "Original note."
        recipe["mash"] = {
            "name": "Mash",
            "grain_temperature": _quantity(20, "C"),
            "mash_steps": [
                _step("infusion", 16),
                _step("infusion", 16),
                _step("sparge", 16),
            ],
        }
        recipe["ingredients"]["miscellaneous_additions"] = [
            _water_agent("Gypsum", 3, "g"),
            _water_agent("Calcium sulfate dihydrate (gypsum)", 3, "g"),
            _water_agent("Сульфат кальция, двуводный (гипс)", 3, "g"),
            _water_agent("Citric acid", 500, "mg"),
            _water_agent("Other water agent with gypsum in its name", 1, "g"),
        ]
        source = self.loader.recipe_payload(raw)
        effective = scale_recipe(source, 0.5)
        batch = self.loader.batch_payload(_planned() | {"recipe_scale": 0.5})
        before = deepcopy((batch, effective))
        mash = {
            "calcium": 79.8,
            "sulfate": 88,
            "bicarbonate": 0.2,
            "magnesium": 5,
            "chloride": 30,
            "sodium": 20,
        }
        sparge = mash | {"calcium": 84.00001, "sulfate": 95, "bicarbonate": 1}
        kwargs = {
            "profiles": {"mash": mash, "sparge": sparge},
            "observed_at": _OBSERVED,
            "loader": self.loader,
        }
        result = export_batch(batch, effective, **kwargs)
        [output] = result.document["beerjson"]["recipes"]
        self.assertFalse(result.completed_brew)
        self.assertEqual((batch, effective), before)
        self.assertEqual(result, export_batch(batch, effective, **kwargs))
        self.assertEqual(
            import_recipe(dumps(result.document), 0, loader=self.loader), output
        )
        self.assertEqual(
            output["ingredients"]["fermentable_additions"][0]["amount"]["value"], 2.25
        )
        mash_water, sparge_water = output["ingredients"]["water_additions"]
        self.assertAlmostEqual(mash_water["amount"]["value"], 20)
        self.assertAlmostEqual(sparge_water["amount"]["value"], 10)
        self.assertEqual(
            [
                mash_water[ion]["value"]
                for ion in ("calcium", "sulfate", "bicarbonate", "magnesium")
            ],
            [80, 88, 0, 5],
        )
        self.assertEqual(
            [
                sparge_water[ion]["value"]
                for ion in ("calcium", "sulfate", "bicarbonate")
            ],
            [84.00001, 100, 0],
        )
        self.assertEqual(result.target_ions, source["target_ions"])
        self.assertEqual(
            output["mash"]["mash_steps"][:2],
            effective["beerjson"]["mash"]["mash_steps"][:2],
        )
        self.assertAlmostEqual(output["mash"]["mash_steps"][2]["amount"]["value"], 10)
        self.assertEqual(
            [item["name"] for item in output["ingredients"]["miscellaneous_additions"]],
            ["Citric acid", "Other water agent with gypsum in its name"],
        )
        self.assertTrue(output["notes"].startswith("Original note.\n\nHA Brewery"))
        self.assertIn("Original mash salt dose", output["notes"])
        self.assertIn("different profiles", output["notes"])

    def test_incomplete_targets_keep_imported_water_without_an_accepted_profile(
        self,
    ) -> None:
        raw = stock_example("recipe.json")
        raw["beerjson"]["ingredients"]["water_additions"] = [
            {
                "name": "Original",
                **{
                    ion: _quantity(1, "ppm")
                    for ion in (
                        "calcium",
                        "sodium",
                        "chloride",
                        "magnesium",
                        "sulfate",
                        "bicarbonate",
                    )
                },
            }
        ]
        source = self.loader.recipe_payload(raw)
        planned = export_batch(
            self.loader.batch_payload(_planned()),
            source,
            profiles=None,
            observed_at=_OBSERVED,
            loader=self.loader,
        )
        for result in (export_recipe(source, loader=self.loader), planned):
            [output] = result.document["beerjson"]["recipes"]
            self.assertEqual(
                output["ingredients"]["water_additions"],
                raw["beerjson"]["ingredients"]["water_additions"],
            )
            self.assertEqual(result.target_ions, source["target_ions"])
            self.assertIn("sulfate 120", output["notes"])
            self.assertNotIn("Original mash salt dose", output["notes"])

    def test_completed_mash_water_export_preserves_source(self) -> None:
        for amount, temperature, expected in (
            (None, 20, 40),
            (39, 20, 39),
            (39, 65, 39),
            (0, 20, 0),
            (39, 20, 17),
        ):
            with self.subTest(
                amount=amount, temperature=temperature, expected=expected
            ):
                batch = _batch_with_mash_water_on_heating()
                brew = batch["brew"]
                brew["recipe"]["beerjson"]["mash"] = {
                    "name": "Single infusion",
                    "grain_temperature": _quantity(20, "C"),
                    "mash_steps": [_step("infusion", 17)],
                }
                journal = brew["journal"]
                if amount is None:
                    journal.pop(1)
                else:
                    journal[1]["value"] = _volume(amount, temperature)
                if expected == 17:
                    journal.insert(
                        2,
                        {
                            **journal[1],
                            "id": "unusable_latest_reading",
                            "value": {
                                "volume": _quantity(1e308, "gal"),
                                "temperature": _quantity(20, "C"),
                            },
                        },
                    )
                loader = DocumentLoader()
                result = export_batch(
                    loader.batch_payload(batch),
                    None,
                    profiles=None,
                    observed_at=_OBSERVED,
                    loader=loader,
                )
                [recipe] = result.document["beerjson"]["recipes"]
                [step] = recipe["mash"]["mash_steps"]
                self.assertAlmostEqual(step["amount"]["value"], expected)
                self.assertEqual(step["amount"]["unit"], "l")
                notes = recipe["notes"]
                if expected == 17:
                    self.assertIn(
                        "Recorded mash water volume unavailable at 20 °C", notes
                    )
                    self.assertNotIn("Mash water at 20 °C:", notes)
                else:
                    source = "plan" if amount is None else "recorded"
                    self.assertIn(
                        f"Mash water at 20 °C: {expected:g} L ({source}).", notes
                    )

    def test_completed_uses_pinned_recipe_and_actual_report_before_packaging(
        self,
    ) -> None:
        raw = _batch()
        raw["recipe_scale"] = 0.5
        raw["brew"]["recipe"]["beerjson"]["ingredients"]["fermentable_additions"][0][
            "amount"
        ]["value"] = 4.5
        raw["brew"]["recipe"]["beerjson"]["batch_size"]["value"] = 28
        raw["brew"]["recipe"]["beerjson"]["boil"]["boil_time"]["value"] = 90
        raw["brew"]["recipe"]["beerjson"]["boil"]["boil_steps"] = [
            {"name": "Boil"},
            {"name": "Cooling", "chilling_type": "inline"},
        ]
        raw["brew"]["recipe"]["beerjson"]["mash"] = {
            "name": "Mash",
            "grain_temperature": _quantity(20, "C"),
            "mash_steps": [_step("infusion", 16), _step("sparge", 10)],
        }
        raw["clarifications"]["chiller_type"] = "immersion"
        result = self._batch_recipe(raw)
        [output] = result.document["beerjson"]["recipes"]
        self.assertTrue(result.completed_brew)
        self.assertAlmostEqual(output["batch_size"]["value"], 20)
        self.assertEqual(
            output["ingredients"]["fermentable_additions"][0]["amount"]["value"], 4.5
        )
        self.assertAlmostEqual(output["original_gravity"]["value"], 1.05)
        self.assertAlmostEqual(output["efficiency"]["mash"]["value"], 86.54, delta=0.01)
        self.assertAlmostEqual(
            output["efficiency"]["brewhouse"]["value"], 72.13, delta=0.01
        )
        self.assertEqual(output["boil"]["boil_time"], _quantity(3600, "sec"))
        self.assertAlmostEqual(output["boil"]["pre_boil_size"]["value"], 25)
        self.assertAlmostEqual(
            output["boil"]["boil_steps"][0]["start_gravity"]["value"], 1.048
        )
        self.assertEqual(output["boil"]["boil_steps"][1]["chilling_type"], "batch")
        self.assertAlmostEqual(output["mash"]["mash_steps"][0]["amount"]["value"], 21)
        self.assertAlmostEqual(output["mash"]["mash_steps"][1]["amount"]["value"], 8)
        self.assertIn("Transfer residual: 0 L", output["notes"])
        self.assertIn(
            "Boil top-up water with unknown mineral composition: 2 L", output["notes"]
        )

    def test_export_distinguishes_before_heating_and_legacy_boil_start(self) -> None:
        for before_heating in (False, True):
            with self.subTest(before_heating=before_heating):
                raw = _batch()
                brew = raw["brew"]
                plan_gravity = _quantity(1.040, "sg")
                brew["recipe"]["beerjson"]["boil"]["boil_steps"] = [
                    {"name": "Boil", "start_gravity": plan_gravity}
                ]
                stages = {stage["name"]: stage for stage in brew["process"]["stages"]}
                stage_name, minute = "boil", 73
                if before_heating:
                    stage_name, minute = "lautering", 69
                    for action in stages["boil"]["commands"][:]:
                        if action.get("parameters", {}).get("checkpoint") == "start":
                            stages["boil"]["commands"].remove(action)
                            stages[stage_name]["commands"].append(action)
                    for entry in brew["journal"]:
                        if (
                            entry["stage"] == "boil"
                            and entry.get("checkpoint") == "start"
                        ):
                            entry.update(
                                stage=stage_name,
                                occurred_at=_entry(minute, stage_name, "note")[
                                    "occurred_at"
                                ],
                            )

                [output] = self._batch_recipe(raw).document["beerjson"]["recipes"]
                self.assertEqual(output["boil"]["pre_boil_size"]["unit"], "l")
                self.assertAlmostEqual(output["boil"]["pre_boil_size"]["value"], 25)
                [step] = output["boil"]["boil_steps"]
                if before_heating:
                    self.assertIn(
                        "Pre-boil volume before heating: 25 L", output["notes"]
                    )
                    self.assertIn(
                        "Recorded pre-boil gravity before heating: 1.048 SG",
                        output["notes"],
                    )
                    self.assertEqual(step["start_gravity"], plan_gravity)
                else:
                    self.assertIn("Boil start volume: 25 L", output["notes"])
                    self.assertEqual(step["start_gravity"], _quantity(1.048, "sg"))

                # The final attempt is after the first density and in the same interval.
                journal = brew["journal"]
                index = max(
                    index
                    for index, entry in enumerate(journal)
                    if entry["stage"] == stage_name
                    and entry.get("checkpoint") == "start"
                )
                density = next(
                    entry
                    for entry in journal
                    if entry["stage"] == stage_name
                    and entry.get("checkpoint") == "start"
                    and entry.get("metric") == "density"
                )
                journal.insert(
                    index + 1,
                    {
                        **density,
                        "id": "invalid_start",
                        "occurred_at": journal[index]["occurred_at"],
                        "temperature": _quantity(21, "C"),
                    },
                )
                [output] = self._batch_recipe(raw).document["beerjson"]["recipes"]
                self.assertEqual(output["boil"]["pre_boil_size"]["unit"], "l")
                self.assertAlmostEqual(output["boil"]["pre_boil_size"]["value"], 25)
                self.assertEqual(
                    output["boil"]["boil_steps"][0]["start_gravity"], plan_gravity
                )
                self.assertIn(
                    "retained from the recipe without a comparable measurement",
                    output["notes"],
                )
                self.assertNotIn("Recorded pre-boil gravity", output["notes"])

    def test_completed_atomic_export_uses_only_comparable_transfer_gravity(
        self,
    ) -> None:
        raw = _batch()
        brew = raw["brew"]
        catalog = json.loads((DATA / "instruments.json").read_text())
        brew["instruments"].append(
            next(p for p in catalog["profiles"] if p["name"] == "ph818")
        )
        recipe = brew["recipe"]["beerjson"]
        target = recipe.pop("original_gravity")
        journal = brew["journal"]
        journal[:] = [entry for entry in journal if entry["type"] != "sample"]
        second_transfer = _entry(
            157, "transfer", "transfer", id="second_transfer", volume=_volume(8, 24)
        )

        def output() -> dict:
            [exported] = self._batch_recipe(raw).document["beerjson"]["recipes"]
            return exported

        def sample(minute: int, **readings: object) -> dict:
            return _entry(
                minute,
                "transfer",
                "sample",
                id=f"sample_{minute}",
                checkpoint="end",
                **readings,
            )

        def hydrometer(sg: float, celsius: float) -> dict:
            return {
                "instrument": "hydrometer_sg_20c",
                "value": _quantity(sg, "sg"),
                "temperature": _quantity(celsius, "C"),
            }

        self.assertNotIn("original_gravity", output())
        journal.insert(-1, sample(158, hydrometer=hydrometer(1.057, 20)))
        self.assertEqual(output()["original_gravity"], _quantity(1.057, "sg"))
        journal.insert(
            -1, sample(159, ph={"instrument": "ph818", "value": _quantity(5.2, "pH")})
        )
        self.assertEqual(output()["original_gravity"], _quantity(1.057, "sg"))
        journal.insert(-1, sample(160, hydrometer=hydrometer(1.063, 21)))
        self.assertNotIn("original_gravity", output())
        recipe["original_gravity"] = target
        exported = output()
        self.assertEqual(exported["original_gravity"], target)
        self.assertIn("Comparable fermenter gravity unavailable", exported["notes"])

        journal.pop(-2)
        second_transfer["occurred_at"] = sample(158)["occurred_at"]
        journal.insert(-1, second_transfer)
        exported = output()
        self.assertEqual(exported["original_gravity"], _quantity(1.057, "sg"))
        self.assertIn("Fermenter OG estimated", exported["notes"])

        journal.insert(-1, sample(160, hydrometer=hydrometer(1.063, 21)))
        self.assertEqual(output()["original_gravity"], target)
        journal.pop(-2)
        earlier_withdrawal = _entry(
            120, "boil", "transfer", id="earlier_withdrawal", volume=_volume(3, 20)
        )
        journal.insert(-1, earlier_withdrawal)
        exported = output()
        self.assertEqual(exported["original_gravity"], _quantity(1.057, "sg"))
        self.assertAlmostEqual(exported["batch_size"]["value"], 28)

        # A non-fermenter withdrawal inside the session breaks the common estimate.
        earlier_withdrawal["occurred_at"] = second_transfer["occurred_at"]
        journal.remove(earlier_withdrawal)
        journal.insert(journal.index(second_transfer), earlier_withdrawal)
        self.assertEqual(output()["original_gravity"], target)
        journal.remove(earlier_withdrawal)

        # At equal observation times, dilution before the second transfer breaks the shared OG.
        dilution = _entry(
            158, "transfer", "top_up_water_added", id="dilution", volume=_volume(1, 20)
        )
        journal.insert(journal.index(second_transfer), dilution)
        exported = output()
        self.assertEqual(exported["original_gravity"], target)
        self.assertIn("unmeasured recipe target", exported["notes"])
        journal.remove(dilution)
        journal.insert(-1, dilution)
        self.assertEqual(output()["original_gravity"], _quantity(1.057, "sg"))

    def test_noncompleted_brew_ignores_facts_and_uses_pinned_plan(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        brew["recipe"]["beerjson"]["batch_size"]["value"] = 28
        brew["journal"].pop()
        for stage in ("transfer", "cancelled"):
            with self.subTest(stage=stage):
                if stage == "cancelled":
                    brew["journal"].append(
                        _entry(161, "transfer", "transition", id="cancel", to=stage)
                    )
                result = self._batch_recipe(raw)
                [output] = result.document["beerjson"]["recipes"]
                self.assertFalse(result.completed_brew)
                self.assertEqual(output["batch_size"]["value"], 28)
                self.assertEqual(output["original_gravity"]["value"], 1.06)
                self.assertNotIn("miscellaneous_additions", output["ingredients"])
                self.assertIn("batch plan", output["notes"])
                self.assertNotIn("Evaporation", output["notes"])

    def test_missing_facts_preserve_original_and_acid_doses_replace_plan_once(
        self,
    ) -> None:
        raw = _batch()
        brew = raw["brew"]
        recipe = brew["recipe"]["beerjson"]
        recipe["ingredients"]["miscellaneous_additions"] = [
            _water_agent("Citric acid", 1000, "mg"),
            _water_agent("Lactic acid 80%", 2, "ml"),
        ]
        brew["journal"] = [
            fact
            for fact in brew["journal"]
            if fact["type"] != "transfer" and fact.get("metric") != "density"
        ]
        first = next(
            fact for fact in brew["journal"] if fact.get("ingredient_kind") == "acid"
        )
        first["recipe_addition_index"] = 0
        brew["journal"].extend(
            [
                _entry(
                    6,
                    "mashing",
                    "ingredient_added",
                    id="second",
                    ingredient_kind="acid",
                    ingredient="citric_acid",
                    recipe_addition_index=0,
                    amount=_quantity(300, "mg"),
                ),
                _entry(
                    7,
                    "mashing",
                    "ingredient_added",
                    id="unlinked",
                    ingredient_kind="acid",
                    ingredient="lactic_acid_80_percent",
                    amount=_quantity(1.5, "ml"),
                ),
            ]
        )
        result = self._batch_recipe(raw)
        [output] = result.document["beerjson"]["recipes"]
        self.assertEqual(output["batch_size"], recipe["batch_size"])
        self.assertEqual(output["original_gravity"], recipe["original_gravity"])
        self.assertEqual(output["efficiency"], recipe["efficiency"])
        self.assertEqual(
            output["ingredients"]["miscellaneous_additions"],
            [
                _water_agent("Citric acid", 500, "mg"),
                _water_agent("Citric acid", 300, "mg"),
                _water_agent("Lactic acid 80%", 1.5, "ml"),
            ],
        )
        self.assertIn("Potentially duplicate planned doses omitted", output["notes"])
        self.assertIn("Exact step timing unavailable", output["notes"])

    def test_completed_uses_pinned_water_and_updates_only_unambiguous_boil_timing(
        self,
    ) -> None:
        raw = _batch()
        brew = raw["brew"]
        recipe = brew["recipe"]["beerjson"]
        pinned = {
            "calcium": 79.8,
            "magnesium": 5,
            "sodium": 20,
            "chloride": 30,
            "sulfate": 88,
            "bicarbonate": 0.2,
        }
        brew["recipe"]["target_ions"]["values"] = {
            "calcium": 80,
            "sulfate": 100,
            "bicarbonate": 0,
        }
        raw["water_plan"]["calculated_profiles_mg_l"] = {
            "mash": pinned,
            "sparge": pinned,
        }
        recipe["ingredients"]["hop_additions"] = [
            {
                "name": "Cascade",
                "alpha_acid": _quantity(6, "%"),
                "amount": _quantity(20, "g"),
                "timing": {
                    "use": "add_to_boil",
                    "time": _quantity(40, "min"),
                    "duration": _quantity(5, "min"),
                },
            }
        ]
        brew["journal"].append(
            _entry(
                110,
                "boil",
                "ingredient_added",
                id="hop",
                ingredient_kind="hop",
                recipe_addition_index=0,
            )
        )
        result = self._batch_recipe(raw, mash=pinned | {"calcium": 10})
        [output] = result.document["beerjson"]["recipes"]
        self.assertEqual(
            result.target_ions["values"], pinned | {"calcium": 80, "bicarbonate": 0}
        )
        [hop] = output["ingredients"]["hop_additions"]
        self.assertEqual(
            hop["timing"],
            {
                "use": "add_to_boil",
                "time": _quantity(22 * 60, "sec"),
                "duration": _quantity(5, "min"),
            },
        )
        recipe["boil"]["boil_steps"] = [{"name": "Boil"}]
        [explicit_boil] = self._batch_recipe(raw).document["beerjson"]["recipes"]
        self.assertEqual(explicit_boil["ingredients"]["hop_additions"], [hop])

        whirlpool = {
            "name": "Whirlpool",
            "start_temperature": _quantity(80, "C"),
            "step_time": _quantity(20, "min"),
            "start_gravity": _quantity(1.05, "sg"),
        }
        for steps in ([{"name": "First"}, {"name": "Second"}], [whirlpool]):
            with self.subTest(steps=steps):
                recipe["boil"]["boil_steps"] = steps
                [output] = self._batch_recipe(raw).document["beerjson"]["recipes"]
                self.assertEqual(output["boil"]["boil_steps"], steps)
                self.assertEqual(
                    output["ingredients"]["hop_additions"],
                    recipe["ingredients"]["hop_additions"],
                )
                self.assertIn("Recorded boil start gravity: 1.048 SG", output["notes"])
                self.assertIn("Recorded boil end gravity: 1.054 SG", output["notes"])
                self.assertIn("Recorded Cascade addition during boil", output["notes"])

    def test_completed_export_applies_corrected_doses_by_index(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        recipe = brew["recipe"]["beerjson"]
        items = recipe["ingredients"]
        hop = {
            "name": "Cascade",
            "alpha_acid": _quantity(6, "%"),
            "amount": _quantity(20, "g"),
            "timing": {"use": "add_to_boil", "time": _quantity(40, "min")},
        }
        misc = {
            "name": "Whirlfloc",
            "type": "fining",
            "amount": _quantity(1, "unit"),
            "timing": {"use": "add_to_boil", "time": _quantity(10, "min")},
        }
        items["hop_additions"] = [deepcopy(hop), deepcopy(hop), deepcopy(hop)]
        items["miscellaneous_additions"] = [misc]
        grain = {**items["fermentable_additions"][0], "amount": _quantity(500, "g")}
        items["fermentable_additions"].append(grain)
        for kind, index, amount in (
            ("malt", 1, _quantity(750, "g")),
            ("hop", 1, _quantity(25, "g")),
            ("miscellaneous", 0, _quantity(2, "unit")),
        ):
            brew["journal"].append(
                _entry(
                    110,
                    "boil",
                    "ingredient_added",
                    id=kind,
                    ingredient_kind=kind,
                    recipe_addition_index=index,
                    amount=amount,
                )
            )
        original = deepcopy(recipe)
        [output] = self._batch_recipe(raw).document["beerjson"]["recipes"]
        actual = output["ingredients"]
        self.assertEqual(
            actual["fermentable_additions"][1]["amount"], _quantity(750, "g")
        )
        self.assertEqual(
            actual["miscellaneous_additions"][0]["amount"], _quantity(2, "unit")
        )
        self.assertEqual(
            actual["hop_additions"],
            [
                hop,
                {
                    **hop,
                    "amount": _quantity(25, "g"),
                    "timing": {"use": "add_to_boil", "time": _quantity(22 * 60, "sec")},
                },
                hop,
            ],
        )
        self.assertEqual(recipe, original)

    def test_extract_export_keeps_unconfirmed_plan_and_updates_full_index(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        items = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
        dose = {
            "name": "Lactose",
            "type": "sugar",
            "amount": _quantity(500, "g"),
            "yield": {"fine_grind": _quantity(100, "%")},
            "color": _quantity(0, "EBC"),
            "timing": {
                "use": "add_to_boil",
                "time": _quantity(10, "min"),
                "duration": _quantity(5, "min"),
            },
        }
        items.extend([deepcopy(dose), deepcopy(dose)])
        boil = next(
            stage for stage in brew["process"]["stages"] if stage["name"] == "boil"
        )
        boil["commands"].append(
            {
                "name": "add_fermentable",
                "type": "recipe_addition",
                "parameters": {"ingredient_kind": "fermentable", "phase": "boil"},
                "on_stage_exit": "warn",
            }
        )
        brew["journal"].append(
            _entry(
                110,
                "boil",
                "ingredient_added",
                id="extract",
                ingredient_kind="fermentable",
                recipe_addition_index=2,
                amount=_quantity(0.7, "kg"),
            )
        )
        result = self._batch_recipe(raw)
        [recipe] = result.document["beerjson"]["recipes"]
        self.assertEqual(
            recipe["ingredients"]["fermentable_additions"][1:],
            [
                dose,
                {
                    **dose,
                    "amount": _quantity(0.7, "kg"),
                    "timing": {**dose["timing"], "time": _quantity(1320, "sec")},
                },
            ],
        )
        self.assertIn("Lactose (fermentable #2): no recorded addition", recipe["notes"])
        self.assertEqual(items[1:], [dose, dose])
        self.assertEqual(self.loader.beerjson_payload(result.document), result.document)

        cooling_dose = deepcopy(dose)
        cooling_dose["timing"]["time"] = _quantity(0, "sec")
        items.append(cooling_dose)
        cooling = next(
            stage for stage in brew["process"]["stages"] if stage["name"] == "cooling"
        )
        cooling["commands"].append(
            {
                **boil["commands"][-1],
                "parameters": {"ingredient_kind": "fermentable", "phase": "cooling"},
            }
        )
        fact = brew["journal"][-1]
        brew["journal"].append(
            _entry(
                135,
                "cooling",
                "ingredient_added",
                id="cooling_extract",
                ingredient_kind="fermentable",
                recipe_addition_index=3,
                amount=_quantity(600, "g"),
            )
        )
        for remaining in (1320, 0.4, 0):
            with self.subTest(remaining=remaining):
                fact["occurred_at"] = (
                    _START + timedelta(minutes=132, seconds=-remaining)
                ).isoformat()
                exported = self._batch_recipe(raw)
                restored = import_recipe(
                    json.dumps(exported.document), 0, loader=self.loader
                )
                extract = restored["ingredients"]["fermentable_additions"][2]
                self.assertEqual(extract["amount"], _quantity(0.7, "kg"))
                self.assertEqual(
                    extract["timing"]["duration"], dose["timing"]["duration"]
                )
                if remaining < 1:
                    self.assertEqual(extract["timing"], dose["timing"])
                    self.assertIn(fact["occurred_at"], restored["notes"])
                else:
                    self.assertEqual(extract["timing"]["time"], _quantity(1320, "sec"))
                self.assertEqual(
                    restored["ingredients"]["fermentable_additions"][3],
                    {**cooling_dose, "amount": _quantity(600, "g")},
                )
                new_brew = self.loader.batch_payload(
                    {
                        **raw,
                        "brew": {
                            **brew,
                            "recipe": {**brew["recipe"], "beerjson": restored},
                            "journal": [],
                        },
                    }
                )["brew"]
                self.assertIn("recipe", new_brew)
                plan = build_action_time_plan(new_brew)
                self.assertEqual(
                    {
                        row.addition.index: row.stage
                        for row in plan
                        if row.addition and row.addition.kind == "fermentable"
                    },
                    {1: "boil", 2: "boil", 3: "cooling"},
                )

    def test_extract_mix_exports_final_volume_and_known_zero_water(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        brew["process"] = json.loads(
            (DATA / "processes" / "brewing" / "mix.json").read_text()
        )
        beer = brew["recipe"]["beerjson"]
        beer["type"] = "extract"
        beer["batch_size"] = _quantity(20, "l")
        beer["ingredients"]["water_additions"] = [
            {
                "name": "Source water",
                "amount": _quantity(4, "l"),
                **{
                    ion: _quantity(25, "mg/l")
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
        ]
        raw["water_plan"] = {
            "mash_water_volume": _volume(0, 20),
            "sparge_water_volume": _volume(0, 20),
            "sparge_water_reserve_volume": _volume(2, 20),
        }
        brew["journal"] = [
            _entry(1, "preparation", "transition", to="mixing", id="mix"),
            _entry(
                2,
                "mixing",
                "operation_completed",
                action="register_portion",
                portion_name="A",
                id="portion",
            ),
            _entry(3, "mixing", "transition", to="prepare_in_fermenter", id="prepare"),
            _entry(
                4,
                "prepare_in_fermenter",
                "fermenter_preparation",
                portion_id="portion",
                name="A",
                id="anchor",
                yeast_index=None,
            ),
            _entry(
                5,
                "prepare_in_fermenter",
                "measurement",
                metric="volume",
                portion_id="portion",
                value=_volume(19, 20),
                id="volume",
            ),
            _entry(
                8,
                "prepare_in_fermenter",
                "transition",
                to="completed",
                id="complete",
            ),
        ]
        original = deepcopy(beer)
        for reserve in (0, 2):
            with self.subTest(reserve=reserve):
                raw["water_plan"]["sparge_water_reserve_volume"] = _volume(reserve, 20)
                result = self._batch_recipe(raw)
                exported = import_recipe(
                    json.dumps(result.document), 0, loader=self.loader
                )
                self.assertEqual(exported["batch_size"], _quantity(19, "l"))
                self.assertEqual(
                    exported["ingredients"]["water_additions"][0]["amount"],
                    _quantity(0, "l"),
                )
                self.assertEqual(beer, original)

        draft = deepcopy(raw)
        draft["brew"]["journal"].pop()
        [planned] = self._batch_recipe(draft).document["beerjson"]["recipes"]
        self.assertEqual(planned["batch_size"], _quantity(20, "l"))
        self.assertEqual(
            planned["ingredients"]["water_additions"][0]["amount"], _quantity(0, "l")
        )
        self.assertIn("0 L (plan)", planned["notes"])

        draft["water_plan"].update(
            mash_water_volume=_volume(5, 20),
            sparge_water_volume=_volume(7, 20),
            salt_additions={},
            salt_additions_basis="a" * 64,
            calculated_profiles_mg_l={
                vessel: dict.fromkeys(
                    (
                        "calcium",
                        "magnesium",
                        "sodium",
                        "chloride",
                        "sulfate",
                        "bicarbonate",
                    ),
                    25,
                )
                for vessel in ("mash", "sparge")
            },
        )
        [prepared] = self._batch_recipe(draft).document["beerjson"]["recipes"]
        self.assertEqual(
            [water["amount"] for water in prepared["ingredients"]["water_additions"]],
            [_quantity(5, "l"), _quantity(7, "l")],
        )

        partial = deepcopy(raw)
        partial_recipe = partial["brew"]["recipe"]
        partial_recipe["target_ions"] = {"unit": "mg/l", "values": {"chloride": 25}}
        partial_recipe["beerjson"]["ingredients"].pop("water_additions")
        [unrepresentable] = self._batch_recipe(partial).document["beerjson"]["recipes"]
        self.assertNotIn("water_additions", unrepresentable["ingredients"])
        self.assertIn("0 L (recorded)", unrepresentable["notes"])
        self.assertIn("Earlier amounts omitted", unrepresentable["notes"])

        self._assert_extract_export_keeps_incompatible_dose_on_plan(raw)

        split = deepcopy(raw)
        split["brew"]["journal"].insert(
            -1,
            _entry(
                6,
                "prepare_in_fermenter",
                "operation_completed",
                action="register_portion",
                portion_name="B",
                id="portion-b",
            ),
        )
        [incomplete] = self._batch_recipe(split).document["beerjson"]["recipes"]
        self.assertEqual(incomplete["batch_size"], _quantity(20, "l"))
        self.assertIn("planned batch size retained", incomplete["notes"])

        batch = self.loader.batch_payload(raw)
        saved_brew = batch["brew"]
        self.assertIn("recipe", saved_brew)
        saved_brew["journal"].insert(
            -1,
            _entry(
                6,
                "prepare_in_fermenter",
                "measurement",
                metric="volume",
                portion_id="portion",
                value={
                    "volume": _quantity(18, "l"),
                    "temperature": _quantity(103, "C"),
                },
                id="invalid-volume",
            ),
        )
        result = export_batch(
            batch, None, profiles=None, observed_at=_OBSERVED, loader=self.loader
        )
        [exported] = result.document["beerjson"]["recipes"]
        self.assertEqual(exported["batch_size"], _quantity(20, "l"))
        self.assertIn("planned batch size retained", exported["notes"])

    def _assert_extract_export_keeps_incompatible_dose_on_plan(self, raw):
        raw = deepcopy(raw)
        brew = raw["brew"]
        planned = {
            "name": "Liquid extract",
            "type": "extract",
            "color": _quantity(10, "EBC"),
            "amount": _quantity(18, "l"),
            "yield": {"fine_grind": _quantity(75, "%")},
        }
        brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"] = [planned]
        batch = self.loader.batch_payload(raw)
        saved_brew = batch["brew"]
        assert "recipe" in saved_brew
        saved_brew["journal"].insert(
            2,
            _entry(
                2,
                "mixing",
                "ingredient_added",
                id="incompatible-dose",
                ingredient_kind="fermentable",
                recipe_addition_index=0,
                amount=_quantity(17, "kg"),
            ),
        )
        result = export_batch(
            batch, None, profiles=None, observed_at=_OBSERVED, loader=self.loader
        )
        [exported] = result.document["beerjson"]["recipes"]
        self.assertEqual(exported["ingredients"]["fermentable_additions"], [planned])
        self.assertIn("recorded doses incompatible", exported["notes"])

    def test_export_copy_is_independent_of_source_and_sibling_export(self) -> None:
        source = self.loader.recipe_payload(stock_example("recipe.json"))
        first = export_recipe(source, loader=self.loader)
        second = export_recipe(source, loader=self.loader)
        first_size = first.document["beerjson"]["recipes"][0]["batch_size"]
        second_size = second.document["beerjson"]["recipes"][0]["batch_size"]
        source_size = source["beerjson"]["batch_size"]
        original_volume = source_size["value"]
        first_size["value"] = original_volume + 1
        self.assertEqual(source_size["value"], original_volume)
        source_size["value"] = original_volume + 2
        self.assertEqual(second_size["value"], original_volume)
        self.assertEqual(first_size["value"], original_volume + 1)

    def test_export_version_and_ibu_are_present_in_the_serialized_document(
        self,
    ) -> None:
        raw = stock_example("recipe.json")
        estimate = {"method": "Tinseth", "value": _quantity(35, "IBUs")}
        raw["beerjson"]["ibu_estimate"] = estimate
        source = self.loader.recipe_payload(raw)
        result = export_recipe(source, loader=self.loader)
        document = json.loads(dumps(result.document))["beerjson"]
        self.assertEqual(document["version"], 3.0)
        [recipe] = document["recipes"]
        self.assertEqual(recipe["ibu_estimate"], estimate)

    def test_unlinked_lactic_doses_replace_localized_plan_without_merging_doses(
        self,
    ) -> None:
        for name in ("Lactic acid (80%)", "Молочная кислота (80%)"):
            with self.subTest(name=name):
                raw = _batch()
                brew = raw["brew"]
                other = _water_agent("Lactic acid (80%) blend", 1, "ml")
                brew["recipe"]["beerjson"]["ingredients"]["miscellaneous_additions"] = [
                    _water_agent(name, 2, "ml"),
                    other,
                ]
                brew["journal"] = [
                    item
                    for item in brew["journal"]
                    if item.get("ingredient_kind") != "acid"
                ]
                for minute in (5, 6):
                    brew["journal"].append(
                        _entry(
                            minute,
                            "mashing",
                            "ingredient_added",
                            id=f"acid_{minute}",
                            ingredient_kind="acid",
                            ingredient="lactic_acid_80_percent",
                            amount=_quantity(0.5, "ml"),
                        )
                    )
                [output] = self._batch_recipe(raw).document["beerjson"]["recipes"]
                dose = _water_agent("Lactic acid 80%", 0.5, "ml")
                self.assertEqual(
                    output["ingredients"]["miscellaneous_additions"],
                    [other, dose, dose],
                )
                self.assertIn(f"{name}: 2 ml (plan)", output["notes"])

    def test_catalog_target_preserves_the_original_water_amount(self) -> None:
        raw = stock_example("recipe.json")
        target = {
            "calcium": 80,
            "magnesium": 5,
            "sodium": 20,
            "chloride": 30,
            "sulfate": 88,
            "bicarbonate": 0,
        }
        raw["target_ions"]["values"] = target
        raw["beerjson"]["ingredients"]["water_additions"] = [
            {
                "name": "Original",
                "amount": _quantity(6, "gal"),
                **{ion: _quantity(1, "ppm") for ion in target},
            }
        ]
        result = export_recipe(self.loader.recipe_payload(raw), loader=self.loader)
        [output] = result.document["beerjson"]["recipes"]
        [water] = output["ingredients"]["water_additions"]
        self.assertEqual(water["amount"], _quantity(6, "gal"))
        self.assertEqual(
            {ion: water[ion] for ion in target},
            {ion: _quantity(amount, "mg/l") for ion, amount in target.items()},
        )

    def test_potassium_salt_removed_only_when_export_replaces_its_contribution(
        self,
    ) -> None:
        potassium_salt = _water_agent("Potassium bicarbonate", 0.6, "g")
        gypsum = _water_agent("Gypsum", 3, "g")
        six = dict.fromkeys(
            ("calcium", "magnesium", "sodium", "chloride", "sulfate", "bicarbonate"),
            0,
        )
        for mode in ("catalog", "accepted", "pinned"):
            for complete in (False, True):
                for potassium in (None, 0, 23):
                    with self.subTest(
                        mode=mode, complete=complete, potassium=potassium
                    ):
                        raw = stock_example("recipe.json")
                        ingredients = raw["beerjson"]["ingredients"]
                        ingredients["miscellaneous_additions"] = [
                            gypsum,
                            potassium_salt,
                        ]
                        ingredients["water_additions"] = [
                            {
                                "name": "Author",
                                **{ion: _quantity(1, "mg/l") for ion in six},
                            }
                        ]
                        values = six.copy() if complete else {"calcium": 0}
                        if potassium is not None:
                            values["potassium"] = potassium
                        raw["target_ions"] = {
                            "unit": "mg/l",
                            "values": values
                            if mode == "catalog" or not complete
                            else {"calcium": 0},
                        }
                        source = self.loader.recipe_payload(raw)
                        if mode == "catalog":
                            result = export_recipe(source, loader=self.loader)
                        else:
                            profiles = (
                                {"mash": values, "sparge": values} if complete else {}
                            )
                            batch = _planned() if mode == "accepted" else _batch()
                            batch["water_plan"] = _planned()["water_plan"]
                            batch["water_plan"]["calculated_profiles_mg_l"] = profiles
                            if mode == "pinned":
                                batch["brew"]["recipe"] = raw
                            document = self.loader.batch_payload(batch)
                            before = deepcopy(document)
                            result = export_batch(
                                document,
                                source,
                                profiles=profiles,
                                observed_at=_OBSERVED,
                                loader=self.loader,
                            )
                            self.assertEqual(document, before)
                        recipe = import_recipe(
                            dumps(result.document), 0, loader=self.loader
                        )
                        exported = recipe["ingredients"]
                        self.assertEqual(
                            [
                                item
                                for item in exported["miscellaneous_additions"]
                                if item["name"]
                                in {gypsum["name"], potassium_salt["name"]}
                            ],
                            []
                            if complete and potassium is not None
                            else [potassium_salt]
                            if complete
                            else [gypsum, potassium_salt],
                        )
                        for water in exported["water_additions"]:
                            self.assertEqual(
                                water_addition_mg_l(water),
                                values if complete else dict.fromkeys(six, 1),
                            )

    def test_batch_keeps_author_potassium_salt_when_only_one_vessel_has_known_k(
        self,
    ) -> None:
        raw = stock_example("recipe.json")
        raw.pop("target_ions", None)
        salt = _water_agent("Potassium bicarbonate", 0.6, "g")
        raw["beerjson"]["ingredients"]["miscellaneous_additions"] = [salt]
        six = dict.fromkeys(
            ("calcium", "magnesium", "sodium", "chloride", "sulfate", "bicarbonate"), 0
        )
        result = export_batch(
            self.loader.batch_payload(_planned()),
            self.loader.recipe_payload(raw),
            profiles={"mash": six | {"potassium": 0}, "sparge": six},
            observed_at=_OBSERVED,
            loader=self.loader,
        )
        recipe = import_recipe(dumps(result.document), 0, loader=self.loader)
        ingredients = recipe["ingredients"]
        mash, sparge = ingredients["water_additions"]
        self.assertEqual(mash["potassium"], _quantity(0, "mg/l"))
        self.assertNotIn("potassium", sparge)
        self.assertEqual(ingredients["miscellaneous_additions"], [salt])
