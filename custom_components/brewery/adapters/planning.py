"""Present batch planning commands and forms to the card."""

# ruff: noqa: TID252
from datetime import UTC, datetime, timedelta
from math import isfinite
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

from ..documents.batch_planning import (
    BatchPlanning,
    DirectWaterCalculation,
    InverseWaterCalculation,
)
from ..documents.instruments import instrument_profiles
from ..documents.recipe_catalog import RecipeCatalog, RecipeNotFoundError
from ..domain.calculations.water_volumes import WaterVolumeDefaults
from ..domain.storage.sqlite import RevisionConflictError
from ..domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
)
from .instruments import instrument_field

if TYPE_CHECKING:
    from ..documents.batch_planning import WaterCalculation
    from ..documents.schema_loader import DocumentLoader
    from ..domain.calculations.mineralization import Mineralization
    from ..domain.storage.sqlite import DocumentStore, StoredDocument
    from ..models.generated.batch import Batch
    from ..models.generated.forms import FormDefinition, FormSchemaField
    from ..models.generated.websocket import (
        BatchListEntry,
        BatchPlanningResult,
        BatchResult,
        VesselMineralization,
        WaterPlanPreview,
    )


class BatchNotFoundError(LookupError):
    """The requested batch is absent."""


def _form(
    volumes: tuple[float | None, float | None, float | None],
    planned_at: str | None = None,
) -> FormDefinition:
    fields: list[FormSchemaField] = [
        {
            "name": "planned_at",
            "label_key": "brew.fields.planned_at",
            "required": True,
            "selector": {"datetime": {}},
        }
    ]
    form: FormDefinition = {"schema": fields, "data": {}}
    if planned_at is not None:
        form["data"]["planned_at"] = planned_at
    for name, value in zip(WaterVolumeDefaults._fields, volumes, strict=True):
        fields.append(
            {
                "name": name,
                "label_key": f"batch.fields.{name}",
                "required": True,
                "selector": {
                    "number": {
                        "mode": "box",
                        "min": 0,
                        "step": "any",
                        "unit_of_measurement": "l",
                        "unit_label_key": "units.volume.l",
                    }
                },
            }
        )
        if value is not None:
            form["data"][name] = value
    return form


def _result(document: StoredDocument[Batch]) -> BatchResult:
    return {"batch": document.payload, "revision": document.revision}


def _parse_planned_at(timestamp: str) -> datetime:
    if timestamp.endswith("z"):
        timestamp = timestamp[:-1] + "Z"
    return datetime.fromisoformat(timestamp)


def _list(store: DocumentStore, planning: BatchPlanning) -> list[BatchListEntry]:
    entries: list[BatchListEntry] = []
    with store.transaction():
        for batch in planning.list():
            brew = batch["brew"]
            recipe = planning.recipe(batch)
            entries.append(
                {
                    "batch_id": batch["id"],
                    "recipe_id": recipe["id"],
                    "recipe_name": recipe["beerjson"]["name"],
                    "planned_at": brew["planned_at"],
                    "started": "started_at" in brew,
                }
            )

    now = datetime.now(UTC)
    epoch = datetime(1970, 1, 1, tzinfo=UTC)

    def order(entry: BatchListEntry) -> tuple[int, timedelta, str]:
        instant = _parse_planned_at(entry["planned_at"])
        elapsed = instant - epoch
        if not entry["started"] and instant >= now:
            return 0, elapsed, entry["batch_id"]
        return (2 if entry["started"] else 1), -elapsed, entry["batch_id"]

    return sorted(entries, key=order)


def _get(
    store: DocumentStore,
    loader: DocumentLoader,
    planning: BatchPlanning,
    batch_id: str,
    time_zone: str,
) -> BatchPlanningResult:
    with store.transaction():
        if (document := planning.read(batch_id)) is None:
            raise BatchNotFoundError(batch_id)
        batch = document.payload
        result: BatchPlanningResult = {"batch": batch, "revision": document.revision}
        brew = batch["brew"]
        if "recipe_id" in brew:
            recipe = RecipeCatalog(store, loader).read(brew["recipe_id"])
            if recipe is None:
                raise RecipeNotFoundError(brew["recipe_id"])
            plan = batch.get("water_plan", {})
            mash = plan.get("mash_water_volume")
            sparge = plan.get("sparge_water_volume")
            reserve = plan.get("sparge_water_reserve_volume")
            planned_at = _parse_planned_at(brew["planned_at"]).astimezone(
                ZoneInfo(time_zone)
            )
            result["recipe_name"] = recipe.payload["beerjson"]["name"]
            result["recipe_revision"] = recipe.revision
            result["water_plan_status"] = planning.water_plan_status(batch).value
            result["start_form"] = {
                "schema": [
                    instrument_field(
                        instrument_profiles(loader).values(), required=False
                    )
                ],
                "data": {},
            }
            result["edit_form"] = _form(
                (
                    TemperedVolume(mash).liters_at(REFERENCE_TEMPERATURE_C)
                    if mash is not None
                    else None,
                    TemperedVolume(sparge).liters_at(REFERENCE_TEMPERATURE_C)
                    if sparge is not None
                    else None,
                    TemperedVolume(reserve).liters_at(REFERENCE_TEMPERATURE_C)
                    if reserve is not None
                    else None,
                ),
                planned_at.isoformat(timespec="seconds")[:19],
            )
        return result


def _number(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Expected a JSON number")
    number = float(value)
    if not isfinite(number):
        raise ValueError("Expected a finite number")
    return number


def _calculation(value: dict[str, Any]) -> WaterCalculation:
    if "doses_g_l" in value:
        return DirectWaterCalculation(
            {name: _number(dose) for name, dose in value["doses_g_l"].items()}
        )
    return InverseWaterCalculation(value["preferred_forms"])


def _vessel(value: Mineralization | None) -> VesselMineralization | None:
    if value is None:
        return None
    result: VesselMineralization = {
        "masses_g": value.masses_g,
        "concentrations_mg_l": value.concentrations_mg_l,
        "deviations_mg_l": dict(value.deviations_mg_l.items()),
    }
    return result


def run_planning_command(
    store: DocumentStore,
    loader: DocumentLoader,
    msg: dict[str, Any],
    time_zone: str,
) -> object:
    """Execute a validated planning request on the storage worker."""
    planning = BatchPlanning(store, loader)
    match msg["type"]:
        case "brewery/batches/create_form":
            return _form(planning.defaults(msg["recipe_id"]))
        case "brewery/batches/list":
            return _list(store, planning)
        case "brewery/batches/get":
            return _get(store, loader, planning, msg["batch_id"], time_zone)
        case "brewery/batches/create":
            return _result(
                planning.create(
                    msg["recipe_id"],
                    msg["planned_at"],
                    mash_water_volume=_number(msg["mash_water_volume"]),
                    sparge_water_volume=_number(msg["sparge_water_volume"]),
                    sparge_water_reserve_volume=_number(
                        msg["sparge_water_reserve_volume"]
                    ),
                )
            )

    batch_id = msg["batch_id"]
    revision = msg["expected_revision"]
    match msg["type"]:
        case "brewery/batches/delete":
            try:
                planning.delete(batch_id, expected_revision=revision)
            except RevisionConflictError as error:
                if error.current is None:
                    raise BatchNotFoundError(batch_id) from error
                raise
            return None
        case "brewery/batches/reschedule":
            return _result(
                planning.reschedule(
                    batch_id, msg["planned_at"], expected_revision=revision
                )
            )
        case "brewery/batches/set_water_volumes":
            return _result(
                planning.update_water_volumes(
                    batch_id,
                    expected_revision=revision,
                    mash_water_volume=_number(msg["mash_water_volume"]),
                    sparge_water_volume=_number(msg["sparge_water_volume"]),
                    sparge_water_reserve_volume=_number(
                        msg["sparge_water_reserve_volume"]
                    ),
                )
            )
        case "brewery/batches/preview_water_plan":
            preview = planning.preview_water_plan(
                batch_id, _calculation(msg["calculation"]), expected_revision=revision
            )
            result: WaterPlanPreview = {
                "confirmation": preview.confirmation,
                "doses_g_l": preview.mineralization.doses_g_l,
                "mash": _vessel(preview.mineralization.mash),
                "sparge": _vessel(preview.mineralization.sparge),
            }
            return result
        case "brewery/batches/accept_water_plan":
            return _result(
                planning.accept_water_plan(
                    batch_id,
                    _calculation(msg["calculation"]),
                    confirmation=msg["confirmation"],
                    expected_revision=revision,
                )
            )
        case "brewery/batches/start":
            return _result(
                planning.start(
                    batch_id,
                    expected_revision=revision,
                    expected_recipe_revision=msg["expected_recipe_revision"],
                    instrument=msg.get("instrument"),
                )
            )
    raise AssertionError(f"Unknown planning command {msg['type']}")
