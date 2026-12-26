"""Shared SQLite fixtures for brew journal tests."""

import json
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.schema_loader import (
    DocumentLoader,
)
from custom_components.brewery.domain.efsm import (
    ActionAvailability,
    StageState,
)
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    open_document_store,
)
from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l
from custom_components.brewery.models.generated.batch import Batch
from custom_components.brewery.models.generated.brew import StartedBrew
from custom_components.brewery.models.generated.process import Action
from custom_components.brewery.models.generated.tempered_volume import (
    TemperedVolumeType,
)
from scripts.catalog_validation.schemas import SCHEMAS

_START = datetime(2026, 12, 5, 10, tzinfo=UTC)
_FIRST = _START + timedelta(minutes=10)
_SECOND = _START + timedelta(minutes=5)


def _tempered(liters: float, celsius: float) -> TemperedVolumeType:
    return {
        "volume": {"value": liters, "unit": "l"},
        "temperature": {"value": celsius, "unit": "C"},
    }


class NoteHandler:
    def validate(self, action: Action) -> None:
        pass

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object]:
        return {}

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        return False

    def execute(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        return {"type": "note", "text": payload["text"]}


class JournalTestCase(TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = DocumentLoader(SCHEMAS)

    def setUp(self) -> None:
        self.path = Path(self.enterContext(TemporaryDirectory())) / "brewery.db"
        batch = json.loads((SCHEMAS / "batch.json").read_text())["examples"][0]
        self.batch_id = batch["id"]
        batch["brew"] = {
            "planned_at": _START.isoformat(),
            "started_at": _START.isoformat(),
            "recipe": json.loads((SCHEMAS / "recipe.json").read_text())["examples"][0],
            "process": {
                "initial_stage": "preparation",
                "stages": [
                    {
                        "name": "preparation",
                        "commands": [{"name": "start_mash", "to": "mashing"}],
                    },
                    {
                        "name": "mashing",
                        "commands": [
                            {"name": "finish_mash", "to": "completed"},
                            {"name": "start_lautering", "to": "lautering"},
                            {"name": "start_boil", "to": "boil"},
                        ],
                    },
                    {"name": "completed"},
                ],
                "common_commands": [
                    {"name": "add_note", "type": "note", "on_stage_exit": "allow"}
                ],
            },
            "journal": [],
            "instruments": [
                {
                    "name": "test_hydrometer",
                    "metric": "density",
                    "principle": "hydrometer",
                    "unit": "sg",
                    "reading": {"minimum": 0.99, "maximum": 1.15},
                    "resolution": 0.001,
                    "recommended_c": {"minimum": 19, "maximum": 20},
                    "correction": {
                        "type": "table",
                        "range_c": {"minimum": 19, "maximum": 20},
                        "reference_c": 20,
                        "temperatures_c": [19, 20],
                        "offsets": [[-0.001], [0]],
                    },
                    "sources": ["https://example.test/fixture"],
                }
            ],
        }
        catalog = json.loads(
            (
                Path(__file__).parent
                / "fixtures"
                / "process-with-separate-measurements.json"
            ).read_text()
        )
        stages = {stage["name"]: stage for stage in catalog["stages"]}
        process = batch["brew"]["process"]
        process["stages"][1]["commands"].extend(
            command
            for command in stages["mashing"]["commands"]
            if command.get("type") == "measurement"
        )
        for name in ("lautering", "boil", "cooling"):
            process["stages"].append(
                {
                    "name": name,
                    "commands": [
                        command
                        for command in stages[name]["commands"]
                        if "to" in command
                        or command.get("type")
                        in {
                            "boil_conditions",
                            "measurement",
                            "portioned_addition",
                            "top_up_water",
                        }
                    ],
                }
            )
        process["stages"].append(stages["transfer"])
        process["stages"].append({"name": "pre_boil"})
        catalog_profiles = self.loader.instruments(
            (SCHEMAS.parent / "data" / "instruments.json").read_text(encoding="utf-8")
        )
        batch["brew"]["instruments"].extend(catalog_profiles.values())
        with open_document_store(self.path) as store:
            store.insert(
                "batch", self.batch_id, self.loader.batch_payload(batch), summary={}
            )

    def _read_brew(self) -> StartedBrew:
        with open_document_store(self.path) as store:
            current = store.read("batch", self.batch_id)
        assert current is not None
        brew = self.loader.batch_payload(current.payload)["brew"]
        assert "started_at" in brew
        return brew

    def _preparation_journal(
        self, store: DocumentStore, *, required_equipment: bool = False
    ) -> BrewJournal:
        current = store.read("batch", self.batch_id)
        assert current is not None
        batch = self.loader.batch_payload(current.payload)
        brew = batch["brew"]
        assert "started_at" in brew
        batch.pop("clarifications", None)
        process = brew["process"]
        process["stages"][0]["commands"].extend(
            [
                {
                    "name": "attach_chiller",
                    "type": "confirm_operation",
                    "applicable_when": "/cooling/uses_immersion_chiller",
                    "on_stage_exit": "warn",
                },
                {
                    "name": "check_equipment",
                    "type": "confirm_operation",
                    "prerequisites": ["attach_chiller"],
                    "on_stage_exit": "block" if required_equipment else "warn",
                },
                {
                    "name": "clean_equipment",
                    "type": "confirm_operation",
                    "prerequisites": ["check_equipment"],
                    "on_stage_exit": "warn",
                },
            ]
        )
        process["stages"].append({"name": "cancelled"})
        process["common_commands"].append({"name": "cancel", "to": "cancelled"})
        with store.transaction():
            store.update(
                "batch",
                self.batch_id,
                batch,
                summary={},
                expected_revision=current.revision,
            )
        return BrewJournal(store, self.loader, {"note": NoteHandler()})

    def _submit_boil_command(
        self,
        store: DocumentStore,
        name: str,
        payload: Mapping[str, object],
        *,
        occurred_at: datetime = _FIRST,
    ) -> None:
        current = store.read("batch", self.batch_id)
        assert current is not None
        BrewJournal(store, self.loader, {"note": NoteHandler()}).execute(
            self.batch_id,
            name,
            payload,
            expected_revision=current.revision,
            occurred_at=occurred_at,
        )

    def _start_boil_with_volume(self, store: DocumentStore) -> None:
        self._submit_boil_command(store, "start_mash", {})
        self._submit_boil_command(store, "start_boil", {})
        self._submit_boil_command(
            store,
            "measure_volume",
            {
                "value": {"value": recalculate_volume_l(20, 20, 100), "unit": "l"},
            },
        )

    def _top_up_parameters(self, store: DocumentStore) -> Mapping[str, object]:
        commands = (
            BrewJournal(store, self.loader, {"note": NoteHandler()})
            .inspect_commands(
                self.batch_id,
                observed_at=_FIRST,
            )
            .payload
        )
        [offer] = [
            item.command
            for item in commands
            if isinstance(item, ActionAvailability) and item.name == "add_top_up_water"
        ]
        assert offer is not None
        return offer.parameters

    def _set_gravity_target(
        self, store: DocumentStore, value: float, unit: str
    ) -> None:
        current = store.read("batch", self.batch_id)
        assert current is not None
        payload = current.payload
        payload["brew"]["recipe"]["beerjson"]["original_gravity"] = {
            "unit": unit,
            "value": value,
        }
        with store.transaction():
            store.update(
                "batch",
                self.batch_id,
                payload,
                summary={},
                expected_revision=current.revision,
            )

    def _start_lautering(
        self, store: DocumentStore, plan_l: float | None, *, portion_l: float = 2
    ) -> BrewJournal:
        current = store.read("batch", self.batch_id)
        assert current is not None
        batch = self.loader.batch_payload(current.payload)
        plan = batch["water_plan"]
        if plan_l is None:
            del plan["sparge_water_volume"]
        else:
            plan["sparge_water_volume"] = _tempered(plan_l, 20)
        brew = batch["brew"]
        assert "started_at" in brew
        for stage in brew["process"]["stages"]:
            for command in stage.get("commands", ()):
                if command["name"] == "add_sparge_water":
                    assert "portion" in command
                    command["portion"]["value"] = portion_l
        with store.transaction():
            stored = store.update(
                "batch",
                self.batch_id,
                batch,
                summary={},
                expected_revision=current.revision,
            )
        journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
        revision = stored.revision
        for command in ("start_mash", "start_lautering"):
            result = journal.execute(
                self.batch_id,
                command,
                {},
                expected_revision=revision,
                occurred_at=_FIRST,
            )
            revision = result.revision
        return journal

    def _ingredient_journal(self, store: DocumentStore) -> BrewJournal:
        current = store.read("batch", self.batch_id)
        assert current is not None
        batch = current.payload
        brew = batch["brew"]
        catalog = json.loads((SCHEMAS.parent / "data" / "process.json").read_text())
        mashing = next(
            stage for stage in catalog["stages"] if stage["name"] == "mashing"
        )
        brew["process"]["stages"][1]["commands"].extend(
            command
            for command in mashing["commands"]
            if command.get("type") in {"recipe_addition", "acid_addition"}
        )
        ingredients = brew["recipe"]["beerjson"]["ingredients"]
        ingredients["hop_additions"] = [
            {
                "name": "Cascade",
                "alpha_acid": {"unit": "%", "value": 6},
                "amount": {"unit": "g", "value": 30},
                "timing": {"use": phase, "time": {"unit": "min", "value": minute}},
            }
            for phase, minute in [
                ("add_to_mash", 20),
                ("add_to_mash", 10),
                ("add_to_boil", 5),
            ]
        ]
        ingredients["miscellaneous_additions"] = [
            {
                "name": name,
                "type": kind,
                "amount": {"unit": "g", "value": 4},
                "timing": {"use": "add_to_mash", "time": {"unit": "min", "value": 0}},
            }
            for name, kind in [("Citric acid", "water agent"), ("Coriander", "spice")]
        ]
        with store.transaction():
            updated = store.update(
                "batch",
                self.batch_id,
                self.loader.batch_payload(batch),
                summary={},
                expected_revision=current.revision,
            )
        journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
        journal.execute(
            self.batch_id,
            "start_mash",
            {},
            expected_revision=updated.revision,
            occurred_at=_FIRST,
        )
        return journal
