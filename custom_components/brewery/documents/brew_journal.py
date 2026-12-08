"""Execute a brew command and append its journal entry in one transaction."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from copy import deepcopy
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from uuid import uuid4

from ..domain.calculations.brew_context import build_brew_context
from ..domain.efsm import ProcessExecutor
from ..domain.efsm.boil_conditions import BoilConditionsHandler
from ..domain.efsm.ingredient_addition import AcidAdditionHandler, RecipeAdditionHandler
from ..domain.efsm.journal import confirmed_operations, restore_stage
from ..domain.efsm.measurement import MeasurementHandler
from ..domain.efsm.sparge import SpargeWaterHandler
from ..domain.efsm.top_up import TopUpWaterHandler
from ..domain.efsm.transfer import TransferHandler
from ..domain.storage.sqlite import RevisionConflictError, StoredDocument
from .instruments import instrument_profiles, select_instrument

if TYPE_CHECKING:
    from collections.abc import Mapping

    from ..domain.efsm import ActionHandler, CommandAvailability
    from ..domain.storage.sqlite import DocumentStore
    from ..models.generated.batch import Batch
    from ..models.generated.brew import StartedBrew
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
    ) -> None:
        self._store = store
        self._loader = loader
        self._handlers: dict[
            str, ActionHandler[Batch, Mapping[str, object], Mapping[str, object]]
        ] = {
            "acid_addition": AcidAdditionHandler(),
            "boil_conditions": BoilConditionsHandler(),
            "recipe_addition": RecipeAdditionHandler(),
            "measurement": MeasurementHandler(
                lambda: instrument_profiles(self._loader)
            ),
            "portioned_addition": SpargeWaterHandler(),
            "top_up_water": TopUpWaterHandler(),
            "transfer": TransferHandler(),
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
        current = self._store.read(_BATCH, batch_id)
        if current is None:
            raise BrewNotStartedError(batch_id)
        batch = self._loader.batch_payload(current.payload)
        brew = self._started_brew(batch)
        state = restore_stage(brew)
        executor = ProcessExecutor(brew["process"], self._handlers)
        commands = executor.inspect_commands(
            state,
            batch,
            observed_at=observed_at,
            facts=build_brew_context(batch),
            confirmed=confirmed_operations(brew, state.stage),
        )
        return StoredDocument(commands, current.revision)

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
        with self._store.transaction():
            current = self._store.read(_BATCH, batch_id)
            if current is None or current.revision != expected_revision:
                raise RevisionConflictError(expected_revision, current)

            batch = self._loader.batch_payload(current.payload)
            brew = self._started_brew(batch)

            state = restore_stage(brew)
            executor = ProcessExecutor(brew["process"], self._handlers)
            execution = executor.execute(
                state,
                deepcopy(batch),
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
            elif fields.get("type") in ("transition", "operation_completed"):
                raise ValueError(
                    "A handler cannot produce a transition or confirmation"
                )

            entry = {
                **fields,
                "id": str(uuid4()),
                "stage": state.stage,
                "occurred_at": occurred_at.isoformat(),
            }
            profiles = brew["instruments"]
            if (
                fields.get("type") == "measurement"
                and fields.get("metric") == "density"
            ):
                instrument = fields.get("instrument")
                if not isinstance(instrument, str):
                    raise ValueError("Expected an instrument name")
                if all(profile["name"] != instrument for profile in profiles):
                    profiles = [*profiles, select_instrument(self._loader, instrument)]
            updated = self._loader.batch_payload(
                {
                    **batch,
                    "brew": {
                        **brew,
                        "instruments": profiles,
                        "journal": [*brew["journal"], entry],
                    },
                }
            )
            stored = self._store.update(
                _BATCH, batch_id, updated, expected_revision=expected_revision
            )
        return StoredDocument(updated, stored.revision)
