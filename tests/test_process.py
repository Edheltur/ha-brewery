"""Check bundled process contracts and their documented graph."""

import unittest
from copy import deepcopy

from scripts.catalog_validation.process import (
    check_process_bindings,
    check_process_links,
    stage_commands,
)
from scripts.catalog_validation.schemas import DATA, load_validators, read_json
from scripts.model_diagrams import ROOT, process_diagram


class ProcessTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.process = read_json(DATA / "process.json")
        cls.validators = load_validators()

    def test_bundled_process(self) -> None:
        self.assertTrue(self.validators["process.json"].is_valid(self.process))
        self.assertEqual(list(check_process_links(self.process)), [])
        context = self.validators["brew_context.json"].schema
        self.assertEqual(list(check_process_bindings(self.process, context)), [])
        doc = (ROOT / "docs" / "ha-brewery.md").read_text(encoding="utf-8")
        self.assertIn(process_diagram(self.process), doc)

    def test_invalid_hint_references(self) -> None:
        context = self.validators["brew_context.json"].schema
        for defect in (
            "unknown",
            "not_list",
            "array_arg",
            "quantity_part",
            "row_scope",
        ):
            with self.subTest(defect=defect):
                process = deepcopy(self.process)
                grain_hints = process["stages"][0]["commands"][1]["hints"]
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
                action = process["stages"][0]["commands"][1]
                action["applicable_when"] = pointer
                errors = list(check_process_bindings(process, context))
                self.assertEqual(len(errors), 1)
                self.assertIn("applicable_when", errors[0])

    def test_applicability_pointer_syntax(self) -> None:
        validator = self.validators["process.json"]
        process = deepcopy(self.process)
        action = process["stages"][0]["commands"][1]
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
        action = process["stages"][0]["commands"][1]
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

    def test_preparation_dependencies(self) -> None:
        actions = {a["name"]: a for a in self.process["stages"][0]["commands"]}
        self.assertEqual(actions["condition_grain"]["prerequisites"], ["weigh_grain"])
        self.assertEqual(
            actions["mill_grain"]["prerequisites"], ["weigh_grain", "condition_grain"]
        )

    def test_expected_actions(self) -> None:
        expected = {
            "preparation": {
                "mineralize_water",
                "weigh_grain",
                "condition_grain",
                "mill_grain",
            },
            "mashing": {"add_malt", "add_hop", "add_spice"},
            "lautering": {"add_sparge_water"},
            "pre_boil": set(),
            "boil": {
                "measure_start_volume",
                "add_hop",
                "add_spice",
                "insert_chiller",
                "measure_end_volume",
            },
            "cooling": {"add_hop", "add_spice"},
            "transfer": {"record_transfer", "measure_residual"},
            "completed": set(),
            "cancelled": set(),
        }
        for stage in self.process["stages"]:
            with self.subTest(stage=stage["name"]):
                actual = {
                    action["name"]
                    for action in stage.get("commands", [])
                    if "type" in action and action["on_stage_exit"] == "warn"
                }
                self.assertEqual(actual, expected[stage["name"]])

    def test_timing_contract(self) -> None:
        validator = self.validators["process.json"]
        process = deepcopy(self.process)
        boil = next(stage for stage in process["stages"] if stage["name"] == "boil")
        actions = {action["name"]: action for action in boil["commands"]}
        timing = actions["insert_chiller"]["timing"]
        self.assertEqual(
            timing,
            {"relative_to": "stage_end", "offset": {"value": -10, "unit": "min"}},
        )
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
        self.assertFalse(validator.is_valid(process))

    def test_legacy_process_fields_rejected(self) -> None:
        validator = self.validators["process.json"]
        for field, value in (
            ("requires", ["weigh_grain"]),
            ("before_end", {"value": 10, "unit": "min"}),
            ("optional", "true"),
        ):
            with self.subTest(field=field):
                process = deepcopy(self.process)
                process["stages"][0]["commands"][0][field] = value
                self.assertFalse(validator.is_valid(process))
        process = deepcopy(self.process)
        process["stages"][0]["commands"][-1]["warn_if_incomplete"] = ["weigh_grain"]
        self.assertFalse(validator.is_valid(process))

    def test_common_commands(self) -> None:
        common = self.process["common_commands"]
        self.assertEqual({cmd["name"] for cmd in common}, {"add_note", "cancel_brew"})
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
        preparation, mash = process["stages"][:2]
        preparation["commands"].append(
            {"name": "skip_mash", "title": "Пропустить", "to": "lautering"}
        )
        next(c for c in mash["commands"] if "to" in c)["to"] = "mashing"
        self.assertIn(
            "process.json: no path to completed from 'mashing'",
            list(check_process_links(process)),
        )

    def test_invalid_graphs(self) -> None:
        for defect in (
            "duplicate",
            "target",
            "dependency",
            "cycle",
            "timing",
            "unreachable",
            "no_exit",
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
                        stage["commands"][1]["prerequisites"] = ["mill_grain"]
                    case "timing":
                        stage["commands"][0]["timing"] = {
                            "relative_to": "stage_end",
                            "offset": {"value": -10, "unit": "min"},
                        }
                    case "unreachable":
                        process["stages"].append({"name": "orphan", "title": "Orphan"})
                    case "no_exit":
                        stage["commands"] = [
                            {"name": "loop", "title": "Loop", "to": stage["name"]}
                        ]
                self.assertTrue(list(check_process_links(process)))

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

    def test_chiller_clarification(self) -> None:
        validator = self.validators["batch.json"]
        batch = deepcopy(validator.schema["examples"][0])
        for kind in ("immersion", "counterflow", "plate", "none"):
            with self.subTest(kind=kind):
                batch["clarifications"]["chiller_type"] = kind
                self.assertTrue(validator.is_valid(batch))
        del batch["clarifications"]["chiller_type"]
        self.assertTrue(validator.is_valid(batch))
        batch["clarifications"]["chiller_type"] = "unexpected"
        self.assertFalse(validator.is_valid(batch))

    def test_brew_rejects_equipment_snapshot(self) -> None:
        validator = self.validators["brew.json"]
        brew = deepcopy(validator.schema["examples"][0])
        self.assertTrue(validator.is_valid(brew))
        brew["equipment"] = {"chiller_type": "immersion"}
        self.assertFalse(validator.is_valid(brew))

    def test_operation_requires_action(self) -> None:
        validator = self.validators["brew.json"]
        brew = deepcopy(validator.schema["examples"][0])
        operation = next(
            e for e in brew["journal"] if e["type"] == "operation_completed"
        )
        del operation["action"]
        self.assertFalse(validator.is_valid(brew))

    def test_temperature_uses_beerjson_units(self) -> None:
        validator = self.validators["brew.json"]
        brew = deepcopy(validator.schema["examples"][0])
        sample = next(e for e in brew["journal"] if e.get("metric") == "temperature")
        self.assertTrue(validator.is_valid(brew))
        sample["value"]["unit"] = "K"
        self.assertFalse(validator.is_valid(brew))
