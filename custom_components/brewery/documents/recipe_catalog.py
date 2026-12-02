"""Import and retrieve recipes in the brewery catalog."""

from typing import TYPE_CHECKING
from uuid import uuid4

from ..domain.storage.sqlite import RevisionConflictError, StoredDocument  # noqa: TID252
from .beerjson_import import import_recipe

if TYPE_CHECKING:
    from ..domain.models.generated.recipe import Recipe  # noqa: TID252
    from ..domain.storage.sqlite import DocumentStore  # noqa: TID252
    from .schema_loader import DocumentLoader

_RECIPE = "recipe"


class RecipeCatalog:
    """Run catalog operations on a worker-local document store."""

    def __init__(self, store: DocumentStore, loader: DocumentLoader) -> None:
        self._store = store
        self._loader = loader

    def import_new(self, document: str, position: int) -> StoredDocument:
        """Save the selected recipe under a new catalog ID."""
        beerjson = import_recipe(document, position, loader=self._loader)
        recipe_id = str(uuid4())
        recipe: Recipe = {"id": recipe_id, "beerjson": beerjson}
        payload = dict(recipe)
        with self._store.transaction():
            self._store.insert(_RECIPE, recipe_id, payload)
        return StoredDocument(payload, revision=1)

    def reimport(
        self,
        recipe_id: str,
        document: str,
        position: int,
        *,
        expected_revision: int,
    ) -> StoredDocument:
        """Replace only the BeerJSON of an existing recipe at the given revision."""
        beerjson = import_recipe(document, position, loader=self._loader)
        with self._store.transaction():
            current = self.read(recipe_id)
            if current is None or current.revision != expected_revision:
                raise RevisionConflictError(expected_revision, current)

            updated = self._store.update(
                _RECIPE,
                recipe_id,
                {**current.payload, "beerjson": beerjson},
                expected_revision=expected_revision,
            )
        return updated

    def read(self, recipe_id: str) -> StoredDocument | None:
        """Read a recipe and its revision by catalog ID."""
        return self._store.read(_RECIPE, recipe_id)

    def list(self) -> list[StoredDocument]:
        """List recipes and their revisions in catalog ID order."""
        return self._store.list_documents(_RECIPE)
