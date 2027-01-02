"""Exercise the advisory time plan against validated brew snapshots."""

import unittest
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from schema_support import stock_example

from custom_components.brewery.adapters.brew_preparation import (
    addition_rows,
    manual_addition_rows,
    stage_program,
)
from custom_components.brewery.adapters.recipe_diagnostics import recipe_diagnostics
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.brew_context import (
    build_brew_context,
)
from custom_components.brewery.domain.calculations.recipe_scaling import scale_recipe
from custom_components.brewery.domain.efsm import ActionAvailability
from custom_components.brewery.domain.efsm.addition_timing import (
    boil_times,
    build_action_time_plan,
    recipe_ingredient,
)
from custom_components.brewery.domain.efsm.extract_yield import extract_potential_kg
from custom_components.brewery.domain.storage.sqlite import open_document_store
from custom_components.brewery.models.generated.brew import StartedBrew
from scripts.catalog_validation.schemas import DATA, read_json


class AdditionTimingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = DocumentLoader()
        cls.process = read_json(DATA / "processes" / "brewing" / "all_grain.json")

    def setUp(self) -> None:
        self.brew = stock_example("brew.json")
        self.brew["process"] = deepcopy(self.process)
        self.brew["journal"] = []
        self.recipe = self.brew["recipe"]["beerjson"]

    def _started(self) -> StartedBrew:
        brew = self.loader.batch_payload({"id": "test", "brew": self.brew})["brew"]
        assert "recipe" in brew
        return brew

    def _hops(self, *timings: dict[str, object]) -> None:
        self.recipe["ingredients"]["hop_additions"] = [
            {
                "name": "Cascade",
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 30},
                "timing": timing,
            }
            for timing in timings
        ]

    def test_volume_addition_keeps_distinct_indices_across_reload_and_edit(
        self,
    ) -> None:
        self.recipe["type"] = "mead"
        items = self.recipe["ingredients"]["fermentable_additions"]
        honey = {
            **items[0],
            "name": "Honey",
            "type": "honey",
            "amount": {"unit": "ml", "value": 500},
        }
        honey.pop("timing", None)
        items.extend((honey, {**honey, "timing": {"use": "add_to_mash"}}))
        self.brew["process"] = {
            "initial_stage": "mixing",
            "stages": [
                {
                    "name": "mixing",
                    "commands": [
                        {
                            "name": "add_fermentable",
                            "type": "recipe_addition",
                            "on_stage_exit": "allow",
                            "parameters": {
                                "ingredient_kind": "fermentable",
                                "phase": "mixing",
                            },
                        },
                        {"name": "start_heating", "to": "heating"},
                    ],
                },
                {"name": "heating"},
            ],
        }
        pinned = self._started()
        self.brew["recipe"] = scale_recipe(pinned["recipe"], 1.5)
        brew = self._started()
        left, right = len(items) - 2, len(items) - 1
        rows = addition_rows(brew, build_action_time_plan(brew), "mixing")
        self.assertEqual([row["index"] for row in rows], [left, right])
        self.assertEqual([row["phase"] for row in rows], ["mixing", "mixing"])
        self.assertEqual(rows[1]["author_condition"], {"use": "add_to_mash"})
        self.assertEqual(rows[0]["amount"], {"unit": "ml", "value": 750})
        self.assertIsNone(
            extract_potential_kg(
                brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"][left]
            )
        )

        path = Path(self.enterContext(TemporaryDirectory())) / "brew.db"
        at = datetime.fromisoformat(brew["started_at"]) + timedelta(seconds=1)
        with open_document_store(path) as store:
            batch = self.loader.batch_payload({"id": "test", "brew": brew})
            store.insert("batch", "test", batch, summary={})
            journal = BrewJournal(store, self.loader, {})
            for invalid in (
                {"recipe_addition_index": left - 1},
                {"recipe_addition_index": left, "amount": {"unit": "ml", "value": 1}},
            ):
                with self.assertRaisesRegex(ValueError, "position is unavailable"):
                    journal.execute(
                        "test",
                        "add_fermentable",
                        invalid,
                        expected_revision=1,
                        occurred_at=at,
                    )
            saved = journal.execute(
                "test",
                "add_fermentable",
                {"recipe_addition_index": left},
                expected_revision=1,
                occurred_at=at,
            )
        with open_document_store(path) as store:
            journal = BrewJournal(store, self.loader, {})
            document = journal.read("test")
            self.assertEqual(document.revision, saved.revision)
            reloaded = document.payload["brew"]
            assert "recipe" in reloaded
            [fact] = reloaded["journal"]
            self.assertEqual(fact["recipe_addition_index"], left)
            self.assertEqual(fact["amount"], {"unit": "ml", "value": 750})
            [offer] = [
                item.command
                for item in journal.inspect_commands("test", observed_at=at).payload
                if isinstance(item, ActionAvailability) and item.command is not None
            ]
            self.assertEqual(offer.parameters["recipe_addition_indices"], (right,))
            corrected = journal.correct_entry(
                "test",
                fact["id"],
                {"amount": {"unit": "ml", "value": 725}},
                expected_revision=document.revision,
                observed_at=at,
            )
            after = corrected.payload["brew"]
            assert "recipe" in after
            [entry] = after["journal"]
            self.assertEqual(entry["amount"], {"unit": "ml", "value": 725})
            self.assertEqual(
                recipe_ingredient(after, "fermentable", right)["amount"],
                {"unit": "ml", "value": 750},
            )
            self.assertEqual(items[left]["amount"], {"unit": "ml", "value": 500})

    def test_non_grain_conditions_share_phase_resolution(self) -> None:
        self.recipe["type"] = "extract"
        items = self.recipe["ingredients"]["fermentable_additions"]
        conditions = (
            ("Dry concentrate", "dry extract", {}),
            ("Sugar", "sugar", {}),
            ("Fruit juice", "juice", {}),
            (
                "Late extract",
                "extract",
                {"use": "add_to_boil", "time": {"value": 15, "unit": "min"}},
            ),
            ("Mash step", "sugar", {"use": "add_to_mash", "step": 99}),
            (
                "Mix by pH",
                "sugar",
                {"use": "add_to_mash", "pH": {"value": 5, "unit": "pH"}},
            ),
        )
        for name, kind, condition in conditions:
            item = {**items[0], "name": name, "type": kind}
            item.pop("timing", None)
            if condition:
                item["timing"] = condition
            items.append(item)
        self._hops(
            {
                "use": "add_to_boil",
                "time": {"value": 0, "unit": "min"},
                "duration": {"value": 20, "unit": "min"},
            },
            {"use": "add_to_boil", "specific_gravity": {"value": 1.05, "unit": "sg"}},
        )
        self.recipe["ingredients"]["hop_additions"][1]["name"] = "Boil by SG"
        self.recipe["ingredients"]["miscellaneous_additions"] = [
            {
                "name": "Nutrient",
                "type": "other",
                "amount": {"value": 2, "unit": "g"},
                "timing": {
                    "use": "add_to_fermentation",
                    "time": {"value": 24, "unit": "hr"},
                },
            }
        ]
        mixing = {
            "name": "mixing",
            "commands": [
                {
                    "name": "add_fermentable",
                    "type": "recipe_addition",
                    "on_stage_exit": "allow",
                    "parameters": {"ingredient_kind": "fermentable", "phase": "mixing"},
                }
            ],
        }
        finish = {"name": "finish_mixing", "to": "completed"}
        mixing["commands"].append(finish)
        stages = [
            {
                "name": "preparation",
                "commands": [{"name": "start_mixing", "to": "mixing"}],
            },
            mixing,
            {"name": "completed"},
        ]
        self.brew["process"] = {"initial_stage": "preparation", "stages": stages}
        brew = self._started()
        plan = build_action_time_plan(brew)
        rows = {row.addition.name: row for row in plan if row.addition is not None}
        self.assertEqual(rows["Dry concentrate"].phase, "mixing")
        self.assertEqual(rows["Sugar"].phase, "mixing")
        self.assertIsNone(rows["Mix by pH"].timing)
        self.assertIsNone(rows["Nutrient"].command)
        self.assertIsNone(rows["Nutrient"].phase_reason)
        self.assertEqual(rows["Late extract"].phase_reason, "incompatible_phase")
        self.assertEqual(rows["Cascade"].phase_reason, "incompatible_phase")
        self.assertEqual(rows["Fruit juice"].phase_reason, "undefined_phase")
        self.assertEqual(rows["Mash step"].phase_reason, "incompatible_phase")
        self.assertEqual(rows["Mash step"].addition.timing["step"], 99)
        hints = {
            row["position"]["name"]: row for row in manual_addition_rows(brew, plan)
        }
        self.assertEqual(hints["Late extract"]["phase_reason"], "incompatible_phase")
        self.assertNotIn("Mix by pH", hints)
        self.assertFalse(hints["Nutrient"]["missing_operation"])
        self.assertEqual(
            hints["Nutrient"]["timing"]["time"], {"value": 24, "unit": "hr"}
        )
        batch = self.loader.batch_payload({"id": "test", "brew": brew})
        program = stage_program(
            batch,
            brew,
            "preparation",
            plan,
            build_brew_context(batch),
            list(hints.values()),
        )
        self.assertEqual(program["other_additions"][0]["stage"], "mixing")
        for process in (None, brew["process"]):
            diagnostics = recipe_diagnostics(brew["recipe"], process, mode="mix")
            self.assertTrue(
                any(
                    issue.get("phase_reason") == "undefined_phase"
                    for issue in diagnostics
                )
            )
        finish["to"] = "boil"
        next_stage = {"boil": "cooling", "cooling": "completed"}
        stages[-1:-1] = [
            {
                "name": stage["name"],
                "commands": [
                    command
                    for command in stage["commands"]
                    if command.get("type") == "recipe_addition"
                ]
                + [
                    {"name": f"finish_{stage['name']}", "to": next_stage[stage["name"]]}
                ],
            }
            for stage in self.process["stages"]
            if stage["name"] in next_stage
        ]
        plan = build_action_time_plan(self._started())
        rows = {row.addition.name: row for row in plan if row.addition is not None}
        self.assertEqual(boil_times(rows["Late extract"], None), (None, 900))
        self.assertEqual(rows["Cascade"].elapsed_seconds, 0)
        self.assertEqual(
            rows["Cascade"].addition.timing["duration"], {"value": 20, "unit": "min"}
        )
        self.assertIsNone(rows["Boil by SG"].timing)
        mixing["commands"].pop(0)
        unplaced = build_action_time_plan(self._started())
        [sugar] = [
            row
            for row in unplaced
            if row.addition is not None and row.addition.name == "Sugar"
        ]
        self.assertIsNone(sugar.command)
        self.assertEqual(sugar.phase, "mixing")

    def test_manual_hints_follow_actual_placement_in_pinned_process(self) -> None:
        self._hops(
            {"use": "add_to_mash", "time": {"unit": "min", "value": 0}},
            {"use": "add_to_mash", "time": {"unit": "min", "value": 10}},
            {"time": {"unit": "min", "value": 0}},
        )
        self.recipe["ingredients"]["hop_additions"][2]["amount"]["value"] = 0
        brew = self._started()
        rows = manual_addition_rows(brew, build_action_time_plan(brew))
        self.assertEqual(rows, [])

        mashing = next(
            stage
            for stage in self.brew["process"]["stages"]
            if stage["name"] == "mashing"
        )
        mashing["commands"] = [
            command
            for command in mashing["commands"]
            if command.get("parameters", {}).get("ingredient_kind") != "hop"
        ]
        brew = self._started()
        plan = build_action_time_plan(brew)
        [manual] = rows = manual_addition_rows(brew, plan)
        self.assertEqual(manual["position"]["index"], 1)
        self.assertEqual(manual["phase"], "mash")
        self.assertTrue(manual["missing_operation"])
        batch = self.loader.batch_payload({"id": "test", "brew": brew})
        program = stage_program(
            batch, brew, "preparation", plan, build_brew_context(batch), rows
        )
        assert program is not None
        self.assertTrue(program["incomplete_additions"])

    def test_step_offsets_are_exposed_only_for_independent_time_conditions(
        self,
    ) -> None:
        offset = {"step": 2, "time": {"unit": "min", "value": 10}}
        mash = {"use": "add_to_mash", **offset}
        boil = {"use": "add_to_boil", **offset}
        self._hops(
            mash,
            boil,
            {**mash, "continuous": True},
            {**mash, "pH": {"unit": "pH", "value": 5}},
            {**boil, "specific_gravity": {"unit": "sg", "value": 1.05}},
            {"use": "add_to_boil", "time": {"unit": "sec", "value": 30}},
        )
        self.recipe["boil"]["boil_steps"] = [{"name": "First"}, {"name": "Second"}]
        brew = self._started()
        plan = build_action_time_plan(brew)
        rows = {
            row["index"]: row
            for stage in ("mashing", "boil")
            for row in addition_rows(brew, plan, stage)
        }
        for index in (0, 1):
            self.assertEqual(rows[index]["step"], 2)
            self.assertEqual(rows[index]["step_offset_seconds"], 600)
            self.assertIsNone(rows[index]["from_start_seconds"])
            self.assertIsNone(rows[index]["to_end_seconds"])
        for index in (2, 3, 4):
            self.assertIsNone(rows[index]["step"])
            self.assertIsNone(rows[index]["step_offset_seconds"])
            self.assertIsNone(rows[index]["from_start_seconds"])
            self.assertIsNone(rows[index]["to_end_seconds"])
        self.assertEqual(rows[5]["to_end_seconds"], 30)

    def test_tied_fermentables_keep_full_array_order_and_hop_slot(self) -> None:
        items = self.recipe["ingredients"]["fermentable_additions"]
        grain = {
            **items[0],
            "name": "Same",
            "timing": {"use": "add_to_mash", "time": {"value": 10, "unit": "min"}},
        }
        sugar = {**grain, "type": "sugar"}
        items[:] = [grain, sugar, grain, sugar]
        self._hops(grain["timing"])
        stage = next(
            stage
            for stage in self.brew["process"]["stages"]
            if stage["name"] == "mashing"
        )
        commands = stage["commands"]
        hops = next(command for command in commands if command["name"] == "add_hop")
        commands.remove(hops)
        commands.insert(1, hops)
        brew = self._started()
        rows = addition_rows(brew, build_action_time_plan(brew), "mashing")
        self.assertEqual(
            [(row["kind"], row["index"]) for row in rows],
            [
                ("malt", 0),
                ("fermentable", 1),
                ("hop", 0),
                ("malt", 2),
                ("fermentable", 3),
            ],
        )

    def test_extract_uses_full_index_and_only_the_new_pinned_process(self) -> None:
        self.recipe["boil"] = {"boil_time": {"unit": "min", "value": 60}}
        items = self.recipe["ingredients"]["fermentable_additions"]
        for use, minutes, duration in [
            ("add_to_boil", 10, 0),
            ("add_to_mash", 0, 0),
            ("add_to_boil", 0, 15),
            ("add_to_fermentation", 0, 0),
        ]:
            items.append(
                {
                    "name": "Lactose",
                    "type": "sugar",
                    "yield": {"fine_grind": {"unit": "%", "value": 100}},
                    "color": {"unit": "EBC", "value": 0},
                    "amount": {"unit": "g", "value": 750},
                    "timing": {
                        "use": use,
                        "time": {"unit": "min", "value": minutes},
                        "duration": {"unit": "min", "value": duration},
                    },
                }
            )
        items.append(
            {
                **items[1],
                "name": "Volume-only syrup",
                "amount": {"unit": "ml", "value": 500},
            }
        )
        items.append(
            {
                **items[1],
                "name": "Invalid extract amount",
                "amount": {"unit": "g", "value": -1},
            }
        )
        brew = self._started()
        plan = build_action_time_plan(brew)
        for stage, index in (("boil", 1), ("mashing", 2), ("cooling", 3)):
            row = next(
                r
                for r in addition_rows(brew, plan, stage)
                if r["kind"] == "fermentable"
            )
            self.assertEqual(row["index"], index)
            self.assertEqual(row["command"], "add_fermentable")
            self.assertEqual(row["fermentable_type"], "sugar")
            if stage == "boil":
                self.assertEqual(
                    (row["from_start_seconds"], row["to_end_seconds"]), (3000, 600)
                )
        self.assertEqual(
            [
                row.addition.index
                for row in plan
                if row.addition and row.addition.kind == "fermentable"
            ],
            [2, 1, 3, 5, 6],
        )
        for index in (5, 6):
            unsupported = next(
                row for row in plan if row.addition and row.addition.index == index
            )
            self.assertIsNone(unsupported.command)
            self.assertIsNone(unsupported.stage)
        fact = {
            "id": "lactose",
            "stage": "boil",
            "type": "ingredient_added",
            "occurred_at": brew["started_at"],
            "ingredient_kind": "fermentable",
            "recipe_addition_index": 1,
            "amount": {"unit": "g", "value": 700},
        }
        self.brew["journal"] = [fact]
        self.assertEqual(self._started()["journal"][0], fact)
        with self.subTest("negative stored dose"), self.assertRaises(ValueError):
            self.brew["journal"] = [{**fact, "amount": {"unit": "g", "value": -1}}]
            self._started()
        with (
            self.subTest("grain index"),
            self.assertRaisesRegex(ValueError, "pinned recipe"),
        ):
            self.brew["journal"] = [{**fact, "recipe_addition_index": 0}]
            self._started()
        self.brew["journal"] = []
        self.brew["process"] = stock_example("brew.json")["process"]
        self.assertFalse(
            any(
                row.addition and row.addition.kind == "fermentable"
                for row in build_action_time_plan(self._started())
            )
        )

    def test_planned_malt_color_uses_snapshot_index(self) -> None:
        ingredients = self.recipe["ingredients"]
        malt = ingredients["fermentable_additions"][0]
        timing = {"use": "add_to_mash", "time": {"unit": "min", "value": 10}}
        first = {"value": 2, "unit": "Lovi"}
        second = {"value": 215, "unit": "EBC"}
        ingredients["fermentable_additions"] = [
            {**malt, "color": first, "timing": timing},
            {**malt, "color": second, "timing": timing},
        ]
        brew = self._started()
        original = deepcopy(brew)
        rows = addition_rows(brew, build_action_time_plan(brew), "mashing")
        self.assertEqual(
            [(row["index"], row["color"]) for row in rows], [(0, first), (1, second)]
        )
        self.assertEqual(brew, original)

    def test_boil_and_cooling_merge_with_process_timing(self) -> None:
        self._hops(
            {"use": "add_to_boil", "time": {"unit": "min", "value": 0}},
            {
                "use": "add_to_boil",
                "time": {"unit": "sec", "value": 0},
                "duration": {"unit": "min", "value": 20},
            },
            {"use": "add_to_boil", "time": {"unit": "sec", "value": 1200}},
            {"use": "add_to_fermentation", "time": {"unit": "day", "value": 1}},
        )
        self.recipe["boil"]["boil_time"] = {"unit": "hr", "value": 1}
        brew = self._started()
        original = deepcopy(brew)
        plan = build_action_time_plan(brew)
        self.assertEqual(
            [
                (row.stage, row.command, row.addition.index if row.addition else None)
                for row in plan
            ],
            [
                ("mash_water_heating", None, 0),
                ("boil", "add_hop", 2),
                ("boil", "insert_chiller", None),
                ("boil", "add_hop", 0),
                ("cooling", "add_hop", 1),
            ],
        )
        _, early, chiller, flameout, steep = plan
        self.assertEqual(
            early.timing,
            {"relative_to": "stage_end", "offset": {"unit": "sec", "value": -1200}},
        )
        entered_at = datetime(2026, 12, 5, 14, tzinfo=UTC)
        self.assertEqual(early.due_at(entered_at), entered_at + timedelta(minutes=40))
        self.assertEqual(chiller.due_at(entered_at), entered_at + timedelta(minutes=50))
        self.assertEqual(flameout.due_at(entered_at), entered_at + timedelta(hours=1))
        self.assertEqual(steep.due_at(entered_at), entered_at)
        self.assertIsNotNone(steep.addition)
        assert steep.addition is not None
        self.assertEqual(
            steep.addition.timing["duration"], {"unit": "min", "value": 20}
        )
        self.assertEqual(brew, original)

    def test_steep_uses_only_temperature_from_explicit_step_and_pinned_placement(
        self,
    ) -> None:
        self._hops(
            {
                "use": "add_to_boil",
                "time": {"unit": "sec", "value": 0},
                "duration": {"unit": "min", "value": 20},
                "step": 1,
            },
            {
                "use": "add_to_boil",
                "time": {"unit": "sec", "value": 0},
                "duration": {"unit": "min", "value": 20},
            },
        )
        self.recipe["boil"]["boil_steps"] = [
            {"name": "Rest", "end_temperature": {"unit": "C", "value": 80}}
        ]
        brew = self._started()
        stages = {stage["name"]: stage for stage in brew["process"]["stages"]}
        [move] = [
            command
            for command in stages["cooling"]["commands"]
            if command["name"] == "add_hop"
        ]
        stages["cooling"]["commands"].remove(move)
        stages["pre_boil"]["commands"].append(move)

        rows = [row for row in build_action_time_plan(brew) if row.phase == "cooling"]
        self.assertEqual(
            [(row.stage, row.command, row.temperature) for row in rows],
            [
                ("pre_boil", "add_hop", {"unit": "C", "value": 80}),
                ("pre_boil", "add_hop", None),
            ],
        )

    def test_unknown_boil_duration_preserves_relative_offsets(self) -> None:
        del self.recipe["boil"]
        self._hops({"use": "add_to_boil", "time": {"unit": "min", "value": 10}})
        hop, chiller = (
            row
            for row in build_action_time_plan(self._started())
            if row.stage == "boil"
        )
        entered_at = datetime(2026, 12, 5, 14, tzinfo=UTC)
        for row in (hop, chiller):
            with self.subTest(command=row.command):
                self.assertEqual(
                    row.timing,
                    {
                        "relative_to": "stage_end",
                        "offset": {"unit": "min", "value": -10},
                    },
                )
                self.assertIsNone(row.due_at(entered_at))

    def test_unknown_boil_duration_orders_comparable_recipe_times(self) -> None:
        del self.recipe["boil"]
        self._hops(
            {"use": "add_to_boil", "time": {"unit": "min", "value": 10}},
            {"use": "add_to_boil"},
            {"use": "add_to_boil", "time": {"unit": "min", "value": 60}},
            {"use": "add_to_boil", "time": {"unit": "sec", "value": 3600}},
        )
        self.assertEqual(
            [
                (row.addition.index, boil_times(row, None), row.elapsed_seconds)
                for row in build_action_time_plan(self._started())
                if row.stage == "boil" and row.addition is not None
            ],
            [
                (2, (None, 3600), None),
                (3, (None, 3600), None),
                (0, (None, 600), None),
                (1, (None, None), None),
            ],
        )

    def test_mash_step_resolves_only_with_a_known_position(self) -> None:
        self.recipe["mash"] = {
            "name": "Mash",
            "grain_temperature": {"unit": "C", "value": 20},
            "mash_steps": [
                {
                    "name": name,
                    "type": "temperature",
                    "step_time": {"unit": "min", "value": 30},
                    "ramp_time": {"unit": "sec", "value": ramp},
                    "step_temperature": {"unit": "C", "value": temp},
                }
                for name, ramp, temp in [("First", 0, 62), ("Second", 120, 68)]
            ],
        }
        self._hops(
            {"use": "add_to_mash", "step": 2, "time": {"unit": "min", "value": 10}},
            {"use": "add_to_mash", "step": 3, "time": {"unit": "min", "value": 10}},
            {
                "use": "add_to_mash",
                "continuous": True,
                "time": {"unit": "min", "value": 10},
            },
            {"time": {"unit": "min", "value": 10}},
        )
        placed, missing, continuous, unknown = (
            row
            for row in build_action_time_plan(self._started())
            if row.addition and row.addition.kind == "hop"
        )
        self.assertEqual(placed.elapsed_seconds, 42 * 60)
        self.assertIsNone(missing.timing)
        assert missing.addition is not None
        self.assertEqual(missing.addition.timing["step"], 3)
        self.assertIsNone(continuous.elapsed_seconds)
        self.assertIsNone(unknown.stage)

        second_step = self.recipe["mash"]["mash_steps"][1]
        entered_at = datetime(2026, 12, 5, 14, tzinfo=UTC)
        for ramp_seconds, elapsed_seconds in [(None, None), (0, 2400)]:
            with self.subTest(ramp_seconds=ramp_seconds):
                if ramp_seconds is None:
                    del second_step["ramp_time"]
                else:
                    second_step["ramp_time"] = {"unit": "sec", "value": ramp_seconds}

                [second_pause] = [
                    row
                    for row in build_action_time_plan(self._started())
                    if row.addition
                    and row.addition.kind == "hop"
                    and row.addition.index == 0
                ]
                self.assertEqual(second_pause.stage, "mashing")
                self.assertEqual(second_pause.command, "add_hop")
                self.assertEqual(second_pause.elapsed_seconds, elapsed_seconds)
                self.assertEqual(
                    second_pause.due_at(entered_at),
                    None
                    if elapsed_seconds is None
                    else entered_at + timedelta(minutes=40),
                )
                assert second_pause.addition is not None
                self.assertEqual(
                    second_pause.addition.timing,
                    {
                        "use": "add_to_mash",
                        "step": 2,
                        "time": {"unit": "min", "value": 10},
                    },
                )

    def test_spice_index_and_negative_time(self) -> None:
        self.recipe["ingredients"]["miscellaneous_additions"] = [
            {
                "name": name,
                "type": kind,
                "amount": {"unit": "g", "value": 4},
                "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 65}},
            }
            for name, kind in [("Gypsum", "water agent"), ("Coriander", "spice")]
        ]
        [spice] = [
            row
            for row in build_action_time_plan(self._started())
            if row.addition and row.addition.kind == "miscellaneous"
        ]
        assert spice.addition is not None
        self.assertEqual(spice.addition.index, 1)
        self.assertIsNone(spice.elapsed_seconds)
