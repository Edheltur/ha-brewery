"""Execute brew commands and correct facts in the persisted journal."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from contextlib import contextmanager
from copy import deepcopy
from datetime import UTC, datetime
from typing import TYPE_CHECKING, cast
from uuid import uuid4

from ..domain.calculations.brew_context import build_brew_context
from ..domain.efsm import (
    AvailableAction,
    CommandUnavailable,
    ProcessExecutor,
    StageState,
)
from ..domain.efsm.addition_timing import recipe_dose
from ..domain.efsm.boil_conditions import BoilConditionsHandler
from ..domain.efsm.hop_refinement import HopRefinementHandler, require_refinement_window
from ..domain.efsm.ingredient_addition import AcidAdditionHandler, RecipeAdditionHandler
from ..domain.efsm.journal import confirmed_operations, restore_stage
from ..domain.efsm.journal_corrections import (
    corrected_entry,
    historical_action_fields,
    historical_parameters,
    historical_stage,
    stage_intervals,
    validate_note,
    validate_timeline,
)
from ..domain.efsm.measurement import MeasurementHandler
from ..domain.efsm.non_grain import NonGrainOperationHandler
from ..domain.efsm.note import NoteHandler, note_fields
from ..domain.efsm.portions import (
    is_kettle_residual,
    portion_labels,
    require_portion,
    uses_portion_ids,
)
from ..domain.efsm.sparge import SpargeWaterHandler
from ..domain.efsm.top_up import (
    GravityIngredientHandler,
    TopUpWaterHandler,
    affects_pitch_composition,
    validate_gravity_ingredient,
)
from ..domain.efsm.transfer import (
    TransferHandler,
    fermentation_anchors,
)
from ..domain.quantities import temperature_c
from ..domain.storage.sqlite import RevisionConflictError, StoredDocument
from .catalog_projection import batch_summary
from .factual_ibu import calculate_factual_ibu, completed_ibu_update
from .hop_projection import project_brew, project_started_batch

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Mapping

    from ..domain.efsm import ActionHandler, CommandAvailability
    from ..domain.efsm.transfer import FermentationAnchor
    from ..domain.storage.sqlite import DocumentStore
    from ..models.generated.batch import Batch, FactualIbu, HopCorrection
    from ..models.generated.brew import StartedBrew
    from ..models.generated.vendor.beerjson.measureable_units import TemperatureType
    from .schema_loader import DocumentLoader

_BATCH = "batch"


class BrewNotStartedError(ValueError):
    """The batch has no started brew to execute commands on."""


class BrewJournal:
    """Run commands against the pinned process and the current batch document."""

    def __init__(
        self,
        store: DocumentStore,
        loader: DocumentLoader,
        handlers: Mapping[
            str, ActionHandler[Batch, Mapping[str, object], Mapping[str, object]]
        ],
        *,
        prepare_result: Callable[[StoredDocument[Batch]], None] | None = None,
    ) -> None:
        self._store = store
        self._loader = loader
        self._prepare_result = prepare_result
        self._command_input: tuple[str, StoredDocument[Batch]] | None = None
        self._input_used = False
        self._handlers: dict[
            str, ActionHandler[Batch, Mapping[str, object], Mapping[str, object]]
        ] = {
            "acid_addition": AcidAdditionHandler(),
            "confirm_og_basis": NonGrainOperationHandler(),
            "register_portion": NonGrainOperationHandler(),
            "clarify_steeping": NonGrainOperationHandler(),
            "record_steeping": NonGrainOperationHandler(),
            "boil_conditions": BoilConditionsHandler(),
            "hop_refinement": HopRefinementHandler(),
            "recipe_addition": RecipeAdditionHandler(),
            "measurement": MeasurementHandler(),
            "note": NoteHandler(),
            "portioned_addition": SpargeWaterHandler(),
            "top_up_water": TopUpWaterHandler(),
            "gravity_ingredient": GravityIngredientHandler(),
            "transfer": TransferHandler(),
            "wort_transfer": TransferHandler(),
            "fermenter_preparation": TransferHandler(),
            "transfer_yeast": TransferHandler(),
            "transfer_readings": TransferHandler(),
            **handlers,
        }

    def _started_brew(self, batch: Batch) -> StartedBrew:
        brew = batch["brew"]
        if "recipe_id" in brew:
            raise BrewNotStartedError(batch["id"])
        return brew

    def inspect_commands(
        self, batch_id: str, *, observed_at: datetime | None = None
    ) -> StoredDocument[tuple[CommandAvailability, ...]]:
        """Report command availability and the revision it was computed from."""
        if observed_at is None:
            observed_at = datetime.now(UTC)
        current = self.read(batch_id)
        return StoredDocument(
            self.commands(current.payload, observed_at=observed_at), current.revision
        )

    def read(self, batch_id: str) -> StoredDocument[Batch]:
        """Read a started batch and its revision together."""
        current = self._store.read(_BATCH, batch_id)
        if current is None:
            raise BrewNotStartedError(batch_id)
        batch = self._loader.batch_payload(current.payload)
        self._started_brew(batch)
        return StoredDocument(batch, current.revision)

    def fermentation_target(
        self,
        batch_id: str,
        transfer_id: str,
        *,
        confirmed: tuple[str, str, float | None] | None = None,
        reserve: bool = True,
    ) -> tuple[StartedBrew, FermentationAnchor, FactualIbu | None]:
        """Read an anchor, reserve its identity or record its confirmed flow result."""
        transaction = (
            self._store.transaction
            if reserve or confirmed
            else self._store.read_transaction
        )
        with transaction():
            document = self.read(batch_id)
            batch = document.payload
            brew = self._started_brew(batch)
            transfer = next(
                (row for row in fermentation_anchors(brew) if row["id"] == transfer_id),
                None,
            )
            if transfer is None or not transfer.get("name"):
                raise ValueError("A named fermentation anchor is required")
            if (
                "fermentation_device_id" in transfer
                or "fermentation_entry_id" in transfer
            ):
                return brew, transfer, batch.get("factual_ibu")
            identity = transfer.get("fermentation_batch_id")
            if confirmed is None and (identity is not None or not reserve):
                return brew, transfer, batch.get("factual_ibu")
            if confirmed is not None and confirmed[0] != identity:
                raise ValueError("Fermentation identity changed")
            updated = transfer.copy()
            if confirmed is None:
                updated["fermentation_batch_id"] = str(uuid4())
            else:
                _, entry_id, initial_start = confirmed
                updated["fermentation_entry_id"] = entry_id
                updated["fermentation_initial_start"] = initial_start
            self._save(
                batch,
                brew,
                [
                    updated if entry["id"] == transfer_id else entry
                    for entry in brew["journal"]
                ],
                document.revision,
                fermentation_link_only=True,
            )
            return brew, updated, batch.get("factual_ibu")

    @contextmanager
    def command_input(self, batch_id: str) -> Iterator[StoredDocument[Batch]]:
        """Read the input used for both command preparation and mutation."""
        current = self.read(batch_id)
        self._command_input = (batch_id, current)
        self._input_used = False
        try:
            yield current
        finally:
            self._command_input = None

    def _executor(
        self, brew: StartedBrew
    ) -> ProcessExecutor[Batch, Mapping[str, object], Mapping[str, object]]:
        # Offer the optional fact alongside top-up, including on saved process graphs.
        process = deepcopy(brew["process"])
        for stage in process["stages"]:
            commands = stage.get("commands")
            if commands and any(
                command.get("type") == "top_up_water" for command in commands
            ):
                commands.append(
                    {
                        "name": "add_gravity_ingredient",
                        "type": "gravity_ingredient",
                        "on_stage_exit": "allow",
                    }
                )
        return ProcessExecutor(process, self._handlers)

    def commands(
        self, batch: Batch, *, observed_at: datetime
    ) -> tuple[CommandAvailability, ...]:
        """Inspect the same batch used for the rest of the projection."""
        brew = self._started_brew(batch)
        state = restore_stage(brew)
        executor = self._executor(brew)
        return executor.inspect_commands(
            state,
            project_started_batch(batch, brew),
            observed_at=observed_at,
            facts=build_brew_context(batch),
            confirmed=confirmed_operations(brew, state.stage),
        )

    def historical_commands(
        self, batch: Batch, state: StageState, *, occurred_at: datetime
    ) -> list[AvailableAction]:
        """Offer missing facts independently of current-stage prerequisites."""
        brew = self._started_brew(batch)
        executor = self._executor(brew)
        confirmed = confirmed_operations(brew, state.stage)
        commands: list[AvailableAction] = []
        for action in executor.historical_actions(
            state, facts=build_brew_context(batch)
        ):
            kind, name = action["type"], action["name"]
            parameters: Mapping[str, object] | None
            if kind == "confirm_operation":
                parameters = None if name in confirmed else {}
            else:
                parameters = historical_parameters(
                    action,
                    state,
                    project_started_batch(batch, brew),
                    self._handlers[kind],
                    occurred_at=occurred_at,
                )
            if parameters is not None:
                commands.append(AvailableAction(name, kind, parameters))
        if state.stage in {"completed", "cancelled"}:
            commands.append(AvailableAction("add_note", "note", {}))
        return commands

    def measurement_checkpoints(
        self, batch: Batch, state: StageState, metric: str
    ) -> tuple[str | None, ...]:
        """Read applicable checkpoints for a correction on its original stage."""
        brew = self._started_brew(batch)
        executor = self._executor(brew)
        return tuple(
            action["parameters"].get("checkpoint")
            for action in executor.historical_actions(
                state, facts=build_brew_context(batch)
            )
            if action["type"] == "measurement"
            and (
                action["parameters"]["metric"] == metric
                or (
                    metric == "volume"
                    and action["parameters"]["metric"] == "wort_observation"
                )
            )
        )

    def execute(
        self,
        batch_id: str,
        name: str,
        payload: Mapping[str, object],
        *,
        expected_revision: int,
        occurred_at: datetime,
        confirm_skips: bool = False,
    ) -> StoredDocument[Batch]:
        """Accept one command at the expected revision and persist its result."""
        batch, brew = self._read_for_update(batch_id, expected_revision)

        state = restore_stage(brew)
        executor = self._executor(brew)
        composition = None
        if name == "finish_water" and brew["recipe"]["beerjson"]["type"] == "soda":
            composition = payload.get("water_composition", "unknown")
            if payload.keys() - {"water_composition"} or composition not in (
                "pure_ro",
                "modified",
                "unknown",
            ):
                raise ValueError("Invalid finished water composition")
            payload = {}
        execution = executor.execute(
            state,
            deepcopy(project_started_batch(batch, brew)),
            name,
            payload,
            occurred_at=occurred_at,
            facts=build_brew_context(batch),
            confirmed=confirmed_operations(brew, state.stage),
            confirm_skips=confirm_skips,
        )
        fields = execution.action_result
        if execution.confirmed_action is not None:
            fields = {
                "type": "operation_completed",
                "action": execution.confirmed_action,
            }
        elif fields is None:
            fields = {"type": "transition", "to": execution.state.stage}
            if composition is not None:
                fields["water_composition"] = composition
        elif fields.get("type") == "transition" or (
            fields.get("type") == "operation_completed"
            and name
            not in {
                "confirm_og_basis",
                "clarify_steeping",
                "record_steeping",
                "register_portion",
            }
        ):
            raise ValueError("A handler cannot produce a transition or confirmation")

        if fields.get("type") == "transfer_yeast":
            entry_id = cast("str", fields["entry_id"])
            journal: list[Mapping[str, object]] = list(brew["journal"])
            index = self._entry_index(journal, entry_id)
            anchor = corrected_entry(
                journal[index],
                {
                    "yeast_index": fields["yeast_index"],
                    "yeast_occurred_at": fields.get("yeast_occurred_at"),
                },
                occurred_at=None,
            )
            journal[index] = (
                {**anchor, "yeast_after_entry_id": journal[-1]["id"]}
                if fields["yeast_index"] is not None
                and anchor.get("portion_id") is not None
                else anchor
            )
            validate_timeline(brew, journal, observed_at=occurred_at)
            return self._save(batch, brew, journal, expected_revision)

        entry = {
            **fields,
            "id": str(uuid4()),
            "stage": state.stage,
            "occurred_at": occurred_at.isoformat(),
        }
        if (
            entry["type"] in {"transfer", "fermenter_preparation"}
            and entry.get("portion_id") is not None
            and "yeast_occurred_at" in entry
        ):
            entry["yeast_at_recording"] = True
        journal = [*brew["journal"], entry]
        if fields.get("type") == "transition" and fields.get("to") == "cooling":
            cooling_stage = next(
                stage
                for stage in brew["process"]["stages"]
                if stage["name"] == "cooling"
            )
            if (
                temperature := cooling_stage.get("default_start_temperature")
            ) is not None:
                journal.append(
                    {
                        "id": str(uuid4()),
                        "stage": "cooling",
                        "occurred_at": occurred_at.isoformat(),
                        "type": "measurement",
                        "metric": "temperature",
                        "automatic": True,
                        "value": temperature,
                    }
                )
        return self._save(batch, brew, journal, expected_revision)

    def correct_entry(
        self,
        batch_id: str,
        entry_id: str,
        changes: Mapping[str, object],
        *,
        expected_revision: int,
        observed_at: datetime,
        occurred_at: datetime | None = None,
    ) -> StoredDocument[Batch]:
        """Replace editable fields while keeping the entry in acceptance order."""

        def correction(
            batch: Batch, brew: StartedBrew, journal: list[Mapping[str, object]]
        ) -> None:
            index = self._entry_index(journal, entry_id)
            previous = journal[index]
            if "portion_id" in changes:
                identity = require_portion(changes["portion_id"], portion_labels(brew))
                if previous["type"] in {"transfer", "fermenter_preparation"} and any(
                    row["id"] != entry_id
                    and row["type"] in {"transfer", "fermenter_preparation"}
                    and row.get("portion_id") == identity
                    for row in journal
                ):
                    raise ValueError("This portion already has a fermenter record")
            entry = corrected_entry(
                previous,
                changes,
                occurred_at=occurred_at,
                planned_dose=recipe_dose(project_brew(batch, brew), previous),
            )
            if (
                entry["type"] == "ingredient_added"
                and entry.get("ingredient_kind") == "fermentable"
                and brew["recipe"]["beerjson"]["type"] == "soda"
                and cast("Mapping[str, object]", entry["amount"])["value"] == 0
            ):
                raise ValueError("A confirmed soda juice dose must be positive")
            if "portion_id" in changes:
                entry.pop("portion", None)
            if previous.get("automatic") and temperature_c(
                cast("TemperatureType", entry["value"])
            ) != temperature_c(cast("TemperatureType", previous["value"])):
                entry.pop("automatic", None)
            if uses_portion_ids(brew):
                _check_residual_correction(previous, entry, changes)
            if entry["type"] in {"measurement", "sample"}:
                executor = self._executor(brew)
                executor.validate_measurement_context(
                    entry, facts=build_brew_context(batch)
                )
            if uses_portion_ids(brew):
                _mark_corrected_pitch_order(previous, entry)
            journal[index] = entry
            if entry != previous:
                self._forget_yeast_marker(journal, entry_id)
            if (
                previous.get("instrument") != entry.get("instrument")
                or previous.get("checkpoint") != entry.get("checkpoint")
                or previous.get("portion_id") != entry.get("portion_id")
            ):
                self._unlink_sample(journal, entry_id)

        return self._correct(batch_id, expected_revision, observed_at, correction)

    def delete_entry(
        self,
        batch_id: str,
        entry_id: str,
        *,
        expected_revision: int,
        observed_at: datetime,
    ) -> StoredDocument[Batch]:
        """Remove an erroneous fact, preserving accepted transitions."""

        def deletion(
            batch: Batch, brew: StartedBrew, journal: list[Mapping[str, object]]
        ) -> None:
            index = self._entry_index(journal, entry_id)
            if journal[index]["type"] == "transition":
                raise ValueError("An accepted transition cannot be deleted")
            if any(row.get("portion_id") == entry_id for row in journal):
                raise ValueError("This portion is still referenced in the journal")
            del journal[index]
            self._forget_yeast_marker(journal, entry_id)
            self._unlink_sample(journal, entry_id)

        return self._correct(batch_id, expected_revision, observed_at, deletion)

    def add_historical(
        self,
        batch_id: str,
        stage: str,
        name: str,
        payload: Mapping[str, object],
        *,
        expected_revision: int,
        occurred_at: datetime,
        observed_at: datetime,
        text: str | None = None,
    ) -> StoredDocument[Batch]:
        """Append a missing action at its factual moment on a visited stage."""

        def addition(
            batch: Batch, brew: StartedBrew, journal: list[Mapping[str, object]]
        ) -> None:
            intervals = stage_intervals(brew, journal, observed_at=observed_at)
            state = historical_stage(intervals, stage, occurred_at)
            fields = self._historical_fields(
                batch, brew, state, name, payload, occurred_at
            )
            if text is not None and fields["type"] == "note":
                raise ValueError("A note already has its own text")
            entry = {
                **fields,
                "id": str(uuid4()),
                "stage": stage,
                "occurred_at": occurred_at.isoformat(),
            }
            if text is not None:
                entry["text"] = text
            validate_note(entry)
            if uses_portion_ids(brew) and affects_pitch_composition(entry):
                entry["pitch_order_uncertain"] = True
            journal.append(entry)

        return self._correct(batch_id, expected_revision, observed_at, addition)

    def _historical_fields(
        self,
        batch: Batch,
        brew: StartedBrew,
        state: StageState,
        name: str,
        payload: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        if name == "add_note" and state.stage in {"completed", "cancelled"}:
            return note_fields(payload)
        executor = self._executor(brew)
        action = executor.historical_action(
            state, name, facts=build_brew_context(batch)
        )
        if action["type"] == "confirm_operation":
            if payload or name in confirmed_operations(brew, state.stage):
                raise CommandUnavailable(f"Confirmation {name!r} is unavailable")
            return {"type": "operation_completed", "action": name}
        fields = historical_action_fields(
            action,
            state,
            deepcopy(project_started_batch(batch, brew)),
            payload,
            self._handlers[action["type"]],
            occurred_at=occurred_at.astimezone(UTC),
        )
        if fields.get("type") == "transition" or (
            fields.get("type") == "operation_completed"
            and name
            not in {
                "confirm_og_basis",
                "clarify_steeping",
                "record_steeping",
                "register_portion",
            }
        ):
            raise ValueError("A handler cannot produce a transition or confirmation")
        return fields

    @staticmethod
    def _entry_index(journal: list[Mapping[str, object]], entry_id: str) -> int:
        for index, entry in enumerate(journal):
            if entry["id"] == entry_id:
                return index
        raise ValueError(f"Unknown journal entry {entry_id!r}")

    @staticmethod
    def _forget_yeast_marker(
        journal: list[Mapping[str, object]], entry_id: str
    ) -> None:
        for index, entry in enumerate(journal):
            if entry.get("yeast_after_entry_id") == entry_id:
                journal[index] = {
                    key: value
                    for key, value in entry.items()
                    if key != "yeast_after_entry_id"
                }

    @staticmethod
    def _unlink_sample(journal: list[Mapping[str, object]], entry_id: str) -> None:
        for index, entry in enumerate(journal):
            if "paired_with" in entry and (
                entry["id"] == entry_id or entry["paired_with"] == entry_id
            ):
                updated = dict(entry)
                del updated["paired_with"]
                journal[index] = updated

    def _correct(
        self,
        batch_id: str,
        expected_revision: int,
        observed_at: datetime,
        change: Callable[[Batch, StartedBrew, list[Mapping[str, object]]], None],
    ) -> StoredDocument[Batch]:
        batch, brew = self._read_for_update(batch_id, expected_revision)
        journal: list[Mapping[str, object]] = list(brew["journal"])
        change(batch, brew, journal)
        validate_timeline(brew, journal, observed_at=observed_at)
        return self._save(
            batch, brew, journal, expected_revision, preserve_transitions=True
        )

    def _validate_accepted_exits(self, batch: Batch, brew: StartedBrew) -> None:
        executor = self._executor(brew)
        state = executor.initial_state(
            datetime.fromisoformat(brew["started_at"].upper())
        )
        facts = build_brew_context(batch)
        visited: set[str] = set()
        for entry in brew["journal"]:
            if entry["type"] != "transition":
                continue

            # Corrections can append facts for an earlier stage after its transition.
            visited.add(state.stage)
            past_brew: StartedBrew = {
                **brew,
                "journal": [
                    fact
                    for fact in brew["journal"]
                    if fact["stage"] in visited and fact["id"] != entry["id"]
                ],
            }
            past_batch: Batch = {**batch, "brew": project_brew(batch, past_brew)}
            executor.require_stage_exit(
                state,
                past_batch,
                target=entry["to"],
                facts=facts,
                confirmed=confirmed_operations(past_brew, state.stage),
            )
            state = StageState(
                entry["to"], datetime.fromisoformat(entry["occurred_at"].upper())
            )

    def _read_for_update(
        self, batch_id: str, expected_revision: int
    ) -> tuple[Batch, StartedBrew]:
        if self._command_input is not None:
            input_id, checked = self._command_input
            if self._input_used:
                raise RuntimeError("The prepared journal command has already run")
            self._input_used = True
            if (input_id, checked.revision) == (batch_id, expected_revision):
                return checked.payload, self._started_brew(checked.payload)
        current = self._store.read(_BATCH, batch_id)
        if current is None or current.revision != expected_revision:
            raise RevisionConflictError(expected_revision, current)
        batch = self._loader.batch_payload(current.payload)
        return batch, self._started_brew(batch)

    def _save(
        self,
        batch: Batch,
        brew: StartedBrew,
        journal: list[Mapping[str, object]],
        expected_revision: int,
        *,
        preserve_transitions: bool = False,
        fermentation_link_only: bool = False,
    ) -> StoredDocument[Batch]:
        updated = self._loader.batch_payload(
            {**batch, "brew": {**brew, "journal": journal}}
        )
        if fermentation_link_only:
            # The fermentation reservation already holds a write transaction.
            return self._replace(updated, expected_revision)
        candidate = self._started_brew(updated)
        for index, entry in enumerate(candidate["journal"]):
            if entry["type"] == "gravity_ingredient_added":
                validate_gravity_ingredient(candidate, entry, journal_index=index)
        if preserve_transitions:
            self._validate_accepted_exits(updated, candidate)
        factual = completed_ibu_update(updated, brew, candidate)
        if factual is not None:
            updated = self._loader.batch_payload({**updated, "factual_ibu": factual})
        return self._commit(updated, expected_revision)

    def set_hop_correction(
        self,
        batch_id: str,
        *,
        expected_revision: int,
        correction: HopCorrection | None,
        verify: Callable[[], None] | None = None,
    ) -> StoredDocument[Batch]:
        """Replace only the last accepted correction at the current revision."""
        with self._store.transaction():
            batch, brew = self._read_for_update(batch_id, expected_revision)
            updated = batch.copy()
            if correction is None:
                if updated.pop("hop_correction", None) is None:
                    raise CommandUnavailable("no_hop_correction")
            else:
                updated["hop_correction"] = correction
            validated = self._loader.batch_payload(updated)
            require_refinement_window(brew, datetime.now(UTC))
            if verify is not None:
                verify()
            return self._replace(validated, expected_revision)

    def calculate_factual_ibu(
        self, batch_id: str, *, expected_revision: int
    ) -> StoredDocument[Batch]:
        """Run the explicit first calculation or retry for a completed batch."""
        batch, brew = self._read_for_update(batch_id, expected_revision)
        previous = batch.get("factual_ibu")
        if restore_stage(brew).stage != "completed":
            raise CommandUnavailable("brew_not_completed")
        if previous is not None and previous["status"] != "retryable":
            raise CommandUnavailable(previous.get("reason", "already_calculated"))

        factual = calculate_factual_ibu(batch, brew, explicit=True)
        updated = self._loader.batch_payload({**batch, "factual_ibu": factual})
        return self._commit(updated, expected_revision)

    def _commit(self, updated: Batch, expected_revision: int) -> StoredDocument[Batch]:
        with self._store.transaction():
            return self._replace(updated, expected_revision)

    def _replace(self, updated: Batch, expected_revision: int) -> StoredDocument[Batch]:
        revision = self._store.replace(
            _BATCH,
            updated["id"],
            updated,
            summary=batch_summary(updated),
            expected_revision=expected_revision,
        )
        document = StoredDocument(updated, revision)
        if self._prepare_result is not None:
            self._prepare_result(document)
        return document


def _check_residual_correction(
    previous: Mapping[str, object],
    entry: Mapping[str, object],
    changes: Mapping[str, object],
) -> None:
    if is_kettle_residual(previous) != is_kettle_residual(entry):
        raise ValueError(
            "Record kettle residual and portion volume as separate measurements"
        )
    if is_kettle_residual(entry) and "portion_id" in changes:
        raise ValueError("A kettle residual cannot belong to a portion")


def _mark_corrected_pitch_order(
    previous: Mapping[str, object], entry: dict[str, object]
) -> None:
    if affects_pitch_composition(entry) and (
        previous.get("portion_id") != entry.get("portion_id")
        or datetime.fromisoformat(cast("str", previous["occurred_at"]))
        != datetime.fromisoformat(cast("str", entry["occurred_at"]))
    ):
        entry["pitch_order_uncertain"] = True
