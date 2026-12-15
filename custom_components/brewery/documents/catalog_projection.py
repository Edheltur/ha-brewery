"""Build and validate compact SQLite projections for the catalog."""

from typing import TYPE_CHECKING, Literal, NotRequired, cast

from jsonschema import FormatChecker  # type: ignore[import-untyped]
from typing_extensions import TypedDict

from ..domain.efsm.journal import restore_stage  # noqa: TID252
from ..domain.efsm.transfer import transfers  # noqa: TID252
from ..domain.storage.sqlite import StorageFormatError  # noqa: TID252
from .schema_loader import is_document_name

if TYPE_CHECKING:
    from ..domain.storage.sqlite import DocumentStore  # noqa: TID252
    from ..models.generated.batch import Batch  # noqa: TID252
    from ..models.generated.recipe import Recipe  # noqa: TID252

type TerminalStage = Literal["completed", "cancelled"]
_TERMINAL = frozenset({"completed", "cancelled"})
_DATES = FormatChecker(formats=("date-time",))


class RecipeSummary(TypedDict, closed=True):
    """Original recipe labels stored in the projection."""

    name: str
    style: NotRequired[str]


class PlannedSummary(TypedDict, closed=True):
    """A plan linked to a live recipe."""

    recipe_id: str
    planned_at: str
    status: Literal["planned"]


class TransferSummary(TypedDict, closed=True):
    """Transfer identity and stable external link for catalog display."""

    id: str
    name: NotRequired[str]
    fermentation_batch_id: NotRequired[str]
    fermentation_entry_id: NotRequired[str]
    fermentation_device_id: NotRequired[str]


class StartedSummary(TypedDict, closed=True):
    """A started brew with its pinned recipe name and current stage."""

    recipe_id: str
    planned_at: str
    status: Literal["active", "completed", "cancelled"]
    started_at: str
    stage: str
    recipe_name: str
    transfers: NotRequired[list[TransferSummary]]


type BatchSummary = PlannedSummary | StartedSummary


def recipe_summary(recipe: Recipe) -> RecipeSummary:
    """Extract the original catalog labels."""
    beerjson = recipe["beerjson"]
    result: RecipeSummary = {"name": beerjson["name"]}
    if "style" in beerjson:
        result["style"] = beerjson["style"]["name"]
    return result


def batch_summary(batch: Batch) -> BatchSummary:
    """Use the accepted transition order and the pinned recipe."""
    brew = batch["brew"]
    if "recipe_id" in brew:
        return {
            "recipe_id": brew["recipe_id"],
            "planned_at": brew["planned_at"],
            "status": "planned",
        }
    stage = restore_stage(brew).stage
    result: StartedSummary = {
        "recipe_id": brew["recipe"]["id"],
        "planned_at": brew["planned_at"],
        "started_at": brew["started_at"],
        "recipe_name": brew["recipe"]["beerjson"]["name"],
        "status": _started_status(stage),
        "stage": stage,
    }
    if rows := transfers(brew):
        keys = {
            "id",
            "name",
            "fermentation_batch_id",
            "fermentation_entry_id",
            "fermentation_device_id",
        }
        result["transfers"] = [
            cast(
                "TransferSummary",
                {key: value for key, value in row.items() if key in keys},
            )
            for row in rows
        ]
    return result


def _started_status(stage: str) -> Literal["active", "completed", "cancelled"]:
    return cast("TerminalStage", stage) if stage in _TERMINAL else "active"


def recipe_summaries(store: DocumentStore) -> dict[str, tuple[int, RecipeSummary]]:
    """Read recipe projections in catalog order."""
    recipes = {}
    for recipe_id, revision, summary in store.list_summaries("recipe"):
        match summary:
            case {"name": str(), **optional} if not optional:
                pass
            case {"name": str(), "style": str(), **extra} if not extra:
                pass
            case _:
                raise StorageFormatError(f"Invalid recipe summary for {recipe_id!r}")
        recipes[recipe_id] = revision, cast("RecipeSummary", summary)
    return recipes


def batch_summaries(
    store: DocumentStore,
) -> list[tuple[str, int, BatchSummary, str]]:
    """Resolve planned recipe names from the same SQLite snapshot."""
    with store.read_transaction():
        batches = [
            (batch_id, revision, _read_batch_summary(batch_id, summary))
            for batch_id, revision, summary in store.list_summaries("batch")
        ]
        recipes = (
            recipe_summaries(store)
            if any(summary["status"] == "planned" for _, _, summary in batches)
            else {}
        )
    result = []
    for batch_id, revision, summary in batches:
        if summary["status"] == "planned":
            recipe_id = summary["recipe_id"]
            if recipe_id not in recipes:
                raise StorageFormatError(
                    f"Batch summary for {batch_id!r} references missing recipe {recipe_id!r}"
                )
            name = recipes[recipe_id][1]["name"]
        else:
            name = summary["recipe_name"]
        result.append((batch_id, revision, summary, name))
    return result


def _read_batch_summary(batch_id: str, summary: object) -> BatchSummary:
    match summary:
        case {
            "recipe_id": str(recipe_id),
            "planned_at": str(planned),
            "status": "planned",
            **extra,
        } if recipe_id and not extra and _DATES.conforms(planned, "date-time"):
            return cast("PlannedSummary", summary)
        case {
            "recipe_id": str(recipe_id),
            "planned_at": str(planned),
            "status": str(status),
            "started_at": str(started),
            "stage": str(stage),
            "recipe_name": str(),
            **extra,
        } if (
            recipe_id
            and is_document_name(stage)
            and extra.keys() <= {"transfers"}
            and _valid_transfers(extra.get("transfers", []))
            and status == _started_status(stage)
            and _DATES.conforms(planned, "date-time")
            and _DATES.conforms(started, "date-time")
        ):
            return cast("StartedSummary", summary)
        case _:
            raise StorageFormatError(f"Invalid batch summary for {batch_id!r}")


def _valid_transfers(rows: object) -> bool:
    keys = {
        "id",
        "name",
        "fermentation_batch_id",
        "fermentation_entry_id",
        "fermentation_device_id",
    }
    return isinstance(rows, list) and all(
        isinstance(row, dict)
        and "id" in row
        and row.keys() <= keys
        and all(isinstance(value, str) and value for value in row.values())
        for row in rows
    )
