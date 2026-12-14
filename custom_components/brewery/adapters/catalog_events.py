"""Publish catalog invalidations for committed changes to visible projections."""

from typing import TYPE_CHECKING, Literal

from homeassistant.helpers.dispatcher import dispatcher_send

from ..domain.storage.sqlite import StorageFormatError  # noqa: TID252
from ..serialization import strict_json  # noqa: TID252

if TYPE_CHECKING:
    from collections.abc import Callable

    from homeassistant.core import HomeAssistant

    from ..domain.storage.sqlite import DocumentStore, SummaryChanges  # noqa: TID252

type Catalog = Literal["recipes", "batches"]
CATALOG_SIGNAL = "brewery_catalog_committed"


def _visible_summary(encoded: str | None) -> object:
    if encoded is None:
        return None
    try:
        return strict_json.loads(encoded)
    except ValueError:
        # A replacement may repair a corrupt projection.
        return encoded


def _plans_use_renamed_recipe(store: DocumentStore, renamed: set[str]) -> bool:
    try:
        for _, _, summary in store.list_summaries("batch"):
            match summary:
                case {"status": "planned", "recipe_id": str(recipe_id)}:
                    if recipe_id in renamed:
                        return True
    except StorageFormatError:
        # Let the list reader surface the storage error without blocking the edit.
        return True
    return False


def prepare_catalog_commit(
    hass: HomeAssistant, store: DocumentStore, changes: SummaryChanges
) -> Callable[[], None] | None:
    """Determine invalidated lists inside the transaction and dispatch after COMMIT."""
    catalogs: set[Catalog] = set()
    renamed: set[str] = set()
    for (kind, document_id), (before, after) in changes.items():
        previous = _visible_summary(before)
        current = _visible_summary(after)
        if previous == current:
            continue
        if kind == "batch":
            catalogs.add("batches")
        elif kind == "recipe":
            catalogs.add("recipes")
            if before is not None and isinstance(current, dict):
                if not isinstance(previous, dict) or previous.get(
                    "name"
                ) != current.get("name"):
                    renamed.add(document_id)

    if (
        "batches" not in catalogs
        and renamed
        and _plans_use_renamed_recipe(store, renamed)
    ):
        catalogs.add("batches")

    if not catalogs:
        return None

    def publish() -> None:
        dispatcher_send(hass, CATALOG_SIGNAL, {"catalogs": sorted(catalogs)})

    return publish
