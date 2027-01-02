"""Expose the recipe catalog and batch planning through Home Assistant WebSocket commands."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
import asyncio
import json
import logging
from contextlib import contextmanager, suppress
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from functools import cache, partial
from pathlib import Path
from sys import float_info
from threading import Event
from time import monotonic
from typing import TYPE_CHECKING, Any, Literal, cast
from uuid import uuid4
from zoneinfo import ZoneInfo

import probatio
from homeassistant.auth.const import GROUP_ID_READ_ONLY
from homeassistant.auth.permissions.const import POLICY_READ
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError, Unauthorized
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.dispatcher import (
    async_dispatcher_connect,
    async_dispatcher_send,
)
from homeassistant.util.hass_dict import HassKey
from jsonschema import Draft202012Validator  # type: ignore[import-untyped]

from ..documents import carbonation_process
from ..documents.batch_planning import (
    BatchPlanning,
    BatchStartedError,
    ExtractMainWaterRequiredError,
    HopPlanDraft,
    HopPlanPassportConflictError,
    LiquidBaseRequiredError,
    MillingSelectionOutdatedError,
    WaterPlanOutdatedError,
    WaterPlanRequiredError,
    WaterVolumesRequiredError,
)
from ..documents.beerjson_export import (
    export_batch,
    export_recipe,
    is_completed_brew,
)
from ..documents.beerjson_import import (
    MissingYeastError,
    SodaNominalVolumeError,
    load_recipes,
)
from ..documents.brew_journal import BrewJournal, BrewNotStartedError
from ..documents.carbonation_sessions import (
    AssignmentConflict,
    CarbonationSessions,
    LivePressureRequest,
    validate_priming_source_time,
)
from ..documents.catalog_projection import (
    recipe_drink_facts,
    recipe_summaries,
    recipe_summary,
)
from ..documents.hop_catalog import hop_candidates, hop_card_details
from ..documents.hop_packages import (
    HopCardUnavailableError,
    HopPackageNotFoundError,
    HopPackages,
)
from ..documents.hop_plan import HopPlanOutdatedError
from ..documents.hop_projection import effective_plan
from ..documents.process_registry import ProcessSelectionError, select_process
from ..documents.recipe_catalog import (
    RecipeCatalog,
    RecipeInUseError,
    RecipeNotFoundError,
)
from ..documents.recipe_water import (
    concentrations_mg_l,
    recipe_targets_mg_l,
    water_addition_mg_l,
)
from ..documents.schema_loader import DocumentValidationError, packaged_loader
from ..documents.soda import soda_mixture, soda_water, water_carbonation_basis
from ..domain.calculations.carbonation import (
    NoNonnegativeGaugePressure,
    equilibrium_carbonation_vols,
    equilibrium_gauge_pressure,
)
from ..domain.calculations.forced_co2 import forced_co2_preview
from ..domain.calculations.priming import calculate_priming
from ..domain.calculations.recipe_composition import recipe_composition
from ..domain.calculations.recipe_scaling import UnscalableIngredientError
from ..domain.calculations.recipe_style import (
    bjcp_family,
    recipe_style_ranges,
    resolve_bjcp_style,
)
from ..domain.calculations.salt_optimization import SaltOptimizationError
from ..domain.calculations.water_carbonation import (
    water_equilibrium_gauge_bar,
    water_equilibrium_vols,
)
from ..domain.calculations.water_diagnostics import water_diagnostics
from ..domain.calculations.water_reachability import unreachable_ions
from ..domain.calculations.water_volumes import UnsupportedMashError
from ..domain.carbonation_history import RegulatorSetting, regulator_segments
from ..domain.efsm import CommandUnavailable, StageExitConfirmationRequired
from ..domain.efsm.transfer import transferred_volume_l, transfers
from ..domain.quantities import GaugePressure, Volume
from ..domain.storage.sqlite import (
    RevisionConflictError,
    StorageFormatError,
    StoredDocument,
)
from ..serialization.strict_json import dumps
from . import hop_refinement
from .brew_commands import run_brew_command
from .brew_state import started
from .catalog_events import CATALOG_SIGNAL
from .fermentation import async_transfer_flow
from .hop_calculation import (
    HopConfirmation,
    HopConfirmationStaleError,
    calculate_hop_draft,
)
from .hop_catalog import SIGNAL as HOP_CATALOG_SIGNAL
from .hop_catalog import Snapshot, package_result
from .instruments import SampleFormError
from .planning import BatchNotFoundError, active_brews, run_planning_command
from .preparation import async_send_preparation, selected_preparation
from .recipe_diagnostics import (
    project_bjcp_style,
    recipe_diagnostics,
    style_diagnostics,
)
from .recipe_glass import beverage_glass
from .spunding import (
    LIVE_PRESSURE_REQUEST,
    MAX_PRESSURE,
    RECORD_PRESSURE,
    SPUNDING,
    pressure_bar,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from homeassistant.helpers.typing import VolDictType

    from ..domain.storage.sqlite import DocumentStore
    from ..models.generated.batch import Batch, HopCorrection
    from ..models.generated.beer_glassware import BeerGlass
    from ..models.generated.bjcp import BjcpCatalog
    from ..models.generated.hop_plan import HopPlanPackage
    from ..models.generated.ions import Ions
    from ..models.generated.recipe import Recipe
    from ..models.generated.recipe_summary import RecipeSummary
    from ..models.generated.salts import SaltCatalog
    from ..models.generated.water_profiles import WaterProfileCatalog
    from ..models.generated.websocket import (
        ActiveBrewEvent,
        BeerJsonExport,
        CatalogEvent,
        CatalogWaterProfileOption,
        HopCalculation,
        HopPackageResult,
        HopScenarioRange,
        RecipeListEntry,
        RecipePreview,
        RecipeResult,
        RecipeWaterOptions,
    )
    from .hop_refinement import HopRefinementSnapshot
    from .storage import BreweryStorage

STORAGE = HassKey["BreweryStorage"]("brewery_storage")
_SCHEMA = Path(__file__).resolve().parents[1] / "schemas" / "websocket.json"
_LOGGER = logging.getLogger(__name__)
_ACTIVE_BREWS_SIGNAL = "brewery_active_brews_changed"
_ACTIVE_BREWS_READS = HassKey["dict[BreweryStorage, asyncio.Task[ActiveBrewEvent]]"](
    "brewery_active_brews_reads"
)


@cache
def _bjcp_catalog(family: Literal["beer", "mead"] = "beer") -> BjcpCatalog:
    filename = "bjcp-mead-2026.json" if family == "mead" else "bjcp-2021.json"
    path = Path(__file__).resolve().parents[1] / "data" / filename
    return packaged_loader().bjcp(path.read_text(encoding="utf-8"))


@cache
def _glassware() -> dict[str, BeerGlass]:
    path = Path(__file__).resolve().parents[1] / "data" / "beer-glassware.json"
    try:
        return packaged_loader().beer_glassware(
            path.read_text(encoding="utf-8"), _bjcp_catalog()
        )
    except (OSError, ValueError) as error:
        raise StorageFormatError(
            f"Invalid bundled beer-glassware catalog: {error}"
        ) from error


@cache
def _water_profiles(filename: str = "water_profiles.json") -> WaterProfileCatalog:
    path = Path(__file__).resolve().parents[1] / "data" / filename
    return packaged_loader().water_profiles(path.read_text(encoding="utf-8"))


@cache
def _diagnostic_salts() -> SaltCatalog:
    path = Path(__file__).resolve().parents[1] / "data" / "salts.json"
    return packaged_loader().salts(path.read_text(encoding="utf-8"))


def _diagnose_water_targets(values: Ions) -> Ions:
    return unreachable_ions(values, _diagnostic_salts())


def _water_options(
    recipe: Recipe, style_code: str | None, edition: int | None
) -> RecipeWaterOptions:
    beerjson = recipe["beerjson"]
    profiles = _water_profiles()
    recipe_type = beerjson["type"]
    beer_diagnostics = recipe_type not in {"extract", "mead"}
    if beer_diagnostics:
        recommendations = profiles
    else:
        recommendations = _water_profiles(f"{recipe_type}_water_profiles.json")
    if recipe_type == "extract" or edition != recommendations["bjcp_edition"]:
        style_code = None

    styles: dict[str, list[str]] = {}
    if beer_diagnostics:
        bjcp = _bjcp_catalog()
        if bjcp["edition"] == profiles["bjcp_edition"]:
            for category in bjcp["categories"]:
                for style in category["styles"]:
                    styles.setdefault(style["code"], []).append(style["name"])

    applicable = (
        profiles["profiles"]
        if beer_diagnostics
        else [
            *recommendations["profiles"],
            *(
                profile
                for profile in profiles["profiles"]
                if profile["kind"] == "historical"
            ),
        ]
    )
    catalog: list[CatalogWaterProfileOption] = []
    for profile in applicable:
        ions = profile["ions"]
        values = concentrations_mg_l(ions["values"], ions["unit"])
        option: CatalogWaterProfileOption = {
            "name": profile["name"],
            "kind": profile["kind"],
            "styles": [
                {"edition": profiles["bjcp_edition"], "code": code, "name": names[0]}
                if len(names) == 1
                else {"edition": profiles["bjcp_edition"], "code": code, "name": code}
                for code in profile["bjcp_styles"]
                if (names := styles.get(code))
            ]
            if profile["kind"] == "historical"
            else [],
            "values": values,
            "diagnostics": water_diagnostics(values) if beer_diagnostics else {},
        }
        if (
            style_code is not None
            and (beer_diagnostics or profile["kind"] == "functional")
            and style_code in profile["bjcp_styles"]
        ):
            option["matches_style"] = True
        catalog.append(option)
    return {
        "targets": recipe_targets_mg_l(recipe),
        "author": [
            {
                "name": addition["name"],
                "values": author_values,
                "diagnostics": water_diagnostics(author_values)
                if beer_diagnostics
                else {},
            }
            for addition in beerjson["ingredients"].get("water_additions", [])
            if (author_values := water_addition_mg_l(addition)) is not None
        ],
        "catalog": catalog,
    }


def _catalog(store: DocumentStore) -> RecipeCatalog:
    return RecipeCatalog(store, packaged_loader())


def _recipe_result(document: StoredDocument[Recipe]) -> RecipeResult:
    return {"recipe": document.payload, "revision": document.revision}


def _read_recipe_result(store: DocumentStore, recipe_id: str) -> RecipeResult | None:
    document = _catalog(store).read(recipe_id)
    if document is None:
        return None
    result = _recipe_result(document)
    glass, carbonated = beverage_glass(recipe_drink_facts(document.payload))
    if glass is not None:
        result["glass"] = glass
    if carbonated is not None:
        result["carbonated"] = carbonated
    beerjson = document.payload["beerjson"]
    style = beerjson.get("style")
    match = None
    edition = None
    style_code = None
    if style is not None and (family := bjcp_family(beerjson["type"], style["type"])):
        bjcp = _bjcp_catalog(family)
        edition = bjcp["edition"]
        match, style_code = resolve_bjcp_style(bjcp, style, family=family)
        if match is not None:
            confirmed = project_bjcp_style(match, edition, family)
            if "official_url" in match:
                confirmed["official_url"] = match["official_url"]
            result["bjcp_style"] = confirmed
            if family == "beer":
                result["glass"] = _glassware()[f"{match['code']}:{match['name']}"]
    # Mead water uses the identity already resolved for the recipe projection.
    # An unconfirmed style code is sufficient only for the existing beer matrix.
    if beerjson["type"] == "mead" and match is None:
        style_code = None
    result["water"] = _water_options(document.payload, style_code, edition)
    selected = select_process(
        packaged_loader(), document.payload, document.revision, include_preview=True
    )
    result["process_selection"] = selected.selection
    composition = recipe_composition(beerjson)
    result["normalized_ingredients"] = [
        {
            "array": dose.array,
            "index": dose.index,
            "value": dose.value,
            "unit": dose.unit,
        }
        for dose in composition.doses
    ]
    diagnostics = recipe_diagnostics(
        document.payload,
        selected.process or selected.preview,
        composition,
        mode=selected.selection.get("mode"),
    )
    ranges = recipe_style_ranges(beerjson, match)
    if ranges:
        result["style_ranges"] = [
            {
                "metric": interval.metric,
                "code": interval.code,
                "min": interval.minimum,
                "max": interval.maximum,
                "outside": interval.outside,
            }
            for interval in ranges
        ]
    result["diagnostics"] = diagnostics + style_diagnostics(ranges)
    return result


def _send_error(
    connection: websocket_api.ActiveConnection,
    msg_id: int,
    code: str,
    message: str,
    placeholders: dict[str, str] | None = None,
) -> None:
    connection.send_error(
        msg_id,
        code,
        message,
        translation_key=code,
        translation_domain="brewery",
        translation_placeholders=placeholders,
    )


def _storage(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg_id: int
) -> BreweryStorage | None:
    storage = hass.data.get(STORAGE)
    if storage is None:
        _send_error(
            connection, msg_id, "catalog_unavailable", "Recipe catalog is unavailable"
        )
    return storage


def _invalid_document(
    connection: websocket_api.ActiveConnection,
    msg_id: int,
    error: DocumentValidationError,
) -> None:
    if isinstance(error, SodaNominalVolumeError):
        _send_error(
            connection,
            msg_id,
            "soda_nominal_volume",
            "The schorle batch size at {path} must equal the declared water and juice volumes",
            {"path": error.path},
        )
        return
    _send_error(
        connection,
        msg_id,
        "missing_yeast" if isinstance(error, MissingYeastError) else "invalid_document",
        "Add yeast in the recipe editor and reimport"
        if isinstance(error, MissingYeastError)
        else f"Invalid BeerJSON at {error.path}",
        {"path": error.path},
    )


def _preview(document: str) -> list[RecipePreview]:
    return [
        {"position": position, "name": recipe["name"]}
        for position, recipe in enumerate(
            load_recipes(document, loader=packaged_loader())
        )
    ]


@websocket_api.async_response
async def _async_preview(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    try:
        recipes = await hass.async_add_executor_job(_preview, msg["document"])
    except DocumentValidationError as error:
        _invalid_document(connection, msg["id"], error)
        return
    connection.send_result(msg["id"], recipes)


@websocket_api.async_response
async def _async_import(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    try:
        result = await storage.async_run(
            lambda store: _recipe_result(
                _catalog(store).import_new(msg["document"], msg["position"])
            )
        )
    except DocumentValidationError as error:
        _invalid_document(connection, msg["id"], error)
        return
    connection.send_result(msg["id"], result)


@websocket_api.async_response
async def _async_reimport(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    try:
        result = await storage.async_run(
            lambda store: _recipe_result(
                _catalog(store).reimport(
                    msg["recipe_id"],
                    msg["document"],
                    msg["position"],
                    expected_revision=msg["expected_revision"],
                )
            )
        )
    except DocumentValidationError as error:
        _invalid_document(connection, msg["id"], error)
        return
    except RevisionConflictError:
        _send_error(
            connection, msg["id"], "revision_conflict", "Recipe revision has changed"
        )
        return
    connection.send_result(msg["id"], result)


@websocket_api.async_response
async def _async_diagnose_water_targets(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    try:
        result = await hass.async_add_executor_job(
            _diagnose_water_targets, msg["values"]
        )
    except ValueError, SaltOptimizationError:
        code, message = _PLANNING_ERRORS[SaltOptimizationError]
        _send_error(connection, msg["id"], code, message)
        return
    connection.send_result(msg["id"], result)


@websocket_api.async_response
async def _async_set_water_targets(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    try:
        result = await storage.async_run(
            lambda store: _recipe_result(
                _catalog(store).set_water_targets(
                    msg["recipe_id"],
                    msg["values"],
                    expected_revision=msg["expected_revision"],
                )
            )
        )
    except DocumentValidationError as error:
        _send_error(
            connection,
            msg["id"],
            "invalid_water_targets",
            "Invalid target concentration",
            {"path": error.path},
        )
        return
    except RevisionConflictError:
        _send_error(
            connection, msg["id"], "revision_conflict", "Recipe revision has changed"
        )
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@websocket_api.async_response
async def _async_delete_recipe(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    try:
        await storage.async_run(
            lambda store: _catalog(store).delete(
                msg["recipe_id"], expected_revision=msg["expected_revision"]
            )
        )
    except RecipeInUseError:
        _send_error(
            connection, msg["id"], "recipe_in_use", "A planned batch uses this recipe"
        )
        return
    except RevisionConflictError as error:
        if error.current is None:
            _send_error(
                connection, msg["id"], "recipe_not_found", "Recipe was not found"
            )
        else:
            _send_error(
                connection,
                msg["id"],
                "revision_conflict",
                "Recipe revision has changed",
            )
        return
    connection.send_result(msg["id"])


@callback
def _async_subscribe_catalog(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    msg_id = msg["id"]
    if _storage(hass, connection, msg_id) is None:
        return

    @callback
    def invalidate(event: CatalogEvent) -> None:
        connection.send_event(msg_id, event)

    connection.subscriptions[msg_id] = async_dispatcher_connect(
        hass, CATALOG_SIGNAL, invalidate
    )
    connection.send_result(msg_id)


def _recipe_list_entry(
    recipe_id: str,
    revision: int,
    summary: RecipeSummary,
) -> RecipeListEntry:
    row: RecipeListEntry = {
        "id": recipe_id,
        "revision": revision,
        "name": summary["name"],
        "glass": "pint",
    }
    glass, carbonated = beverage_glass(summary["drink"])
    if glass is not None:
        row["glass"] = glass
    if carbonated is not None:
        row["carbonated"] = carbonated
    if "style" in summary:
        identity = summary["style"]
        row["style"] = identity["name"]
        if identity["bjcp_family"] == "beer":
            match, _ = resolve_bjcp_style(_bjcp_catalog(), identity)
            if match is not None:
                row["glass"] = _glassware()[f"{match['code']}:{match['name']}"]
    if "alcohol_by_volume" in summary:
        row["alcohol_by_volume"] = summary["alcohol_by_volume"]
    if "ibu" in summary:
        row["ibu"] = summary["ibu"]
    if "color_estimate" in summary:
        row["color_estimate"] = summary["color_estimate"]
    return row


def _create_recipe_heading(
    recipe_id: str, revision: int, recipe: Recipe
) -> RecipeListEntry:
    return _recipe_list_entry(recipe_id, revision, recipe_summary(recipe))


def _recipe_list(store: DocumentStore) -> list[RecipeListEntry]:
    with store.read_transaction():
        return [
            _recipe_list_entry(recipe_id, revision, summary)
            for recipe_id, (revision, summary) in recipe_summaries(store).items()
        ]


@websocket_api.async_response
async def _async_list(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    try:
        results = await storage.async_run(_recipe_list)
    except StorageFormatError as error:
        connection.send_error(msg["id"], "invalid_storage", str(error))
        return
    connection.send_result(msg["id"], results)


@websocket_api.async_response
async def _async_get(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    result = await storage.async_run(
        lambda store: _read_recipe_result(store, msg["recipe_id"])
    )
    if result is None:
        _send_error(connection, msg["id"], "recipe_not_found", "Recipe was not found")
        return
    connection.send_result(msg["id"], result)


class BrewNotCompletedError(ValueError):
    """Creating a recipe requires a completed brew."""


class InvalidRecipeNameError(ValueError):
    """The proposed recipe name is blank."""


class RecipeScaleOutdatedError(ValueError):
    """The saved batch volumes and recipe scale no longer agree."""


def _read_export_batch(planning: BatchPlanning, batch_id: str) -> Batch:
    source = planning.read(batch_id)
    if source is None:
        raise BatchNotFoundError(batch_id)
    return source.payload


def _export_command(
    store: DocumentStore, msg: dict[str, Any]
) -> BeerJsonExport | RecipeResult:
    loader = packaged_loader()
    catalog = _catalog(store)
    planning = BatchPlanning(store, loader)
    command = msg["type"]

    if command == "brewery/batches/create_recipe":
        with store.transaction():
            batch = _read_export_batch(planning, msg["batch_id"])
            if not is_completed_brew(batch):
                raise BrewNotCompletedError
            name = cast("str", msg["name"]).strip()
            if not name:
                raise InvalidRecipeNameError
            exported = export_batch(
                batch, None, profiles=None, observed_at=datetime.now(UTC), loader=loader
            )
            recipe = exported.document["beerjson"]["recipes"][0]
            return _recipe_result(
                catalog.insert_new(
                    {**recipe, "name": name}, target_ions=exported.target_ions
                )
            )

    if command == "brewery/recipes/export":
        with store.read_transaction():
            source = catalog.read(msg["recipe_id"])
            if source is None:
                raise RecipeNotFoundError(msg["recipe_id"])
        exported = export_recipe(source.payload, loader=loader)
    else:
        with store.read_transaction():
            batch = _read_export_batch(planning, msg["batch_id"])
            brew = batch["brew"]
            saved = catalog.read(brew["recipe_id"]) if "recipe_id" in brew else None
            if "recipe_id" in brew and saved is None:
                raise RecipeNotFoundError(brew["recipe_id"])
            original = saved.payload if saved is not None else None
            effective = profiles = None
            if original is not None:
                effective = planning.checked_effective_recipe(batch, original)
                if effective is None:
                    raise RecipeScaleOutdatedError
                profiles = planning.calculated_water_profiles(batch, original=original)
        exported = export_batch(
            batch,
            effective,
            recipe_revision=saved.revision if saved is not None else None,
            planned_hops=effective_plan(batch, original)
            if original is not None
            else None,
            profiles=profiles,
            observed_at=datetime.now(UTC),
            loader=loader,
        )
    recipe = exported.document["beerjson"]["recipes"][0]
    return {"name": recipe["name"], "document": dumps(exported.document)}


@websocket_api.async_response
async def _async_export(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    try:
        result = await storage.async_run(partial(_export_command, msg=msg))
    except BatchNotFoundError:
        _send_error(connection, msg["id"], "batch_not_found", "Batch was not found")
    except RecipeNotFoundError:
        _send_error(connection, msg["id"], "recipe_not_found", "Recipe was not found")
    except RecipeScaleOutdatedError:
        _send_error(
            connection,
            msg["id"],
            "recipe_scale_outdated",
            "Review the water volumes and confirm the recipe scale",
        )
    except BrewNotCompletedError:
        _send_error(
            connection, msg["id"], "brew_not_completed", "Complete the brew first"
        )
    except InvalidRecipeNameError:
        _send_error(connection, msg["id"], "invalid_recipe_name", "Enter a recipe name")
    except DocumentValidationError as error:
        _invalid_document(connection, msg["id"], error)
    except ValueError, OverflowError:
        _send_error(
            connection, msg["id"], "export_failed", "Could not prepare BeerJSON"
        )
    else:
        connection.send_result(msg["id"], result)


_PLANNING_ERRORS: dict[type[Exception], tuple[str, str]] = {
    BatchNotFoundError: ("batch_not_found", "Batch was not found"),
    BatchStartedError: ("batch_started", "The brew has already started"),
    ProcessSelectionError: (
        "process_unavailable",
        "The recipe and batch do not identify an enabled process",
    ),
    RecipeNotFoundError: ("recipe_not_found", "Recipe was not found"),
    RevisionConflictError: (
        "planning_conflict",
        "The batch or recipe has changed. Reload the plan.",
    ),
    UnsupportedMashError: (
        "unsupported_mash",
        "The recipe contains an unsupported mash step",
    ),
    ExtractMainWaterRequiredError: (
        "extract_main_water_required",
        "Enter a positive main water volume to start an extract brew",
    ),
    LiquidBaseRequiredError: (
        "liquid_base_required",
        "Confirm a suitable liquid base or enter a positive main water volume",
    ),
    WaterVolumesRequiredError: (
        "water_volumes_required",
        "Enter all three water volumes",
    ),
    MillingSelectionOutdatedError: (
        "milling_selection_outdated",
        "Confirm the current selection of grain for milling",
    ),
    WaterPlanRequiredError: (
        "water_plan_required",
        "Accept a water plan before starting",
    ),
    HopPlanOutdatedError: (
        "hop_plan_outdated",
        "Confirm the current hop plan or explicitly use recipe additions",
    ),
    WaterPlanOutdatedError: (
        "water_plan_outdated",
        "Recalculate and accept the current water plan",
    ),
    SaltOptimizationError: (
        "salt_optimization_failed",
        "Could not calculate the salt doses",
    ),
}


_HOP_SEARCH = HassKey["asyncio.Future[Any]"]("brewery_hop_search")
_HOP_RANGE_WORKER = HassKey["_CurrentRangeWorker"]("brewery_current_hop_range")
_HOP_PRIORITY_WAITING = HassKey[object]("brewery_hop_priority_waiting")
_HOP_RANGE_SESSION = object()
_HOP_CALCULATION_SESSION = object()
_HOP_CONFIRMATION_SESSION = object()
_HOP_CALCULATION_TIMEOUT = 15.0
_HOP_CALCULATION_COMMANDS = {
    "brewery/batches/preview_hop_calculation",
    "brewery/batches/search_hop_calculation",
    "brewery/batches/range_hop_calculation",
}


class HopCalculationBusyError(ValueError):
    """A calculation is already running and requests are never queued."""


class HopCalculationStaleError(ValueError):
    """The calculation can no longer be delivered to the originating session."""


class HopCalculationTimeoutError(TimeoutError):
    """The calculation exceeded its execution deadline."""


def _hop_session_matches(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    storage: BreweryStorage,
    time_zone: str,
    user: object,
    token: str | None,
) -> bool:
    return (
        connection.user is user
        and connection.user.is_active
        and connection.refresh_token_id == token
        and hass.config.time_zone == time_zone
        and hass.data.get(STORAGE) is storage
    )


_HOP_CALCULATION_ERRORS = {
    HopCalculationBusyError: ("hop_calculation_busy", "Hop calculation is busy"),
    HopCalculationTimeoutError: (
        "hop_calculation_timeout",
        "Hop calculation timed out",
    ),
    HopCalculationStaleError: (
        "hop_calculation_stale",
        "Refresh the batch before calculating again",
    ),
}


@contextmanager
def _hop_calculation_session(
    hass: HomeAssistant,
    storage: BreweryStorage,
    connection: websocket_api.ActiveConnection,
    time_zone: str,
    search: bool,
) -> Iterator[tuple[Callable[[], None], asyncio.Timeout]]:
    if (
        search and (_HOP_SEARCH in hass.data or _HOP_PRIORITY_WAITING in hass.data)
    ) or (_HOP_CALCULATION_SESSION in connection.subscriptions):
        raise HopCalculationBusyError

    active = True
    user = connection.user
    refresh_token_id = connection.refresh_token_id
    clock = asyncio.get_running_loop().time
    due_at = clock() + _HOP_CALCULATION_TIMEOUT

    def disconnected() -> None:
        nonlocal active
        active = False

    def require_current_session() -> None:
        if not active:
            raise asyncio.CancelledError
        if not _hop_session_matches(
            hass, connection, storage, time_zone, user, refresh_token_id
        ):
            raise HopCalculationStaleError
        if clock() >= due_at:
            raise HopCalculationTimeoutError

    connection.subscriptions[_HOP_CALCULATION_SESSION] = disconnected
    if search:
        hass.data[_HOP_PRIORITY_WAITING] = connection
    deadline = asyncio.timeout_at(due_at)
    try:
        yield require_current_session, deadline
    except TimeoutError as error:
        if not deadline.expired():
            raise
        raise HopCalculationTimeoutError from error
    finally:
        connection.subscriptions.pop(_HOP_CALCULATION_SESSION, None)
        if search:
            del hass.data[_HOP_PRIORITY_WAITING]


async def _async_hop_worker[Result](
    hass: HomeAssistant, search: bool, calculate: Callable[[], Result]
) -> Result:
    if search and (range_worker := hass.data.get(_HOP_RANGE_WORKER)):
        range_worker.stop.set()
        await asyncio.wait((range_worker.job,))

    def release(job: asyncio.Future[Result]) -> None:
        if hass.data.get(_HOP_SEARCH) is job:
            del hass.data[_HOP_SEARCH]
        if not job.cancelled():
            job.exception()

    job = hass.async_add_executor_job(calculate)
    if search:
        hass.data[_HOP_SEARCH] = job
    job.add_done_callback(release)
    return await asyncio.shield(job)


async def _async_hop_calculation(
    hass: HomeAssistant,
    storage: BreweryStorage,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
    time_zone: str,
) -> HopCalculation:
    search = msg["type"] == "brewery/batches/search_hop_calculation"
    range_requested = msg["type"] == "brewery/batches/range_hop_calculation"
    heavy = search or range_requested
    _cancel_current_range(connection)

    def snapshot(store: DocumentStore) -> HopPlanDraft:
        loader = packaged_loader()
        return BatchPlanning(store, loader).draft_hop_plan(
            msg["batch_id"],
            loader.manual_hop_additions(msg["additions"]),
            expected_revision=msg["expected_revision"],
            expected_recipe_revision=msg["expected_recipe_revision"],
            package_revisions=msg["package_revisions"],
            time_zone=ZoneInfo(time_zone),
        )

    with _hop_calculation_session(hass, storage, connection, time_zone, heavy) as (
        require_current_session,
        deadline,
    ):
        async with deadline:
            require_current_session()
            draft = await storage.async_run(snapshot)
            require_current_session()
            compare_ticket = (
                _range_comparison(connection, draft, msg["comparison_id"])
                if range_requested and "comparison_id" in msg
                else None
            )
            calculate = partial(calculate_hop_draft, draft, search)
            if range_requested:
                calculate = partial(
                    calculate,
                    range_requested=True,
                    comparison=compare_ticket.result if compare_ticket else None,
                )
            if not heavy and (range_worker := hass.data.get(_HOP_RANGE_WORKER)):
                range_worker()
            result = await _async_hop_worker(hass, heavy, calculate)
            require_current_session()
            await storage.async_run(
                lambda store: BatchPlanning(
                    store, packaged_loader()
                ).check_hop_plan_draft(draft)
            )
            require_current_session()
            if compare_ticket is not None and not compare_ticket.is_current():
                raise HopConfirmationStaleError
            _cache_hop_confirmation(
                hass,
                connection,
                storage,
                time_zone,
                draft,
                result,
                is_preview=not heavy,
            )
            return result


def _range_comparison(
    connection: websocket_api.ActiveConnection,
    draft: HopPlanDraft,
    comparison_id: str,
) -> HopConfirmation:
    ticket = connection.subscriptions.get(_HOP_CONFIRMATION_SESSION)
    if (
        not isinstance(ticket, HopConfirmation)
        or ticket.id != comparison_id
        or not ticket.is_current()
        or ticket.draft != draft
    ):
        raise HopConfirmationStaleError
    return ticket


def _cache_hop_confirmation(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    storage: BreweryStorage,
    time_zone: str,
    draft: HopPlanDraft,
    result: HopCalculation,
    *,
    is_preview: bool = False,
) -> None:
    if previous := connection.subscriptions.pop(_HOP_CONFIRMATION_SESSION, None):
        previous()
    if result["current"]["status"] != "available" and not (
        draft.plan["packages"] or "label" in result or "aged" in result
    ):
        return
    user = connection.user
    refresh_token_id = connection.refresh_token_id

    def session_current() -> bool:
        # This predicate also runs in the storage worker, immediately before CAS.
        return connection.subscriptions.get(
            _HOP_CONFIRMATION_SESSION
        ) is ticket and _hop_session_matches(
            hass, connection, storage, time_zone, user, refresh_token_id
        )

    ticket = HopConfirmation(
        str(uuid4()), draft, result, session_current, is_preview=is_preview
    )
    connection.subscriptions[_HOP_CONFIRMATION_SESSION] = ticket
    if result["current"]["status"] == "available" or draft.plan["packages"]:
        result["confirmation_id"] = ticket.id
    if "label" in result or "aged" in result:
        result["comparison_id"] = ticket.id


def _hop_save_confirmation(
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> HopConfirmation | None:
    if msg["type"] != "brewery/batches/save_hop_plan":
        return None
    _cancel_current_range(connection)
    confirmation_id = msg.get("confirmation_id")
    range_id = msg.get("range_id")
    if confirmation_id is None:
        if range_id is not None:
            raise HopConfirmationStaleError
        return None
    ticket = connection.subscriptions.get(_HOP_CONFIRMATION_SESSION)
    if (
        not isinstance(ticket, HopConfirmation)
        or ticket.id != confirmation_id
        or not ticket.is_current()
    ):
        raise HopConfirmationStaleError
    if range_id is None:
        return ticket
    if ticket.ready_range is None or ticket.ready_range[0] != range_id:
        raise HopConfirmationStaleError
    return replace(ticket, selected_range=ticket.ready_range[1])


@dataclass
class _CurrentRangeWorker:
    stop: Event
    job: asyncio.Future[HopScenarioRange]
    preview_id: str
    request_id: str

    def __call__(self) -> None:
        self.stop.set()


def _cancel_current_range(connection: websocket_api.ActiveConnection) -> None:
    if worker := connection.subscriptions.get(_HOP_RANGE_SESSION):
        worker()


def _cancel_requested_hop_range(
    connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    worker = connection.subscriptions.get(_HOP_RANGE_SESSION)
    if isinstance(worker, _CurrentRangeWorker) and (
        worker.preview_id,
        worker.request_id,
    ) == (msg["preview_id"], msg["request_id"]):
        worker()


async def _current_hop_range(
    hass: HomeAssistant,
    storage: BreweryStorage,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> dict[str, Any]:
    preview_id, request_id = msg["preview_id"], msg["request_id"]
    ticket = connection.subscriptions.get(_HOP_CONFIRMATION_SESSION)
    if (
        not isinstance(ticket, HopConfirmation)
        or not ticket.is_preview
        or ticket.id != preview_id
        or not ticket.is_current()
    ):
        raise HopConfirmationStaleError
    if (
        _HOP_RANGE_SESSION in connection.subscriptions
        or _HOP_RANGE_WORKER in hass.data
        or _HOP_SEARCH in hass.data
        or _HOP_PRIORITY_WAITING in hass.data
        or _HOP_CALCULATION_SESSION in connection.subscriptions
    ):
        raise HopCalculationBusyError

    stop = Event()
    due = monotonic() + _HOP_CALCULATION_TIMEOUT

    def checkpoint() -> None:
        if stop.is_set():
            raise HopCalculationStaleError
        if monotonic() >= due:
            raise HopCalculationTimeoutError

    def calculate() -> HopScenarioRange:
        checkpoint()
        captured: list[HopScenarioRange] = []
        calculate_hop_draft(
            ticket.draft,
            False,
            range_requested=True,
            capture_current_range=captured.append,
            checkpoint=checkpoint,
        )
        checkpoint()
        return captured[0]

    finished = False

    def release(job: asyncio.Future[HopScenarioRange]) -> None:
        if finished and hass.data.get(_HOP_RANGE_WORKER) is slot:
            del hass.data[_HOP_RANGE_WORKER]
        if not job.cancelled():
            job.exception()

    ticket.ready_range = None
    job = hass.async_add_executor_job(calculate)
    slot = _CurrentRangeWorker(stop, job, preview_id, request_id)
    hass.data[_HOP_RANGE_WORKER] = slot
    connection.subscriptions[_HOP_RANGE_SESSION] = slot
    job.add_done_callback(release)
    try:
        try:
            async with asyncio.timeout(max(0, due - monotonic())):
                result = await asyncio.shield(job)
                checkpoint()
                await storage.async_run(
                    lambda store: BatchPlanning(
                        store, packaged_loader()
                    ).check_hop_plan_draft(ticket.draft)
                )
                checkpoint()
                if not ticket.is_current():
                    raise HopConfirmationStaleError
        except TimeoutError as error:
            raise HopCalculationTimeoutError from error
        range_id = str(uuid4())
        if ticket.result["current"]["status"] == "available":
            ticket.ready_range = (range_id, result)
            return {"current": result, "range_id": range_id}
        return {"current": result}
    finally:
        finished = True
        stop.set()
        if job.done():
            release(job)
        if connection.subscriptions.get(_HOP_RANGE_SESSION) is slot:
            del connection.subscriptions[_HOP_RANGE_SESSION]


@websocket_api.async_response
async def _async_planning(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := hass.data.get(STORAGE)) is None:
        _send_error(
            connection,
            msg["id"],
            "planning_unavailable",
            "Batch planning is unavailable",
        )
        return
    time_zone = hass.config.time_zone
    try:
        if msg["type"] == "brewery/batches/cancel_hop_range":
            _cancel_requested_hop_range(connection, msg)
            result: object = {}
        elif msg["type"] == "brewery/batches/calculate_current_hop_range":
            result = await _current_hop_range(hass, storage, connection, msg)
        elif msg["type"] in _HOP_CALCULATION_COMMANDS:
            result = await _async_hop_calculation(
                hass, storage, connection, msg, time_zone
            )
        else:
            confirmation = _hop_save_confirmation(connection, msg)
            result = await storage.async_run(
                lambda store: run_planning_command(
                    store,
                    packaged_loader(),
                    msg,
                    time_zone,
                    _bjcp_catalog,
                    _glassware,
                    _create_recipe_heading,
                    confirmation,
                )
            )
    except HopConfirmationStaleError:
        connection.send_error(
            msg["id"],
            "hop_confirmation_stale",
            "The exact hop preview is no longer current",
        )
        return
    except (
        HopCalculationBusyError,
        HopCalculationTimeoutError,
        HopCalculationStaleError,
    ) as error:
        connection.send_error(msg["id"], *_HOP_CALCULATION_ERRORS[type(error)])
        return
    except UnscalableIngredientError as error:
        _send_error(
            connection,
            msg["id"],
            "unscalable_ingredient",
            "The recipe quantity cannot be scaled: {ingredient}",
            {"ingredient": error.ingredient},
        )
        return
    except (MissingYeastError, SodaNominalVolumeError) as error:
        _invalid_document(connection, msg["id"], error)
        return
    except HopPlanPassportConflictError as error:
        _send_error(
            connection,
            msg["id"],
            "hop_plan_passport_conflict",
            "The selected passport has changed. Read it again before confirming.",
            {"package_id": error.package_id},
        )
        return
    except tuple(_PLANNING_ERRORS) as error:
        _send_error(connection, msg["id"], *_PLANNING_ERRORS[type(error)])
        return
    except DocumentValidationError as error:
        _send_error(
            connection,
            msg["id"],
            "invalid_planning_field",
            "Invalid planning field at {path}",
            {"path": error.path},
        )
        return
    except (ValueError, OverflowError) as error:
        if msg["type"] == "brewery/batches/list" and isinstance(
            error, StorageFormatError
        ):
            connection.send_error(msg["id"], "invalid_storage", str(error))
            return
        _send_error(
            connection,
            msg["id"],
            "invalid_planning",
            "Check the planned date, water volumes, salt inputs or recipe preparation data",
        )
        return
    if msg["type"] == "brewery/batches/start":
        async_notify_active_brews(hass)
    connection.send_result(msg["id"], result)


_admin_delete_batch = websocket_api.require_admin(_async_planning)


@websocket_api.async_response
async def _async_preparation(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if not msg["selected"]:
        connection.send_result(msg["id"], {"added": [], "failed": [], "uncertain": []})
        return
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    try:
        tasks = await storage.async_run(
            lambda store: selected_preparation(store, packaged_loader(), msg)
        )
    except (
        BatchNotFoundError,
        BatchStartedError,
        RecipeNotFoundError,
        RevisionConflictError,
    ) as error:
        _send_error(connection, msg["id"], *_PLANNING_ERRORS[type(error)])
        return
    result = await async_send_preparation(
        hass, connection.user, connection.context(msg), tasks
    )
    connection.send_result(msg["id"], result)


@callback
def async_notify_active_brews(hass: HomeAssistant) -> None:
    """Refresh active brew subscriptions after a change to the list or runtime."""
    reads = hass.data.get(_ACTIVE_BREWS_READS)
    if reads is not None:
        reads.clear()
    async_dispatcher_send(hass, _ACTIVE_BREWS_SIGNAL)


async def _read_active_brews(
    hass: HomeAssistant, storage: BreweryStorage
) -> ActiveBrewEvent:
    reads = hass.data.setdefault(_ACTIVE_BREWS_READS, {})

    async def read() -> ActiveBrewEvent:
        try:
            brews = await storage.async_run(lambda store: active_brews(store))
            return {"brews": brews}
        except Exception:
            _LOGGER.exception("Could not read active brews")
            return {"brews": None}
        finally:
            if reads.get(storage) is asyncio.current_task():
                reads.pop(storage)

    task = reads.get(storage)
    if task is None:
        task = reads[storage] = hass.async_create_task(read(), eager_start=False)
    return await asyncio.shield(task)


@callback
def _async_subscribe_active(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    msg_id = msg["id"]
    if hass.data.get(STORAGE) is None:
        _send_error(
            connection, msg_id, "brew_unavailable", "Brew storage is unavailable"
        )
        return

    dirty = False
    closed = False
    task: asyncio.Task[None] | None = None

    async def refresh() -> None:
        nonlocal dirty, task
        try:
            while dirty and not closed:
                dirty = False
                storage = hass.data.get(STORAGE)
                event: ActiveBrewEvent = {"brews": None}
                if storage is not None:
                    event = await _read_active_brews(hass, storage)
                if storage is not hass.data.get(STORAGE):
                    dirty = True
                if not dirty and not closed:
                    connection.send_event(msg_id, event)
        finally:
            task = None

    @callback
    def invalidate() -> None:
        nonlocal dirty, task
        if closed:
            return
        dirty = True
        if task is None:
            task = hass.async_create_task(refresh(), eager_start=False)

    remove_listener = async_dispatcher_connect(hass, _ACTIVE_BREWS_SIGNAL, invalidate)

    @callback
    def unsubscribe() -> None:
        nonlocal closed
        closed = True
        remove_listener()
        if task is not None:
            task.cancel()

    connection.subscriptions[msg_id] = unsubscribe
    connection.send_result(msg_id)
    invalidate()


def _brew_signal(batch_id: str) -> str:
    return f"brewery_brew_committed_{batch_id}"


async def _async_brew_state(
    hass: HomeAssistant,
    storage: BreweryStorage,
    run: Callable[
        [DocumentStore, Callable[[hop_refinement.CurrentForecast | None], None]],
        dict[str, object],
    ],
) -> dict[str, object]:
    calculate: hop_refinement.CurrentForecast | None = None

    def prepare(value: hop_refinement.CurrentForecast | None) -> None:
        nonlocal calculate
        calculate = value

    result = await storage.async_run(lambda store: run(store, prepare))
    if calculate is None:
        return result
    calculate_current = calculate
    deadline = monotonic() + _HOP_CALCULATION_TIMEOUT

    def checkpoint() -> None:
        if monotonic() >= deadline:
            raise TimeoutError

    def forecast() -> dict[str, object]:
        checkpoint()
        value = calculate_current(checkpoint)
        checkpoint()
        return value

    try:
        async with asyncio.timeout(_HOP_CALCULATION_TIMEOUT):
            current = await hass.async_add_executor_job(forecast)
            checkpoint()
    except TimeoutError:
        return result
    except Exception:
        _LOGGER.exception("Could not forecast the current hop doses")
        return result
    state = cast("dict[str, object]", result.get("state", result))
    cast("dict[str, object]", state["hop_refinement"])["current"] = current
    return result


def _notify_brew_commit(
    hass: HomeAssistant, signal: str, command: str, state: dict[str, Any]
) -> None:
    async_dispatcher_send(hass, signal, state)
    if command == "brewery/brews/execute" and state["stage"] in {
        "completed",
        "cancelled",
    }:
        async_notify_active_brews(hass)


def _brew_input_placeholders(
    error: ValueError | OverflowError,
) -> dict[str, str] | None:
    if isinstance(error, SampleFormError):
        return {"path": error.field, "field_message_key": error.message_key}
    return None


_HOP_PROPOSAL = object()


@dataclass(slots=True)
class _HopProposal:
    batch_id: str
    revision: int
    proposal_id: str
    correction: HopCorrection
    user: object
    token: str | None
    storage: BreweryStorage
    time_zone: str
    active: bool = True

    def __call__(self) -> None:
        self.active = False


@websocket_api.async_response
async def _async_calculate_hop_refinement(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return

    def snapshot(store: DocumentStore) -> HopRefinementSnapshot:
        document = BrewJournal(store, packaged_loader(), {}).read(msg["batch_id"])
        if document.revision != msg["expected_revision"]:
            raise HopCalculationStaleError
        return hop_refinement.refinement_snapshot(
            document, started(document.payload), datetime.now(UTC)
        )

    time_zone = hass.config.time_zone
    _cancel_current_range(connection)
    try:
        with _hop_calculation_session(hass, storage, connection, time_zone, True) as (
            check,
            deadline,
        ):
            async with deadline:
                check()
                original = await storage.async_run(snapshot)
                check()
                response, correction = await _async_hop_worker(
                    hass, True, partial(hop_refinement.calculate_refinement, original)
                )
                check()
                current = await storage.async_run(snapshot)
                check()
                if current.document != original.document:
                    raise HopCalculationStaleError
    except (
        HopCalculationBusyError,
        HopCalculationTimeoutError,
        HopCalculationStaleError,
    ) as error:
        connection.send_error(msg["id"], *_HOP_CALCULATION_ERRORS[type(error)])
        return
    except (CommandUnavailable, BrewNotStartedError) as error:
        connection.send_error(msg["id"], "brew_action_unavailable", str(error))
        return

    if previous := connection.subscriptions.pop(_HOP_PROPOSAL, None):
        previous()
    if correction is not None:
        proposal = _HopProposal(
            response["batch_id"],
            response["revision"],
            response["proposal_id"],
            correction,
            connection.user,
            connection.refresh_token_id,
            storage,
            time_zone,
        )
        connection.subscriptions[_HOP_PROPOSAL] = proposal

    connection.send_result(msg["id"], response)


@websocket_api.async_response
async def _async_mutate_hop_refinement(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    proposal = connection.subscriptions.get(_HOP_PROPOSAL)
    applying = msg["type"] == "brewery/brews/apply_hop_refinement"
    if applying and (
        not isinstance(proposal, _HopProposal)
        or (proposal.batch_id, proposal.revision, proposal.proposal_id)
        != (msg["batch_id"], msg["expected_revision"], msg["proposal_id"])
    ):
        connection.send_error(
            msg["id"], "hop_calculation_stale", "Calculate a new proposal"
        )
        return

    active = True
    user = connection.user
    token = connection.refresh_token_id
    zone = hass.config.time_zone
    key = object()

    def disconnect() -> None:
        nonlocal active
        active = False

    def check() -> None:
        if (
            not active
            or not _hop_session_matches(hass, connection, storage, zone, user, token)
            or (
                applying
                and (
                    not isinstance(proposal, _HopProposal)
                    or not proposal.active
                    or zone != proposal.time_zone
                    or user is not proposal.user
                    or token != proposal.token
                    or storage is not proposal.storage
                    or connection.subscriptions.get(_HOP_PROPOSAL) is not proposal
                )
            )
        ):
            raise HopCalculationStaleError

    def run(
        store: DocumentStore,
        prepare: Callable[[hop_refinement.CurrentForecast | None], None],
    ) -> dict[str, object]:
        check()
        correction = (
            proposal.correction
            if applying and isinstance(proposal, _HopProposal)
            else None
        )
        return run_brew_command(
            store,
            packaged_loader(),
            msg,
            ZoneInfo(zone),
            correction=correction,
            verify_correction=check,
            prepare_current=prepare,
        )

    connection.subscriptions[key] = disconnect
    try:
        result = await _async_brew_state(hass, storage, run)
    except HopCalculationStaleError:
        if active:
            connection.send_error(
                msg["id"],
                "hop_calculation_stale",
                "Refresh the batch before continuing",
            )
        return
    except (CommandUnavailable, BrewNotStartedError) as error:
        if active:
            connection.send_error(msg["id"], "brew_action_unavailable", str(error))
        return
    finally:
        connection.subscriptions.pop(key, None)

    if result.get("outcome") == "applied":
        if (
            isinstance(proposal, _HopProposal)
            and proposal.batch_id == msg["batch_id"]
            and connection.subscriptions.get(_HOP_PROPOSAL) is proposal
        ):
            connection.subscriptions.pop(_HOP_PROPOSAL)()
        _notify_brew_commit(
            hass,
            _brew_signal(msg["batch_id"]),
            msg["type"],
            cast("dict[str, Any]", result["state"]),
        )
    if (
        active
        and connection.user is user
        and connection.refresh_token_id == token
        and user.is_active
    ):
        connection.send_result(msg["id"], result)


@websocket_api.async_response
async def _async_brew(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    msg_id = msg["id"]
    storage = hass.data.get(STORAGE)
    if storage is None:
        _send_error(
            connection, msg_id, "brew_unavailable", "Brew storage is unavailable"
        )
        return

    signal = _brew_signal(msg["batch_id"])
    subscribing = msg["type"] == "brewery/brews/subscribe"
    pending: dict[str, Any] | None = None
    last_revision: int | None = None

    @callback
    def send_state(state: dict[str, Any]) -> None:
        nonlocal pending, last_revision
        if last_revision is None:
            if pending is None or state["revision"] > pending["revision"]:
                pending = state
        elif state["revision"] > last_revision:
            last_revision = state["revision"]
            connection.send_event(msg_id, state)

    if subscribing:
        connection.subscriptions[msg_id] = async_dispatcher_connect(
            hass, signal, send_state
        )

    def unsubscribe() -> None:
        with suppress(KeyError):
            connection.subscriptions.pop(msg_id)()

    try:
        time_zone = hass.config.time_zone
        result = await _async_brew_state(
            hass,
            storage,
            lambda store, prepare: run_brew_command(
                store,
                packaged_loader(),
                msg,
                ZoneInfo(time_zone),
                prepare_current=prepare,
            ),
        )
    except BrewNotStartedError:
        unsubscribe()
        _send_error(
            connection, msg_id, "brew_not_started", "The batch has no started brew"
        )
        return
    except CommandUnavailable:
        unsubscribe()
        _send_error(
            connection,
            msg_id,
            "brew_action_unavailable",
            "The brew action is unavailable",
        )
        return
    except (ValueError, OverflowError) as error:
        unsubscribe()
        _send_error(
            connection,
            msg_id,
            "invalid_brew_input",
            "Check the brew action inputs",
            _brew_input_placeholders(error),
        )
        return
    except BaseException:
        unsubscribe()
        raise

    if subscribing:
        if msg_id not in connection.subscriptions:
            return
        initial = max(result, pending or result, key=lambda state: state["revision"])
        last_revision = cast("int", initial["revision"])
        connection.send_result(msg_id)
        connection.send_event(msg_id, initial)
        pending = None
    else:
        if result.get("outcome") == "applied":
            _notify_brew_commit(
                hass, signal, msg["type"], cast("dict[str, Any]", result["state"])
            )
        connection.send_result(msg_id, result)


@websocket_api.require_admin
@websocket_api.async_response
async def _async_fermentation(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    storage = hass.data.get(STORAGE)
    if storage is None:
        _send_error(
            connection, msg["id"], "brew_unavailable", "Brew storage is unavailable"
        )
        return
    try:
        result = await async_transfer_flow(
            hass,
            storage,
            await hass.async_add_executor_job(packaged_loader),
            connection.user.id,
            msg["batch_id"],
            msg["entry_id"],
            action=msg["action"],
            language=msg.get("language", hass.config.language),
            catalog_for=_bjcp_catalog,
            expected_identity=msg.get("expected_identity"),
        )
    except ValueError as error:
        _send_error(connection, msg["id"], "invalid_brew_input", str(error))
        return
    if msg["action"] == "status":
        connection.send_result(msg["id"], result)
        return
    state = await _async_brew_state(
        hass,
        storage,
        lambda store, prepare: run_brew_command(
            store,
            packaged_loader(),
            {"type": "brewery/brews/get", "batch_id": msg["batch_id"]},
            ZoneInfo(hass.config.time_zone),
            prepare_current=prepare,
        ),
    )
    _notify_brew_commit(hass, _brew_signal(msg["batch_id"]), msg["type"], state)
    connection.send_result(msg["id"], result)


def _hop_package_candidates(name: str) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for candidate in hop_candidates(name=name, ihgc=name):
        details = hop_card_details(candidate.key)
        if details is None:
            continue
        key = candidate.key
        results.append(
            {
                "key": {"source": key.source, "slug": key.slug, "version": key.version},
                "name": candidate.name,
                "countries": list(candidate.catalog_countries),
                "warning": candidate.source_warning,
                "aa_pct": details.card["aa_pct"],
            }
        )
    return results


@websocket_api.async_response
async def _async_search_hop_packages(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    result = await hass.async_add_executor_job(_hop_package_candidates, msg["name"])
    connection.send_result(msg["id"], result)


@callback
def _async_subscribe_hop_packages(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    msg_id = msg["id"]
    task: asyncio.Task[None] | None = None

    async def publish(storage: BreweryStorage | None) -> None:
        snapshot = (
            Snapshot(None, "hop_packages_unavailable")
            if storage is None
            else await storage.hop_catalog.snapshot()
        )
        if storage is hass.data.get(STORAGE):
            connection.send_event(
                msg_id, {"packages": snapshot.packages, "error": snapshot.error}
            )

    @callback
    def refresh() -> None:
        nonlocal task
        if task is not None:
            task.cancel()
        task = hass.async_create_task(
            publish(hass.data.get(STORAGE)), eager_start=False
        )

    remove_listener = async_dispatcher_connect(hass, HOP_CATALOG_SIGNAL, refresh)

    @callback
    def unsubscribe() -> None:
        remove_listener()
        if task is not None:
            task.cancel()

    connection.subscriptions[msg_id] = unsubscribe
    connection.send_result(msg_id)
    refresh()


def _hop_package_command(
    store: DocumentStore, msg: dict[str, Any]
) -> HopPackageResult | HopPlanPackage | None:
    packages = HopPackages(store, packaged_loader())
    match msg["type"]:
        case "brewery/hop_packages/preview":
            return packages.preview(
                msg["facts"],
                package_id=msg.get("package_id"),
                expected_revision=msg.get("expected_revision"),
                selection=msg.get("selection"),
                preserve_selection="selection" not in msg,
            )
        case "brewery/hop_packages/get":
            return package_result(packages.get(msg["package_id"]))
        case "brewery/hop_packages/create":
            return package_result(packages.create(msg["facts"], msg.get("selection")))
        case "brewery/hop_packages/update":
            document = packages.update(
                msg["package_id"],
                int(msg["expected_revision"]),
                msg["facts"],
                selection=msg.get("selection"),
                preserve_selection="selection" not in msg,
            )
            return package_result(document)
        case "brewery/hop_packages/delete":
            packages.delete(msg["package_id"], int(msg["expected_revision"]))
            return None
        case _:
            raise ValueError(f"Unknown hop package command {msg['type']!r}")


@websocket_api.async_response
async def _async_hop_package(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    msg_id = msg["id"]
    if (storage := hass.data.get(STORAGE)) is None:
        _send_error(
            connection,
            msg_id,
            "hop_packages_unavailable",
            "Hop package storage is unavailable",
        )
        return
    if msg["type"] == "brewery/hop_packages/list":
        snapshot = await storage.hop_catalog.snapshot(refresh=True)
        if storage is not hass.data.get(STORAGE):
            connection.send_error(
                msg_id, "hop_packages_unavailable", "Catalog was unloaded"
            )
        elif snapshot.error is not None:
            connection.send_error(msg_id, snapshot.error, "Could not read hop catalog")
        else:
            connection.send_result(msg_id, snapshot.packages)
        return
    try:
        result = await storage.async_run(partial(_hop_package_command, msg=msg))
    except RevisionConflictError as error:
        if error.current is None:
            _send_error(
                connection, msg_id, "hop_package_not_found", "Hop package was not found"
            )
        else:
            connection.send_error(
                msg_id,
                "revision_conflict",
                "Hop package revision has changed",
                translation_key="hop_package_revision_conflict",
                translation_domain="brewery",
            )
    except HopPackageNotFoundError:
        _send_error(
            connection, msg_id, "hop_package_not_found", "Hop package was not found"
        )
    except HopCardUnavailableError:
        _send_error(
            connection,
            msg_id,
            "hop_card_unavailable",
            "Selected hop card is unavailable",
        )
    except DocumentValidationError as error:
        _send_error(
            connection, msg_id, "invalid_hop_package", str(error), {"path": error.path}
        )
    except StorageFormatError as error:
        connection.send_error(msg_id, "invalid_storage", str(error))
    else:
        if storage is hass.data.get(STORAGE) and msg["type"] in (
            "brewery/hop_packages/create",
            "brewery/hop_packages/update",
            "brewery/hop_packages/delete",
        ):
            storage.hop_catalog.invalidate()
        connection.send_result(msg_id, result)


_admin_delete_hop_package = websocket_api.require_admin(_async_hop_package)


async def _carbonation_basis(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> str | None:
    if "batch_id" not in msg:
        return "beer"
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return None

    def read(store: DocumentStore) -> str | None:
        document = store.read("batch", msg["batch_id"])
        return (
            water_carbonation_basis(packaged_loader().batch_payload(document.payload))
            if document is not None
            else None
        )

    basis = await storage.async_run(read)
    if basis is None:
        connection.send_error(msg["id"], "batch_not_found", "Batch was not found")
    return basis


def _calculate_carbonation(msg: dict[str, Any], basis: str) -> dict[str, object]:
    if basis in {"unqualified_water", "unqualified_juice"}:
        return {"recommendation_reason": basis}
    raw_fraction = msg.get("co2_fraction")
    if basis == "pure_water":
        if raw_fraction is None:
            return {"recommendation_reason": "unknown_gas"}
        if isinstance(raw_fraction, bool) or not 0 <= raw_fraction <= 1:
            return {"recommendation_reason": "outside_model"}
    fraction = float(raw_fraction) if raw_fraction is not None else 0.0
    result: dict[str, object] = {}
    target = msg.get("target_vols")
    value = msg.get("temperature_c")

    def recommend(celsius: float, vols: float) -> float:
        if basis == "pure_water":
            return water_equilibrium_gauge_bar(celsius, vols, co2_fraction=fraction)
        return equilibrium_gauge_pressure(
            {"value": celsius, "unit": "C"},
            {"value": vols, "unit": "vols"},
        ).to_dict()["value"]

    if target is not None and value is not None:
        try:
            result["recommended_pressure_bar"] = recommend(value, target)
        except NoNonnegativeGaugePressure:
            result["recommendation_reason"] = "negative_pressure"
        except TypeError, ValueError:
            result["recommendation_reason"] = "outside_model"
    elif "temperatures_c" not in msg:
        result["recommendation_reason"] = "missing_inputs"
    if target is not None and "temperatures_c" in msg:
        pressures: list[float | None] = []
        for celsius in msg["temperatures_c"]:
            try:
                pressures.append(recommend(celsius, target))
            except TypeError, ValueError:
                pressures.append(None)
        result["pressure_series_bar"] = pressures
    if value is not None and "pressure_bar" in msg:
        with suppress(TypeError, ValueError):
            result["equilibrium_estimate_vols"] = (
                water_equilibrium_vols(
                    value, msg["pressure_bar"], co2_fraction=fraction
                )
                if basis == "pure_water"
                else equilibrium_carbonation_vols(
                    {"value": value, "unit": "C"},
                    GaugePressure({"value": msg["pressure_bar"], "unit": "bar"}),
                )
            )
    return result


@websocket_api.async_response
async def _async_carbonation_calculate(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    basis = await _carbonation_basis(hass, connection, msg)
    if basis is None:
        return

    connection.send_result(
        msg["id"], await hass.async_add_executor_job(_calculate_carbonation, msg, basis)
    )


@websocket_api.async_response
async def _async_forced_co2_preview(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    basis = await _carbonation_basis(hass, connection, msg)
    if basis is None:
        return
    try:
        result = await hass.async_add_executor_job(
            forced_co2_preview, msg["inputs"], basis
        )
    except (TypeError, ValueError, OverflowError) as error:
        connection.send_error(msg["id"], "invalid_carbonation", str(error))
        return
    connection.send_result(msg["id"], result)


@websocket_api.async_response
async def _async_priming_preview(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if "source_at" in msg["priming"]:
        try:
            validate_priming_source_time(msg["priming"]["source_at"], msg["started_at"])
        except ValueError:
            connection.send_result(
                msg["id"], {"model": "priming-v1", "reason": "invalid_source_time"}
            )
            return
    try:
        result = calculate_priming(
            msg["priming"], msg.get("volume_l"), msg.get("target_vols")
        )
    except ValueError as error:
        connection.send_error(msg["id"], "invalid_carbonation", str(error))
        return
    connection.send_result(msg["id"], result)


@websocket_api.async_response
async def _async_carbonation_pressure(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    device = _spunding_devices(hass).get(msg["source_id"], {})
    kind = msg["kind"]
    if kind not in {"setpoint", "reading"} or not (
        entity_id := device.get(f"{kind}_entity")
    ):
        connection.send_error(
            msg["id"], "invalid_carbonation", "Spunding entity unavailable"
        )
        return
    token = LIVE_PRESSURE_REQUEST.set(
        LivePressureRequest(
            msg["batch_id"],
            msg["session_id"],
            msg["assignment_id"],
            msg["expected_revision"],
            msg["fact_id"],
            msg.get("temperature_c"),
            msg.get("temperature_assignment_id"),
            msg.get("temperature_at"),
        )
    )
    try:
        pressure = pressure_bar(msg["pressure_bar"])
        domain, service, key = (
            ("number", "set_value", "value")
            if kind == "setpoint"
            else ("brewery", RECORD_PRESSURE, "pressure")
        )
        await hass.services.async_call(
            domain,
            service,
            {"entity_id": entity_id, key: pressure},
            blocking=True,
            context=connection.context(msg),
        )
    except Unauthorized:
        connection.send_error(
            msg["id"], "unauthorized", "Spunding entity control denied"
        )
        return
    except AssignmentConflict:
        connection.send_error(
            msg["id"], "spunding_assignment_conflict", "Spunding assignment changed"
        )
        return
    except RevisionConflictError:
        connection.send_error(msg["id"], "revision_conflict", "The batch changed")
        return
    except HomeAssistantError, ValueError:
        connection.send_error(
            msg["id"], "invalid_carbonation", "Could not publish the pressure"
        )
        return
    finally:
        LIVE_PRESSURE_REQUEST.reset(token)
    connection.send_result(msg["id"])


def _spunding_devices(hass: HomeAssistant) -> dict[str, dict[str, Any]]:
    registry = er.async_get(hass)
    devices: dict[str, dict[str, Any]] = {}
    for entry in hass.config_entries.async_entries("brewery"):
        for subentry in entry.get_subentries_of_type(SPUNDING):
            source_id = subentry.subentry_id
            device: dict[str, Any] = {"id": source_id, "name": subentry.title}
            for platform, kind in (("number", "setpoint"), ("sensor", "reading")):
                entity_id = registry.async_get_entity_id(
                    platform, "brewery", f"{source_id}_{kind}"
                )
                if entity_id is not None:
                    device[f"{kind}_entity"] = entity_id
            if (maximum := subentry.data.get(MAX_PRESSURE)) is not None:
                device["maximum_bar"] = maximum
            devices[source_id] = device
    return devices


def _regulator_intervals(batch: Batch) -> dict[str, list[dict[str, object]]]:
    now = datetime.now(UTC)
    return {
        session["id"]: [
            {
                "started_at": interval.started_at.isoformat(),
                "ended_at": interval.ended_at.isoformat(),
                "pressure_bar": interval.pressure_bar,
            }
            for interval in regulator_segments(
                (
                    RegulatorSetting(item.at, item.pressure_bar)
                    for item in carbonation_process.supply_observations(session)
                ),
                until=datetime.fromisoformat(session["ended_at"])
                if "ended_at" in session
                else now,
            )
        ]
        for session in batch.get("carbonations", ())
        if "started_at" in session
    }


def _carbonation_estimates(batch: Batch) -> tuple[dict[str, float], dict[str, str]]:
    basis = water_carbonation_basis(batch)
    estimates: dict[str, float] = {}
    reasons: dict[str, str] = {}
    for session in batch.get("carbonations", ()):
        final = session.get("final_measurements")
        if (
            "ended_at" not in session
            or not final
            or not {"pressure_bar", "temperature_c"} <= final.keys()
        ):
            continue
        key = session["id"]
        try:
            if basis == "beer":
                estimates[key] = equilibrium_carbonation_vols(
                    {"value": final["temperature_c"], "unit": "C"},
                    GaugePressure({"value": final["pressure_bar"], "unit": "bar"}),
                )
            elif basis in {"unqualified_water", "unqualified_juice"}:
                reasons[key] = basis
            elif (fraction := final.get("co2_fraction")) is None:
                reasons[key] = "unknown_gas"
            else:
                estimates[key] = water_equilibrium_vols(
                    final["temperature_c"], final["pressure_bar"], co2_fraction=fraction
                )
        except TypeError, ValueError:
            reasons[key] = "outside_model"
    return estimates, reasons


def _gas_inventory(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection
) -> list[dict[str, str | float]]:
    inventory: list[dict[str, str | float]] = []
    for state in hass.states.async_all("sensor"):
        unit = state.attributes.get("unit_of_measurement")
        if unit not in ("g", "kg"):
            continue
        entry = er.async_get(hass).async_get(state.entity_id)
        if (
            entry is None
            or entry.platform != "gas_management"
            or entry.translation_key != "gas_remaining"
            or not connection.user.permissions.check_entity(
                state.entity_id, POLICY_READ
            )
        ):
            continue
        with suppress(ValueError):
            mass_g = float(state.state) * (1000 if unit == "kg" else 1)
            if 0 <= mass_g < float("inf"):
                inventory.append({"entity_id": state.entity_id, "mass_g": mass_g})
    return inventory


def _carbonation_volume(batch: Batch) -> dict[str, float]:
    brew = batch["brew"]
    if "recipe" not in brew:
        return {}
    if brew["recipe"]["beerjson"]["type"] == "soda":
        juice = bool(brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"])
        reading = soda_mixture(brew) if juice else soda_water(brew)
        if reading is None:
            return {}
        key = "prepared_mixture_l" if juice else "prepared_water_l"
        return {key: Volume(reading.to_dict()["volume"]).magnitude_in("l")}
    if len(transfers(brew)) == 1 and (volume := transferred_volume_l(brew)) is not None:
        return {"transferred_volume_l": volume}
    return {}


@websocket_api.async_response
async def _async_carbonation(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    msg_id = msg["id"]
    if (storage := _storage(hass, connection, msg_id)) is None:
        return
    batch_id = msg["batch_id"]
    saving = msg["type"] == "brewery/carbonation/save"
    executing = msg["type"] == "brewery/carbonation/execute"
    if (saving or executing) and any(
        group.id == GROUP_ID_READ_ONLY for group in connection.user.groups
    ):
        connection.send_error(
            msg_id, "unauthorized", "Batch changes require write access"
        )
        return

    devices = _spunding_devices(hass)
    sensors = (
        {
            state.entity_id
            for state in hass.states.async_all("sensor")
            if state.attributes.get("device_class") == "temperature"
        }
        if saving or executing
        else set()
    )

    def operation(store: DocumentStore) -> dict[str, Any] | None:
        loader = packaged_loader()
        history = CarbonationSessions(store, loader)
        if executing:
            document = history.execute(
                batch_id,
                msg["session_id"],
                msg["command"],
                msg["payload"],
                expected_revision=msg["expected_revision"],
                confirm_skips=msg["confirm_skips"],
                available_valves=set(devices),
                available_sensors=sensors,
                clock=lambda: datetime.now(UTC),
            )
        elif saving:
            document = history.save(
                batch_id,
                msg["session_id"],
                msg.get("session"),
                expected_revision=msg["expected_revision"],
                available_valves=set(devices),
                available_sensors=sensors,
                forced_co2_inputs=msg.get("forced_co2_inputs"),
            )
        else:
            stored = store.read("batch", batch_id)
            if stored is None:
                return None
            document = StoredDocument(
                loader.batch_payload(stored.payload), stored.revision
            )
        for source_id, owner in history.current_owners(datetime.now(UTC)).items():
            if source_id in devices:
                devices[source_id]["occupied_by"] = owner
        estimates, estimate_reasons = _carbonation_estimates(document.payload)
        result: dict[str, object] = {
            **{
                f"{method}_processes": {
                    row["id"]: projected
                    for row in document.payload.get("carbonations", ())
                    if row["method"] == method
                    and (
                        projected := carbonation_process.projection(
                            row, datetime.now(UTC)
                        )
                    )
                    is not None
                }
                for method in ("forced", "spunding", "priming")
            },
            "supply_observations": {
                row["id"]: observations[-1].project()
                for row in document.payload.get("carbonations", ())
                if (observations := carbonation_process.supply_observations(row))
            },
            "regulator_intervals": _regulator_intervals(document.payload),
            "final_estimates_vols": estimates,
            **(
                {"final_estimate_reasons": estimate_reasons} if estimate_reasons else {}
            ),
            "batch": document.payload,
            "revision": document.revision,
            "devices": list(devices.values()),
        }
        result.update(_carbonation_volume(document.payload))
        return result

    try:
        result = await storage.async_run(operation)
    except AssignmentConflict:
        connection.send_error(
            msg_id, "spunding_assignment_conflict", "Spunding device already assigned"
        )
        return
    except RevisionConflictError:
        connection.send_error(msg_id, "revision_conflict", "The batch changed")
        return
    except StageExitConfirmationRequired:
        connection.send_error(
            msg_id, "confirmation_required", "Pressure measurement skipped"
        )
        return
    except (ValueError, KeyError) as error:
        connection.send_error(msg_id, "invalid_carbonation", str(error))
        return
    if result is None:
        connection.send_error(msg_id, "batch_not_found", "Batch not found")
    else:
        if any(
            row.get("method") == "forced" and row.get("started_at")
            for row in result["batch"].get("carbonations", ())
        ):
            result["gas_inventory"] = _gas_inventory(hass, connection)
        connection.send_result(msg_id, result)


def _command_schemas() -> dict[str, VolDictType]:
    definitions = json.loads(_SCHEMA.read_text(encoding="utf-8"))["$defs"]
    water_targets = Draft202012Validator(
        json.loads(_SCHEMA.with_name("ions.json").read_text(encoding="utf-8"))
    )

    def validate_diagnostic_targets(value: object) -> object:
        if (
            not isinstance(value, dict)
            or not water_targets.is_valid(value)
            or not all(0 <= item <= float_info.max for item in value.values())
        ):
            raise probatio.Invalid("Expected at least one finite ion target")
        return value

    def schema_validator(
        schema: dict[str, Any], message: str
    ) -> Callable[[object], object]:
        validator = Draft202012Validator(schema)

        def validate(value: object) -> object:
            if not validator.is_valid(value):
                raise probatio.Invalid(message)
            return value

        return validate

    def definition_validator(
        definition: str, message: str
    ) -> Callable[[object], object]:
        return schema_validator(
            {"$defs": definitions, "$ref": f"#/$defs/{definition}"}, message
        )

    batch = json.loads(_SCHEMA.with_name("batch.json").read_text(encoding="utf-8"))
    clarifications = batch["properties"]["clarifications"]["properties"]

    forms_path = _SCHEMA.with_name("forms.json")
    forms = json.loads(forms_path.read_text(encoding="utf-8"))

    def changes_validator(name: str) -> Callable[[object], object]:
        schema = definitions[name]
        # The request validator uses the same property constraints as the document.
        properties = {
            field: clarifications[field] if field == "milling_indices" else value
            for field, value in schema["properties"].items()
        }
        if name == "CoolingChanges":
            properties["chiller_type"] = {
                "anyOf": [clarifications["chiller_type"], {"type": "null"}]
            }
        return schema_validator({**schema, "properties": properties}, "Invalid changes")

    hop_package = json.loads(
        _SCHEMA.with_name("hop-package.json").read_text(encoding="utf-8")
    )

    process = json.loads(
        _SCHEMA.with_name("process_selection.json").read_text(encoding="utf-8")
    )

    execute_payload = definitions["CarbonationExecutePayload"]
    execute_payload_validator = schema_validator(
        {
            **execute_payload,
            "properties": {
                **execute_payload["properties"],
                "session": {"type": "object"},
            },
        },
        "Expected carbonation command parameters",
    )

    fields = {
        ("$ref", "#/$defs/CarbonationExecutePayload"): execute_payload_validator,
        ("$ref", "process_selection.json#/$defs/ProcessMode"): schema_validator(
            process["$defs"]["ProcessMode"], "Expected a supported process mode"
        ),
        (
            "$ref",
            "batch.json#/properties/clarifications/properties/process/properties/duration_seconds",
        ): schema_validator(
            clarifications["process"]["properties"]["duration_seconds"],
            "Expected a positive duration in seconds",
        ),
        ("$ref", "batch.json#/properties/carbonations/items"): dict,
        ("$ref", "#/$defs/HopPackageRevision"): definition_validator(
            "HopPackageRevision", "Expected a positive hop package revision"
        ),
        ("$ref", "hop-package.json#/$defs/HopPackageId"): schema_validator(
            hop_package["$defs"]["HopPackageId"], "Expected a hop package UUID"
        ),
        ("$ref", "hop-package.json#/$defs/HopPackageFacts"): dict,
        ("$ref", "brew.json#/$defs/ActualHop"): dict,
        ("$ref", "hop-package.json#/$defs/HopPackageSelection"): probatio.Any(
            dict, None
        ),
        ("$ref", "#/$defs/ManualHopAdditions"): [dict],
        ("$ref", "#/$defs/HopPlanPackageRevisions"): definition_validator(
            "HopPlanPackageRevisions",
            "Expected positive revisions for selected hop packages",
        ),
        ("$ref", "#/$defs/CoolingChanges"): changes_validator("CoolingChanges"),
        ("$ref", "#/$defs/GrainChanges"): changes_validator("GrainChanges"),
        ("$ref", "#/$defs/SelectedPreparationTasks"): definition_validator(
            "SelectedPreparationTasks", "Expected distinct preparation task kinds"
        ),
        ("$ref", "#/$defs/SelectedInstruments"): definition_validator(
            "SelectedInstruments", "Expected a list of distinct instrument names"
        ),
        ("type", "string"): str,
        ("type", "integer"): int,
        ("type", "boolean"): bool,
        ("type", "number"): probatio.Any(int, float),
        (
            "$ref",
            "batch.json#/properties/carbonations/items/properties/forced_co2/properties/inputs",
        ): schema_validator(
            batch["properties"]["carbonations"]["items"]["properties"]["forced_co2"][
                "properties"
            ]["inputs"],
            "Expected forced CO₂ balance inputs",
        ),
        (
            "$ref",
            "batch.json#/properties/carbonations/items/properties/priming",
        ): schema_validator(
            batch["properties"]["carbonations"]["items"]["properties"]["priming"],
            "Expected priming inputs",
        ),
        ("$ref", "#/$defs/CarbonationTemperatureSeries"): schema_validator(
            definitions["CarbonationTemperatureSeries"],
            "Expected up to 256 temperatures",
        ),
        ("$ref", "#/$defs/WaterCalculationRequest"): schema_validator(
            definitions["WaterCalculationRequest"],
            "Expected a list of preferred salt forms",
        ),
        ("$ref", "#/$defs/WaterTargetValues"): dict,
        ("$ref", "ions.json"): validate_diagnostic_targets,
        ("$ref", "#/$defs/WaterPlanAcceptance"): definition_validator(
            "WaterPlanAcceptance", "Expected a water calculation with confirmation"
        ),
        ("$ref", "#/$defs/ExpectedKettleResidualUpdate"): probatio.Any(
            int, float, None
        ),
        ("$ref", "#/$defs/WaterPlanUpdate"): definition_validator(
            "WaterPlanUpdate", "Expected a water calculation with confirmation"
        ),
        (
            "$ref",
            "batch.json#/properties/clarifications/properties/milling_indices",
        ): schema_validator(
            clarifications["milling_indices"],
            "Expected a list of distinct grain indices",
        ),
        (
            "$ref",
            "batch.json#/properties/clarifications/properties/chiller_type",
        ): schema_validator(
            clarifications["chiller_type"], "Expected a recognized chiller type"
        ),
        (
            "$ref",
            "batch.json#/properties/clarifications/properties/mash_ph_target",
        ): schema_validator(
            clarifications["mash_ph_target"], "Expected two pH limits from 0 to 14"
        ),
        ("$ref", "forms.json#/$defs/FormValues"): schema_validator(
            {**forms, "$ref": "#/$defs/FormValues"}, "Expected declarative form values"
        ),
    }
    schemas: dict[str, VolDictType] = {}
    for command, contract in definitions["Commands"]["properties"].items():
        request = contract["properties"]["request"]
        properties = request["properties"]
        required = set(request["required"])
        if not required <= properties.keys() or any(
            len(field) != 1 or next(iter(field.items())) not in fields
            for field in properties.values()
        ):
            raise ValueError(f"{command}: unsupported request fields")
        schemas[command] = {
            "type": command,
            **{
                (
                    probatio.Required(name)
                    if name in required
                    else probatio.Optional(name)
                ): fields[next(iter(field.items()))]
                for name, field in properties.items()
            },
        }
    return schemas


async def async_register_commands(hass: HomeAssistant) -> None:
    """Register handlers with request validators from the shared contract."""
    handlers = {
        "brewery/hop_packages/search": _async_search_hop_packages,
        "brewery/hop_packages/preview": _async_hop_package,
        "brewery/hop_packages/list": _async_hop_package,
        "brewery/hop_packages/subscribe": _async_subscribe_hop_packages,
        "brewery/hop_packages/get": _async_hop_package,
        "brewery/hop_packages/create": _async_hop_package,
        "brewery/hop_packages/update": _async_hop_package,
        "brewery/hop_packages/delete": _admin_delete_hop_package,
        "brewery/recipes/preview": _async_preview,
        "brewery/recipes/import": _async_import,
        "brewery/recipes/reimport": _async_reimport,
        "brewery/recipes/set_water_targets": _async_set_water_targets,
        "brewery/recipes/diagnose_water_targets": _async_diagnose_water_targets,
        "brewery/recipes/list": _async_list,
        "brewery/catalog/subscribe": _async_subscribe_catalog,
        "brewery/recipes/delete": _async_delete_recipe,
        "brewery/recipes/get": _async_get,
        "brewery/recipes/export": _async_export,
        "brewery/batches/export": _async_export,
        "brewery/batches/create_recipe": _async_export,
        "brewery/batches/create_form": _async_planning,
        "brewery/batches/list": _async_planning,
        "brewery/batches/get": _async_planning,
        "brewery/batches/create": _async_planning,
        "brewery/batches/delete": _admin_delete_batch,
        "brewery/batches/reschedule": _async_planning,
        "brewery/batches/save_hop_plan": _async_planning,
        "brewery/batches/preview_hop_calculation": _async_planning,
        "brewery/batches/search_hop_calculation": _async_planning,
        "brewery/batches/range_hop_calculation": _async_planning,
        "brewery/batches/calculate_current_hop_range": _async_planning,
        "brewery/batches/cancel_hop_range": _async_planning,
        "brewery/batches/confirm_process": _async_planning,
        "brewery/batches/set_water_volumes": _async_planning,
        "brewery/batches/preview_grain": _async_planning,
        "brewery/batches/send_preparation": _async_preparation,
        "brewery/batches/set_mash_ph_target": _async_planning,
        "brewery/batches/patch_cooling": _async_planning,
        "brewery/batches/patch_grain": _async_planning,
        "brewery/batches/set_cooling": _async_planning,
        "brewery/batches/set_grain": _async_planning,
        "brewery/batches/preview_scaling": _async_planning,
        "brewery/batches/preview_draft_water_plan": _async_planning,
        "brewery/batches/preview_water_plan": _async_planning,
        "brewery/batches/accept_water_plan": _async_planning,
        "brewery/batches/start": _async_planning,
        "brewery/carbonation/get": _async_carbonation,
        "brewery/carbonation/save": _async_carbonation,
        "brewery/carbonation/execute": _async_carbonation,
        "brewery/carbonation/calculate": _async_carbonation_calculate,
        "brewery/carbonation/priming_preview": _async_priming_preview,
        "brewery/carbonation/forced_co2_preview": _async_forced_co2_preview,
        "brewery/carbonation/pressure": _async_carbonation_pressure,
        "brewery/brews/get": _async_brew,
        "brewery/brews/report": _async_brew,
        "brewery/brews/preview_gravity_raise": _async_brew,
        "brewery/brews/calculate_hop_refinement": _async_calculate_hop_refinement,
        "brewery/brews/apply_hop_refinement": _async_mutate_hop_refinement,
        "brewery/brews/reset_hop_refinement": _async_mutate_hop_refinement,
        "brewery/brews/calculate_factual_ibu": _async_brew,
        "brewery/brews/fermentation": _async_fermentation,
        "brewery/brews/subscribe": _async_brew,
        "brewery/brews/subscribe_active": _async_subscribe_active,
        "brewery/brews/historical_actions": _async_brew,
        "brewery/brews/execute": _async_brew,
        "brewery/brews/correct_entry": _async_brew,
        "brewery/brews/delete_entry": _async_brew,
        "brewery/brews/add_historical": _async_brew,
    }
    schemas = await hass.async_add_executor_job(_command_schemas)
    if schemas.keys() != handlers.keys():
        raise ValueError("WebSocket handlers and command schemas must match")
    # HA attaches command metadata to each registered callable.
    for command, handler in handlers.items():
        websocket_api.async_register_command(
            hass, websocket_api.websocket_command(schemas[command])(partial(handler))
        )
