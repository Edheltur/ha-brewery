"""Import and retrieve recipes in the brewery catalog."""

from sys import float_info
from typing import TYPE_CHECKING
from uuid import uuid4

from ..domain.quantities import is_mass  # noqa: TID252
from ..domain.storage.sqlite import (  # noqa: TID252
    RevisionConflictError,
    StorageFormatError,
    StoredDocument,
)
from .beerjson_import import import_recipe
from .catalog_projection import batch_summary, recipe_summary
from .schema_loader import DocumentValidationError

if TYPE_CHECKING:
    from collections.abc import Iterator

    from ..domain.storage.sqlite import DocumentStore  # noqa: TID252
    from ..models.generated.batch import Batch  # noqa: TID252
    from ..models.generated.recipe import Recipe, RecipeType, TargetIons  # noqa: TID252
    from .schema_loader import DocumentLoader

_RECIPE = "recipe"


def _indexed_grains(recipe: Recipe) -> list[tuple[int, bool, object]]:
    return [
        (
            index,
            is_mass(ingredient["amount"]),
            {
                key: value
                for key, value in ingredient.items()
                if key not in {"amount", "color"}
            },
        )
        for index, ingredient in enumerate(
            recipe["beerjson"]["ingredients"]["fermentable_additions"]
        )
        if ingredient["type"] == "grain"
    ]


class RecipeNotFoundError(ValueError):
    """The linked catalog recipe does not exist."""


class RecipeInUseError(ValueError):
    """A planned brew still links to the recipe."""


class RecipeCatalog:
    """Run catalog operations on a worker-local document store."""

    def __init__(self, store: DocumentStore, loader: DocumentLoader) -> None:
        self._store = store
        self._loader = loader

    def import_new(self, document: str, position: int) -> StoredDocument[Recipe]:
        """Save the selected recipe under a new catalog ID."""
        beerjson = import_recipe(document, position, loader=self._loader)
        with self._store.transaction():
            return self.insert_new(beerjson)

    def insert_new(
        self, beerjson: RecipeType, *, target_ions: TargetIons | None = None
    ) -> StoredDocument[Recipe]:
        """Validate and insert a recipe within the caller's transaction."""
        recipe_id = str(uuid4())
        payload: dict[str, object] = {"id": recipe_id, "beerjson": beerjson}
        if target_ions is not None:
            payload["target_ions"] = target_ions
        recipe = self._loader.recipe_payload(payload)
        self._store.insert(_RECIPE, recipe_id, recipe, summary=recipe_summary(recipe))
        return StoredDocument(recipe, revision=1)

    def reimport(
        self,
        recipe_id: str,
        document: str,
        position: int,
        *,
        expected_revision: int,
    ) -> StoredDocument[Recipe]:
        """Replace only the BeerJSON of an existing recipe at the given revision."""
        beerjson = import_recipe(document, position, loader=self._loader)
        with self._store.transaction():
            current = self._store.read(_RECIPE, recipe_id)
            if current is None or current.revision != expected_revision:
                raise RevisionConflictError(expected_revision, current)

            recipe = self._stored_recipe({**current.payload, "beerjson": beerjson})
            if _indexed_grains(self._stored_recipe(current.payload)) != _indexed_grains(
                recipe
            ):
                self._invalidate_milling_choices(recipe_id)
            revision = self._store.replace(
                _RECIPE,
                recipe_id,
                recipe,
                summary=recipe_summary(recipe),
                expected_revision=expected_revision,
            )
        return StoredDocument(recipe, revision)

    def set_water_targets(
        self, recipe_id: str, values: dict[str, object], *, expected_revision: int
    ) -> StoredDocument[Recipe]:
        """Replace the local targets at the revision the brewer edited."""
        with self._store.transaction():
            current = self._store.read(_RECIPE, recipe_id)
            if current is None or current.revision != expected_revision:
                raise RevisionConflictError(expected_revision, current)

            payload = {**current.payload}
            if values:
                payload["target_ions"] = {"unit": "mg/l", "values": values}
            else:
                payload.pop("target_ions", None)
            recipe = self._loader.recipe_payload(payload)
            for ion, value in values.items():
                if isinstance(value, (int, float)) and not 0 <= value <= float_info.max:
                    raise DocumentValidationError(
                        f"$.target_ions.values.{ion}", "Expected a finite concentration"
                    )
            revision = self._store.replace(
                _RECIPE,
                recipe_id,
                recipe,
                summary=recipe_summary(recipe),
                expected_revision=expected_revision,
            )
        return StoredDocument(recipe, revision)

    def delete(self, recipe_id: str, *, expected_revision: int) -> None:
        """Delete a recipe only when no planned brew links to it."""
        with self._store.transaction():
            if next(self._planned_batches(recipe_id), None) is not None:
                raise RecipeInUseError(recipe_id)
            self._store.delete(_RECIPE, recipe_id, expected_revision=expected_revision)

    def read(self, recipe_id: str) -> StoredDocument[Recipe] | None:
        """Read a recipe and its revision by catalog ID."""
        document = self._store.read(_RECIPE, recipe_id)
        return self._decode(document) if document is not None else None

    def list(self) -> list[StoredDocument[Recipe]]:
        """List recipes and their revisions in catalog ID order."""
        return [
            self._decode(document) for document in self._store.list_documents(_RECIPE)
        ]

    def _planned_batches(self, recipe_id: str) -> Iterator[StoredDocument[Batch]]:
        for document in self._store.list_documents("batch"):
            batch = self._loader.batch_payload(document.payload)
            brew = batch["brew"]
            if "recipe_id" in brew and brew["recipe_id"] == recipe_id:
                yield StoredDocument(batch, document.revision)

    def _invalidate_milling_choices(self, recipe_id: str) -> None:
        for document in self._planned_batches(recipe_id):
            batch = document.payload
            clarifications = batch.get("clarifications")
            if clarifications is not None and "milling_indices" in clarifications:
                del clarifications["milling_indices"]
                clarifications["milling_selection_outdated"] = True
                batch = self._loader.batch_payload(batch)
                self._store.replace(
                    "batch",
                    batch["id"],
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=document.revision,
                )

    def _decode(
        self, document: StoredDocument[dict[str, object]]
    ) -> StoredDocument[Recipe]:
        return StoredDocument(self._stored_recipe(document.payload), document.revision)

    def _stored_recipe(self, payload: dict[str, object]) -> Recipe:
        try:
            return self._loader.recipe_payload(payload)
        except DocumentValidationError as error:
            raise StorageFormatError(f"Invalid stored recipe: {error}") from error
