"""Check bundled process contracts and their documented graph."""

import unittest
from copy import deepcopy

from scripts.model_diagrams import ROOT, process_diagram
from scripts.validate_catalogs import (
    DATA,
    check_process_hints,
    check_process_links,
    load_validators,
    read_json,
)


class ProcessTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.process = read_json(DATA / "process.json")
        cls.validators = load_validators()

    def test_bundled_process(self) -> None:
        self.assertTrue(self.validators["process.json"].is_valid(self.process))
        self.assertEqual(list(check_process_links(self.process)), [])
        context = self.validators["brew_context.json"].schema
        self.assertEqual(list(check_process_hints(self.process, context)), [])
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
                grain_hints = process["stages"][0]["actions"][1]["hints"]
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
                self.assertTrue(list(check_process_hints(process, context)))

    def test_hint_structure(self) -> None:
        validator = self.validators["process.json"]
        process = deepcopy(self.process)
        action = process["stages"][0]["actions"][1]
        self.assertTrue(validator.is_valid(process))
        action["parameters"] = {"instruction": "grain_bill"}
        self.assertFalse(validator.is_valid(process))
        del action["parameters"]
        action["hints"][0]["source"] = "grain.items"
        self.assertFalse(validator.is_valid(process))

    def test_context_unknown_is_not_zero(self) -> None:
        validator = self.validators["brew_context.json"]
        context = {
            "grain": {"items": [], "total_mass": {"value": 0, "unit": "kg"}},
            "water": {},
        }
        self.assertTrue(validator.is_valid(context))
        context["water"]["salt_additions"] = []
        self.assertTrue(validator.is_valid(context))
        context["water"]["mash_volume"] = None
        self.assertFalse(validator.is_valid(context))

    def test_preparation_dependencies(self) -> None:
        actions = {a["name"]: a for a in self.process["stages"][0]["actions"]}
        self.assertEqual(actions["condition_grain"]["requires"], ["weigh_grain"])
        self.assertEqual(
            actions["mill_grain"]["requires"], ["weigh_grain", "condition_grain"]
        )

    def test_invalid_graphs(self) -> None:
        for defect in (
            "duplicate",
            "target",
            "dependency",
            "cycle",
            "warning",
            "unreachable",
            "no_exit",
        ):
            with self.subTest(defect=defect):
                process = deepcopy(self.process)
                stage = process["stages"][0]
                match defect:
                    case "duplicate":
                        stage["actions"].append(deepcopy(stage["actions"][0]))
                    case "target":
                        stage["transitions"][0]["to"] = "unknown"
                    case "dependency":
                        stage["actions"][1]["requires"] = ["unknown"]
                    case "cycle":
                        stage["actions"][1]["requires"] = ["mill_grain"]
                    case "warning":
                        stage["transitions"][0]["warn_if_incomplete"] = ["unknown"]
                    case "unreachable":
                        process["stages"].append({"name": "orphan", "title": "Orphan"})
                    case "no_exit":
                        stage["transitions"] = [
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
