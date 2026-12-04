"""Persist and maintain planned batches."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from typing import TYPE_CHECKING
from uuid import uuid4

from ..domain.calculations.water_volumes import liters, water_volume_defaults
from ..domain.storage.sqlite import RevisionConflictError, StoredDocument
from .recipe_catalog import RecipeCatalog, RecipeNotFoundError

if TYPE_CHECKING:
    from ..domain.calculations.water_volumes import WaterVolumeDefaults
    from ..domain.storage.sqlite import DocumentStore
    from ..models.generated.batch import Batch, Clarifications, WaterPlan
    from ..models.generated.brew import PlannedBrew
    from ..models.generated.recipe import Recipe
    from .schema_loader import DocumentLoader

_BATCH = "batch"


class BatchStartedError(ValueError):
    """The planned brew has already started."""


def _water_plan(mash: float, sparge: float, reserve: float) -> WaterPlan:
    return {
        "mash_water_volume": liters(mash),
        "sparge_water_volume": liters(sparge),
        "sparge_water_reserve_volume": liters(reserve),
    }


class BatchPlanning:
    """Run planning commands on the worker-local document store."""

    def __init__(self, store: DocumentStore, loader: DocumentLoader) -> None:
        self._store = store
        self._loader = loader
        self._catalog = RecipeCatalog(store, loader)

    def defaults(self, recipe_id: str) -> WaterVolumeDefaults:
        """Read water suggestions for the current recipe."""
        return water_volume_defaults(self._recipe(recipe_id))

    def create(
        self,
        recipe_id: str,
        planned_at: str,
        *,
        mash_water_volume: float,
        sparge_water_volume: float,
        sparge_water_reserve_volume: float,
        clarifications: Clarifications | None = None,
        expected_recipe_revision: int | None = None,
    ) -> StoredDocument[Batch]:
        """Schedule one brew with three explicitly supplied volumes."""
        batch_id = str(uuid4())
        batch = self._loader.batch_payload(
            {
                "id": batch_id,
                "brew": {
                    "recipe_id": recipe_id,
                    "planned_at": planned_at,
                    "journal": [],
                },
                "clarifications": dict(clarifications or {}),
                "water_plan": _water_plan(
                    mash_water_volume, sparge_water_volume, sparge_water_reserve_volume
                ),
            }
        )
        with self._store.transaction():
            current = self._catalog.read(recipe_id)
            if current is None:
                raise RecipeNotFoundError(recipe_id)
            if clarifications is not None and "milling_indices" in clarifications:
                if expected_recipe_revision is None:
                    raise ValueError(
                        "Selecting grain for milling requires a recipe revision"
                    )
                if current.revision != expected_recipe_revision:
                    raise RevisionConflictError(
                        expected_recipe_revision,
                        StoredDocument(dict(current.payload), current.revision),
                    )
            water_volume_defaults(current.payload)
            self._store.insert(_BATCH, batch_id, batch)
        return StoredDocument(batch, revision=1)

    def read(self, batch_id: str) -> StoredDocument[Batch] | None:
        """Read the stored batch and its revision."""
        document = self._store.read(_BATCH, batch_id)
        if document is None:
            return None
        return StoredDocument(
            self._loader.batch_payload(document.payload), document.revision
        )

    def recipe(self, batch: Batch) -> Recipe:
        """Resolve the current recipe before start and the snapshot afterward."""
        brew = batch["brew"]
        return (
            self._recipe(brew["recipe_id"]) if "recipe_id" in brew else brew["recipe"]
        )

    def reschedule(
        self, batch_id: str, planned_at: str, *, expected_revision: int
    ) -> StoredDocument[Batch]:
        """Move the planned brew while preserving preparation."""
        with self._store.transaction():
            batch, brew = self._planned(batch_id, expected_revision)
            brew["planned_at"] = planned_at
            return self._update(batch, expected_revision)

    def update_water_volumes(
        self,
        batch_id: str,
        *,
        expected_revision: int,
        mash_water_volume: float,
        sparge_water_volume: float,
        sparge_water_reserve_volume: float,
    ) -> StoredDocument[Batch]:
        """Replace explicit volumes and invalidate preparation if they changed."""
        plan = _water_plan(
            mash_water_volume, sparge_water_volume, sparge_water_reserve_volume
        )
        with self._store.transaction():
            batch, _ = self._planned(batch_id, expected_revision)
            previous = batch.get("water_plan", {})
            if "salt_additions" in previous and all(
                previous.get(field) == value for field, value in plan.items()
            ):
                plan["salt_additions"] = previous["salt_additions"]
            batch["water_plan"] = plan
            return self._update(batch, expected_revision)

    def change_recipe(
        self, batch_id: str, recipe_id: str, *, expected_revision: int
    ) -> StoredDocument[Batch]:
        """Relink a planned brew to another eligible recipe."""
        with self._store.transaction():
            batch, brew = self._planned(batch_id, expected_revision)
            self.defaults(recipe_id)
            if brew["recipe_id"] != recipe_id:
                brew["recipe_id"] = recipe_id
                if "water_plan" in batch:
                    batch["water_plan"].pop("salt_additions", None)
                if "clarifications" in batch:
                    batch["clarifications"].pop("milling_indices", None)
            return self._update(batch, expected_revision)

    def delete(self, batch_id: str, *, expected_revision: int) -> None:
        """Remove a planned batch before the brew starts."""
        with self._store.transaction():
            self._planned(batch_id, expected_revision)
            self._store.delete(_BATCH, batch_id, expected_revision=expected_revision)

    def _recipe(self, recipe_id: str) -> Recipe:
        document = self._catalog.read(recipe_id)
        if document is None:
            raise RecipeNotFoundError(recipe_id)
        return document.payload

    def _planned(
        self, batch_id: str, expected_revision: int
    ) -> tuple[Batch, PlannedBrew]:
        current = self._store.read(_BATCH, batch_id)
        if current is None or current.revision != expected_revision:
            raise RevisionConflictError(expected_revision, current)
        batch = self._loader.batch_payload(current.payload)
        brew = batch["brew"]
        if "recipe_id" not in brew:
            raise BatchStartedError(batch_id)
        return batch, brew

    def _update(self, batch: Batch, expected_revision: int) -> StoredDocument[Batch]:
        batch = self._loader.batch_payload(batch)
        updated = self._store.update(
            _BATCH, batch["id"], batch, expected_revision=expected_revision
        )
        return StoredDocument(batch, updated.revision)
