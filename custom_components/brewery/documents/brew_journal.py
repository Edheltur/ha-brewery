"""Execute a brew command and append its journal entry in one transaction."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from copy import deepcopy
from typing import TYPE_CHECKING
from uuid import uuid4

from ..domain.efsm import ProcessExecutor
from ..domain.efsm.journal import restore_stage
from ..domain.efsm.measurement import MeasurementHandler
from ..domain.storage.sqlite import RevisionConflictError, StoredDocument

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import datetime

    from ..domain.efsm import ActionHandler
    from ..domain.storage.sqlite import DocumentStore
    from ..models.generated.batch import Batch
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
        self._handlers = {"measurement": MeasurementHandler(), **handlers}

    def execute(
        self,
        batch_id: str,
        name: str,
        payload: Mapping[str, object],
        *,
        expected_revision: int,
        occurred_at: datetime,
    ) -> StoredDocument[Batch]:
        """Accept one command at the expected revision and persist its result."""
        with self._store.transaction():
            current = self._store.read(_BATCH, batch_id)
            if current is None or current.revision != expected_revision:
                raise RevisionConflictError(expected_revision, current)

            batch = self._loader.batch_payload(current.payload)
            brew = batch["brew"]
            if "recipe_id" in brew:
                raise BrewNotStartedError(batch_id)

            state = restore_stage(brew)
            executor = ProcessExecutor(brew["process"], self._handlers)
            execution = executor.execute(
                state, deepcopy(batch), name, payload, occurred_at=occurred_at
            )
            fields = execution.action_result
            if fields is None:
                fields = {"type": "transition", "to": execution.state.stage}
            elif fields.get("type") == "transition":
                raise ValueError("An action cannot produce a stage transition")

            entry = {
                **fields,
                "id": str(uuid4()),
                "stage": state.stage,
                "occurred_at": occurred_at.isoformat(),
            }
            updated = self._loader.batch_payload(
                {**batch, "brew": {**brew, "journal": [*brew["journal"], entry]}}
            )
            stored = self._store.update(
                _BATCH, batch_id, updated, expected_revision=expected_revision
            )
        return StoredDocument(updated, stored.revision)
