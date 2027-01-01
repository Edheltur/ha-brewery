"""Build and validate compact SQLite projections for the catalog."""

from functools import cache
from typing import TYPE_CHECKING, Literal, NotRequired, cast

from jsonschema import Draft202012Validator, FormatChecker  # type: ignore[import-untyped]
from typing_extensions import TypedDict

from ..domain.calculations.recipe_style import bjcp_family  # noqa: TID252
from ..domain.efsm.journal import restored_stage_fact  # noqa: TID252
from ..domain.efsm.transfer import fermentation_anchors  # noqa: TID252
from ..domain.storage.sqlite import StorageFormatError  # noqa: TID252
from .beerjson_import import validate_soda_recipe
from .schema_loader import is_document_name, packaged_loader

if TYPE_CHECKING:
    from ..domain.storage.sqlite import DocumentStore  # noqa: TID252
    from ..models.generated.batch import Batch  # noqa: TID252
    from ..models.generated.recipe import Recipe  # noqa: TID252
    from ..models.generated.recipe_summary import (  # noqa: TID252
        RecipeDrinkFacts,
        RecipeStyleSummary,
        RecipeSummary,
    )

type TerminalStage = Literal["completed", "cancelled"]
_TERMINAL = frozenset({"completed", "cancelled"})
_DATES = FormatChecker(formats=("date-time",))


@cache
def _recipe_summary_validator() -> Draft202012Validator:
    return packaged_loader().recipe_summary_validator()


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
    ended_at: NotRequired[str]
    transfers: NotRequired[list[TransferSummary]]
    fermenter_preparations: NotRequired[list[TransferSummary]]


type BatchSummary = PlannedSummary | StartedSummary


def recipe_drink_facts(recipe: Recipe) -> RecipeDrinkFacts:
    """Extract authored facts from an already validated recipe."""
    beerjson = recipe["beerjson"]
    kind = beerjson["type"]
    facts: RecipeDrinkFacts = {"drink_type": kind}
    if kind == "soda":
        try:
            validate_soda_recipe(beerjson, "$.beerjson")
        except ValueError, OverflowError:
            # Stored soda can predate today's workflow admission rules.
            return facts
        facts["has_juice"] = bool(beerjson["ingredients"]["fermentable_additions"])
    if kind in {"soda", "mead"} and "carbonation" in beerjson:
        facts["authored_carbonated"] = beerjson["carbonation"] > 0
    return facts


def recipe_summary(recipe: Recipe) -> RecipeSummary:
    """Project the original recipe labels and amounts."""
    beerjson = recipe["beerjson"]
    result: RecipeSummary = {
        "name": beerjson["name"],
        "drink": recipe_drink_facts(recipe),
    }
    if "style" in beerjson:
        style = beerjson["style"]
        identity: RecipeStyleSummary = {
            "name": style["name"],
            "style_guide": style["style_guide"],
            "bjcp_family": bjcp_family(beerjson["type"], style["type"]),
        }
        if "category_number" in style:
            identity["category_number"] = style["category_number"]
        if "style_letter" in style:
            identity["style_letter"] = style["style_letter"]
        result["style"] = identity
    if "alcohol_by_volume" in beerjson:
        result["alcohol_by_volume"] = beerjson["alcohol_by_volume"]
    if "ibu_estimate" in beerjson:
        result["ibu"] = beerjson["ibu_estimate"]["value"]
    if "color_estimate" in beerjson:
        result["color_estimate"] = beerjson["color_estimate"]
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
    stage, entered_at = restored_stage_fact(brew)
    result: StartedSummary = {
        "recipe_id": brew["recipe"]["id"],
        "planned_at": brew["planned_at"],
        "started_at": brew["started_at"],
        "recipe_name": brew["recipe"]["beerjson"]["name"],
        "status": _started_status(stage),
        "stage": stage,
    }
    if stage in _TERMINAL:
        result["ended_at"] = entered_at
    keys = {
        "id",
        "name",
        "fermentation_batch_id",
        "fermentation_entry_id",
        "fermentation_device_id",
    }
    for row in fermentation_anchors(brew):
        link = cast(
            "TransferSummary", {key: value for key, value in row.items() if key in keys}
        )
        if row["type"] == "transfer":
            result.setdefault("transfers", []).append(link)
        else:
            result.setdefault("fermenter_preparations", []).append(link)
    return result


def _started_status(stage: str) -> Literal["active", "completed", "cancelled"]:
    return cast("TerminalStage", stage) if stage in _TERMINAL else "active"


def recipe_summaries(store: DocumentStore) -> dict[str, tuple[int, RecipeSummary]]:
    """Read recipe projections in catalog order."""
    recipes = {}
    for recipe_id, revision, summary in store.list_summaries("recipe"):
        if not _recipe_summary_validator().is_valid(summary):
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
            and extra.keys() <= {"transfers", "fermenter_preparations", "ended_at"}
            and _valid_end(status, extra)
            and _valid_transfers(extra.get("transfers", []))
            and _valid_transfers(extra.get("fermenter_preparations", []))
            and status == _started_status(stage)
            and _DATES.conforms(planned, "date-time")
            and _DATES.conforms(started, "date-time")
        ):
            return cast("StartedSummary", summary)
        case _:
            raise StorageFormatError(f"Invalid batch summary for {batch_id!r}")


def _valid_end(status: str, extra: dict[object, object]) -> bool:
    if status not in _TERMINAL:
        return "ended_at" not in extra
    ended = extra.get("ended_at")
    return isinstance(ended, str) and _DATES.conforms(ended, "date-time")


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
