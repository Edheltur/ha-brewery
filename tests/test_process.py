"""Check bundled process contracts and their documented graph."""

import io
import json
import unittest
from contextlib import redirect_stderr
from copy import deepcopy
from pathlib import Path
from shutil import copytree
from tempfile import TemporaryDirectory

from schema_support import stock_example, stock_validators

from custom_components.brewery.adapters.brew_preparation import addition_rows
from custom_components.brewery.documents.process_registry import (
    load_process_configuration,
    select_process,
)
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.efsm.addition_timing import (
    recipe_action_time_plan,
    stage_duration,
)
from scripts.catalog_validation import main as validate_catalogs
from scripts.catalog_validation.process import (
    check_process_bindings,
    check_process_links,
    stage_commands,
)
from scripts.catalog_validation.schemas import DATA, SCHEMAS, read_json
from scripts.model_diagrams import ROOT, process_diagram


class ProcessTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.validators = stock_validators()

    def setUp(self) -> None:
        self.process = {
            "initial_stage": "preparation",
            "stages": [
                {
                    "name": "preparation",
                    "commands": [
                        {
                            "name": "weigh_grain",
                            "type": "confirm_operation",
                            "applicable_when": "/grain/has_grain",
                            "hints": [
                                {
                                    "type": "list",
                                    "source": "/grain/items",
                                    "item_key": "ingredient_amount",
                                    "args": {"name": "/name", "amount": "/mass"},
                                },
                                {
                                    "type": "text",
                                    "key": "total_mass",
                                    "args": {"mass": "/grain/total_mass"},
                                },
                            ],
                            "on_stage_exit": "warn",
                        },
                        {
                            "name": "mill_grain",
                            "type": "confirm_operation",
                            "prerequisites": ["weigh_grain"],
                            "on_stage_exit": "warn",
                        },
                        {"name": "start_boil", "to": "boil"},
                    ],
                },
                {
                    "name": "boil",
                    "planned_duration": "recipe_boil_time",
                    "commands": [
                        {
                            "name": "insert_chiller",
                            "type": "confirm_operation",
                            "timing": {
                                "relative_to": "stage_end",
                                "offset": {"value": -10, "unit": "min"},
                            },
                            "on_stage_exit": "warn",
                        },
                        {
                            "name": "add_hop",
                            "type": "recipe_addition",
                            "parameters": {"ingredient_kind": "hop", "phase": "boil"},
                            "on_stage_exit": "warn",
                        },
                        {"name": "finish_boil", "to": "completed"},
                    ],
                },
                {"name": "completed"},
                {"name": "cancelled"},
            ],
            "common_commands": [
                {"name": "add_note", "type": "note", "on_stage_exit": "allow"},
                {"name": "cancel", "to": "cancelled"},
            ],
        }

    def test_nested_catalog_discovery_rejects_bad_family_bindings_and_missing_graph(
        self,
    ):
        with TemporaryDirectory() as temporary:
            package = Path(temporary) / "brewery"
            copytree(DATA, package / "data")
            copytree(SCHEMAS, package / "schemas")
            for family, graph in (
                ("brewing", "all_grain"),
                ("carbonation", "forced"),
                ("carbonation", "spunding"),
            ):
                with self.subTest(family=family, graph=graph):
                    path = package / "data" / "processes" / family / f"{graph}.json"
                    original = path.read_text()
                    process = json.loads(original)
                    transition = next(
                        command
                        for command in process["stages"][0]["commands"]
                        if "to" in command
                    )
                    if graph == "spunding":
                        transition.update(guard="/continuous", handler="connect")
                        nested = path
                    else:
                        transition.update(
                            guard="/unknown_boolean", handler="not_registered"
                        )
                        nested = path.with_name("bad.json")
                    nested.write_text(json.dumps(process))
                    errors = io.StringIO()
                    with redirect_stderr(errors):
                        self.assertEqual(validate_catalogs(package), 1)
                    self.assertIn(
                        str(nested.relative_to(package / "data")), errors.getvalue()
                    )
                    self.assertIn(
                        "/continuous" if graph == "spunding" else "unknown_boolean",
                        errors.getvalue(),
                    )
                    self.assertIn(
                        "unregistered transition handler 'connect'"
                        if graph == "spunding"
                        else "not_registered",
                        errors.getvalue(),
                    )
                    nested.unlink()
                    path.unlink(missing_ok=True)
                    errors = io.StringIO()
                    with redirect_stderr(errors):
                        self.assertEqual(validate_catalogs(package), 1)
                    self.assertIn(f"processes/{family}/{graph}.json", errors.getvalue())
                    path.write_text(original)

    def test_documented_process_diagram(self) -> None:
        doc = (ROOT / "docs" / "ha-brewery.md").read_text(encoding="utf-8")
        locale = read_json(DATA / "locales" / "ru.json")
        self.assertIn(
            process_diagram(
                read_json(DATA / "processes" / "brewing" / "all_grain.json"), locale
            ),
            doc,
        )

    def test_invalid_hint_references(self) -> None:
        context = self.validators["brew_context.json"].schema
        self.assertEqual(list(check_process_bindings(self.process, context)), [])
        for defect in (
            "unknown",
            "not_list",
            "array_arg",
            "quantity_part",
            "row_scope",
        ):
            with self.subTest(defect=defect):
                process = deepcopy(self.process)
                grain_hints = process["stages"][0]["commands"][0]["hints"]
                match defect:
                    case "unknown":
                        grain_hints[1]["args"]["mass"] = "/grain/unknown"
                    case "not_list":
                        grain_hints[0]["source"] = "/grain/total_mass"
                    case "array_arg":
                        grain_hints[1]["args"]["mass"] = "/grain/items"
                    case "quantity_part":
                        grain_hints[1]["args"]["mass"] = "/grain/total_mass/value"
                    case "row_scope":
                        grain_hints[0]["args"]["name"] = "/grain/total_mass"
                self.assertTrue(list(check_process_bindings(process, context)))

    def test_invalid_applicability_references(self) -> None:
        context = self.validators["brew_context.json"].schema
        for pointer in (
            "/grain/unknown",
            "/grain/items",
            "/grain/total_mass",
            "/grain/conditioning",
            "/grain/items/0/name",
        ):
            with self.subTest(pointer=pointer):
                process = deepcopy(self.process)
                action = process["stages"][0]["commands"][0]
                action["applicable_when"] = pointer
                errors = list(check_process_bindings(process, context))
                self.assertEqual(len(errors), 1)
                self.assertIn("applicable_when", errors[0])

    def test_applicability_pointer_syntax(self) -> None:
        validator = self.validators["process.json"]
        process = deepcopy(self.process)
        action = process["stages"][0]["commands"][0]
        self.assertTrue(validator.is_valid(process))
        action["applicable_when"] = "has_grain"
        self.assertFalse(validator.is_valid(process))
        del action["applicable_when"]
        self.assertTrue(validator.is_valid(process))

    def test_context_requires_boolean_facts(self) -> None:
        validator = self.validators["brew_context.json"]
        example = validator.schema["examples"][0]
        for group, field in (
            ("grain", "has_grain"),
            ("grain", "requires_conditioning"),
            ("water", "has_salt_additions"),
            ("cooling", "uses_immersion_chiller"),
        ):
            with self.subTest(group=group, field=field):
                context = deepcopy(example)
                del context[group][field]
                self.assertFalse(validator.is_valid(context))
                context[group][field] = 1
                self.assertFalse(validator.is_valid(context))

    def test_hint_structure(self) -> None:
        validator = self.validators["process.json"]
        process = deepcopy(self.process)
        action = process["stages"][0]["commands"][0]
        self.assertTrue(validator.is_valid(process))
        action["parameters"] = {"instruction": "grain_bill"}
        self.assertFalse(validator.is_valid(process))
        del action["parameters"]
        action["hints"][0]["source"] = "grain.items"
        self.assertFalse(validator.is_valid(process))

    def test_context_unknown_is_not_zero(self) -> None:
        validator = self.validators["brew_context.json"]
        context = {
            "grain": {
                "items": [],
                "milling_items": [],
                "milling_mass": {"value": 0, "unit": "kg"},
                "requires_milling": False,
                "total_mass": {"value": 0, "unit": "kg"},
                "has_grain": False,
                "requires_conditioning": False,
            },
            "water": {"has_salt_additions": False},
            "cooling": {"uses_immersion_chiller": False},
        }
        self.assertTrue(validator.is_valid(context))
        context["water"]["salt_additions"] = []
        self.assertTrue(validator.is_valid(context))
        context["water"]["mash_volume"] = None
        self.assertFalse(validator.is_valid(context))

    def test_timing_contract(self) -> None:
        validator = self.validators["process.json"]
        process = deepcopy(self.process)
        boil = next(stage for stage in process["stages"] if stage["name"] == "boil")
        actions = {action["name"]: action for action in boil["commands"]}
        timing = actions["insert_chiller"]["timing"]
        self.assertTrue(validator.is_valid(process))
        timing["relative_to"] = "stage_start"
        timing["offset"]["value"] = 10
        del boil["planned_duration"]
        self.assertTrue(validator.is_valid(process))
        self.assertEqual(list(check_process_links(process)), [])
        timing["relative_to"] = "stage_end"
        self.assertTrue(list(check_process_links(process)))
        timing["relative_to"] = "stage_start"
        actions["add_hop"]["timing"] = deepcopy(timing)
        self.assertFalse(validator.is_valid(process))

    def test_stage_exit_policy_must_be_explicit(self) -> None:
        validator = self.validators["process.json"]
        process = deepcopy(self.process)
        action = process["stages"][0]["commands"][0]
        del action["on_stage_exit"]
        self.assertFalse(validator.is_valid(process))
        action["on_stage_exit"] = "block"
        self.assertTrue(validator.is_valid(process))
        action["on_stage_exit"] = "unknown"
        self.assertFalse(validator.is_valid(process))

    def test_hop_refinement_is_optional_and_unique_per_stage(self) -> None:
        validator = self.validators["process.json"]
        process = deepcopy(self.process)
        stage = next(stage for stage in process["stages"] if stage["name"] == "boil")
        action = {
            "name": "refine_hop_weights",
            "type": "hop_refinement",
            "on_stage_exit": "allow",
        }
        stage["commands"] = [
            command
            for command in stage["commands"]
            if command.get("type") != "hop_refinement"
        ]
        stage["commands"].append(action)
        self.assertTrue(validator.is_valid(process))
        self.assertEqual(list(check_process_links(process)), [])
        for policy in ("warn", "block"):
            with self.subTest(policy=policy):
                action["on_stage_exit"] = policy
                self.assertFalse(validator.is_valid(process))
        action["on_stage_exit"] = "allow"
        stage["commands"].append({**action, "name": "second_refinement"})
        self.assertIn(
            "process.json: boil: duplicate hop refinement", check_process_links(process)
        )

    def test_common_commands(self) -> None:
        self.assertEqual(list(check_process_links(self.process)), [])
        common = self.process["common_commands"]
        for stage in self.process["stages"]:
            effective = stage_commands(self.process, stage)
            if stage["name"] in {"completed", "cancelled"}:
                self.assertEqual(effective, [])
            else:
                for command in common:
                    self.assertEqual(effective.count(command), 1)
        process = deepcopy(self.process)
        process["stages"][0]["commands"].append(deepcopy(common[0]))
        self.assertTrue(list(check_process_links(process)))

    def test_cancellation_is_not_successful_completion(self) -> None:
        process = deepcopy(self.process)
        preparation, boil = process["stages"][:2]
        preparation["commands"].append({"name": "skip_boil", "to": "completed"})
        next(c for c in boil["commands"] if "to" in c)["to"] = "boil"
        self.assertIn(
            "process.json: no path to completed from 'boil'",
            list(check_process_links(process)),
        )

    def test_invalid_graphs(self) -> None:
        for defect in (
            "duplicate",
            "target",
            "dependency",
            "cycle",
            "unreachable",
        ):
            with self.subTest(defect=defect):
                process = deepcopy(self.process)
                stage = process["stages"][0]
                match defect:
                    case "duplicate":
                        stage["commands"].append(deepcopy(stage["commands"][0]))
                    case "target":
                        stage["commands"][-1]["to"] = "unknown"
                    case "dependency":
                        stage["commands"][1]["prerequisites"] = ["unknown"]
                    case "cycle":
                        stage["commands"][0]["prerequisites"] = ["mill_grain"]
                    case "unreachable":
                        process["stages"].append({"name": "orphan"})
                self.assertTrue(list(check_process_links(process)))

    def test_non_grain_graphs_preserve_distinct_thermal_and_fermenter_paths(
        self,
    ) -> None:
        for mode, thermal in (
            ("boil", ("pre_boil", "boil", "cooling")),
            ("heat", ("heating", "cooling")),
            ("mix", ()),
        ):
            with self.subTest(mode=mode):
                process = read_json(DATA / "processes" / "brewing" / f"{mode}.json")
                self.validators["process.json"].validate(process)
                self.assertEqual(list(check_process_links(process)), [])
                stages = {stage["name"]: stage for stage in process["stages"]}
                self.assertEqual(
                    tuple(stages),
                    (
                        "preparation",
                        "mixing",
                        *thermal,
                        "transfer",
                        "prepare_in_fermenter",
                        "completed",
                        "cancelled",
                    ),
                )
                entry = stages[thermal[-1] if thermal else "mixing"]
                self.assertEqual(
                    {command["to"] for command in entry["commands"] if "to" in command},
                    {"transfer", "prepare_in_fermenter"},
                )
                self.assertEqual(
                    stages.get("cooling", {}).get("default_start_temperature"),
                    {"value": 100, "unit": "C"} if mode == "boil" else None,
                )
                for final, anchor in (
                    ("transfer", "wort_transfer"),
                    ("prepare_in_fermenter", "fermenter_preparation"),
                ):
                    actions = {
                        command.get("type") for command in stages[final]["commands"]
                    }
                    self.assertTrue(
                        {anchor, "transfer_yeast", "top_up_water"} <= actions
                    )

    def test_extract_heat_duration_and_temperature_are_pinned(
        self,
    ) -> None:
        loader = DocumentLoader(SCHEMAS)
        recipe = loader.recipe_payload(stock_example("recipe.json"))
        recipe["beerjson"]["type"] = "extract"
        recipe["beerjson"].pop("boil", None)
        clarification = {
            "recipe_id": recipe["id"],
            "recipe_revision": 5,
            "mode": "heat",
            "duration_seconds": 900,
            "temperature_c": 72,
        }
        selected = select_process(loader, recipe, 5, clarification)
        self.assertEqual(selected.selection, {"status": "ready", "mode": "heat"})
        pinned = selected.process
        self.assertIsNotNone(pinned)
        assert pinned is not None
        stage = next(stage for stage in pinned["stages"] if stage["name"] == "heating")
        clarification["duration_seconds"] = 1200
        self.assertEqual(
            stage_duration(stage, recipe["beerjson"]), {"value": 900, "unit": "sec"}
        )
        self.assertEqual(stage["target_temperature_c"], 72)
        cooling = next(
            stage for stage in pinned["stages"] if stage["name"] == "cooling"
        )
        self.assertNotIn("default_start_temperature", cooling)

    def test_boil_projection_uses_the_registered_end_for_late_extract(self) -> None:
        loader = DocumentLoader(SCHEMAS)
        for minutes in (None, 0, 60):
            with self.subTest(author_minutes=minutes):
                recipe = loader.recipe_payload(stock_example("recipe.json"))
                beer = recipe["beerjson"]
                beer["type"] = "extract"
                if minutes is None:
                    beer.pop("boil", None)
                else:
                    beer["boil"] = {"boil_time": {"value": minutes, "unit": "min"}}
                grains = beer["ingredients"]["fermentable_additions"]
                grains[:] = [
                    {
                        **grains[0],
                        "type": "extract",
                        "timing": {
                            "use": "add_to_boil",
                            "time": {"value": 10, "unit": "min"},
                        },
                    }
                ]
                process = load_process_configuration(
                    loader,
                    "boil",
                    {
                        "mode": "boil",
                        "recipe_id": recipe["id"],
                        "recipe_revision": 1,
                        "duration_seconds": 3600,
                    },
                    author_boil=bool(minutes),
                )
                plan = recipe_action_time_plan(beer, process)
                rows = addition_rows(
                    {"recipe": recipe, "process": process}, plan, "boil"
                )
                dose = next(row for row in rows if row["kind"] == "fermentable")
                self.assertEqual(dose["from_start_seconds"], 3000)
                self.assertEqual(dose["to_end_seconds"], 600)
                self.assertNotIn("author_condition", dose)

    def test_conditioning_values(self) -> None:
        validator = self.validators["batch.json"]
        for value in (0, 2, -1, 101):
            with self.subTest(value=value):
                batch = deepcopy(validator.schema["examples"][0])
                batch["clarifications"]["grain_conditioning"]["value"] = value
                self.assertEqual(validator.is_valid(batch), 0 <= value <= 100)
        batch = deepcopy(validator.schema["examples"][0])
        del batch["clarifications"]["grain_conditioning"]
        self.assertTrue(validator.is_valid(batch))
