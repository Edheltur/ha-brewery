"""Regression tests for formats used in saved data."""

import unittest
from copy import deepcopy

from scripts.catalog_validation.schemas import DATA, load_validators, read_json


class SchemaFormatsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.validators = load_validators()

    def test_rejects_invalid_journal_timestamp(self) -> None:
        validator = self.validators["brew.json"]
        brew = deepcopy(validator.schema["examples"][0])
        brew["journal"][0]["occurred_at"] = "yesterday"
        self.assertFalse(validator.is_valid(brew))

    def test_volume_measurement_accepts_optional_stage_boundary(self) -> None:
        validator = self.validators["brew.json"]
        brew = deepcopy(validator.schema["examples"][0])
        volume = next(
            entry for entry in brew["journal"] if entry.get("metric") == "volume"
        )
        del volume["checkpoint"]
        self.assertTrue(validator.is_valid(brew))
        volume["checkpoint"] = "unexpected"
        self.assertFalse(validator.is_valid(brew))

    def test_rejects_invalid_start_timestamp(self) -> None:
        validator = self.validators["brew.json"]
        brew = {**validator.schema["examples"][0], "journal": []}
        self.assertTrue(validator.is_valid(brew))
        brew["started_at"] = "yesterday"
        self.assertFalse(validator.is_valid(brew))

    def test_planned_start_requires_time_and_offset(self) -> None:
        validator = self.validators["batch.json"]
        for target in ("brew", "packaging"):
            for value in ("2026-12-05", "2026-12-05T10:00:00"):
                with self.subTest(target=target, value=value):
                    batch = deepcopy(validator.schema["examples"][0])
                    operation = (
                        batch["brew"] if target == "brew" else batch["packagings"][0]
                    )
                    operation["planned_at"] = value
                    self.assertFalse(validator.is_valid(batch))

    def test_snapshots_are_required_after_start(self) -> None:
        validator = self.validators["brew.json"]
        brew = deepcopy(validator.schema["examples"][0])
        self.assertTrue(validator.is_valid(brew))
        for field in ("started_at", "recipe", "process"):
            with self.subTest(field=field):
                incomplete = deepcopy(brew)
                del incomplete[field]
                self.assertFalse(validator.is_valid(incomplete))

    def test_planned_brew_rejects_process_snapshot(self) -> None:
        validator = self.validators["batch.json"]
        batch = deepcopy(validator.schema["examples"][0])
        self.assertTrue(validator.is_valid(batch))
        batch["brew"]["process"] = deepcopy(
            self.validators["process.json"].schema["examples"][0]
        )
        self.assertFalse(validator.is_valid(batch))

    def test_invalid_nested_process_is_rejected(self) -> None:
        validator = self.validators["brew.json"]
        brew = deepcopy(validator.schema["examples"][0])
        del brew["process"]["initial_stage"]
        self.assertFalse(validator.is_valid(brew))

    def test_planned_brew_requires_catalog_reference(self) -> None:
        validator = self.validators["batch.json"]
        batch = deepcopy(validator.schema["examples"][0])
        del batch["brew"]["recipe_id"]
        self.assertFalse(validator.is_valid(batch))

    def test_planned_brew_rejects_journal_entries(self) -> None:
        validator = self.validators["brew.json"]
        planned = deepcopy(self.validators["batch.json"].schema["examples"][0]["brew"])
        self.assertTrue(validator.is_valid(planned))
        planned["journal"] = deepcopy(validator.schema["examples"][0]["journal"])
        self.assertFalse(validator.is_valid(planned))

    def test_planned_brew_rejects_partial_start_fields(self) -> None:
        validator = self.validators["brew.json"]
        planned = self.validators["batch.json"].schema["examples"][0]["brew"]
        started = validator.schema["examples"][0]
        for field in ("started_at", "recipe", "process"):
            with self.subTest(field=field):
                candidate = deepcopy(planned)
                candidate[field] = deepcopy(started[field])
                self.assertFalse(validator.is_valid(candidate))

    def test_started_brew_rejects_catalog_reference_with_empty_journal(self) -> None:
        validator = self.validators["brew.json"]
        brew = deepcopy(validator.schema["examples"][0])
        brew["journal"] = []
        self.assertTrue(validator.is_valid(brew))
        brew["recipe_id"] = brew["recipe"]["id"]
        self.assertFalse(validator.is_valid(brew))

    def test_portioned_addition_requires_target_and_portion(self) -> None:
        validator = self.validators["process.json"]
        example = validator.schema["examples"][0]
        self.assertTrue(validator.is_valid(example))
        for field in ("target", "portion"):
            with self.subTest(field=field):
                process = deepcopy(example)
                del process["stages"][0]["commands"][0][field]
                self.assertFalse(validator.is_valid(process))

    def test_other_actions_do_not_require_portion_fields(self) -> None:
        validator = self.validators["process.json"]
        process = deepcopy(validator.schema["examples"][0])
        action = process["stages"][0]["commands"][0]
        action["type"] = "measurement"
        action["parameters"] = {"metric": "ph"}
        self.assertFalse(validator.is_valid(process))
        del action["target"]
        del action["portion"]
        self.assertTrue(validator.is_valid(process))
