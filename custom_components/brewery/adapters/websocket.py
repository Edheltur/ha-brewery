"""Expose the recipe catalog through Home Assistant WebSocket commands."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
import json
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING, Any

import probatio
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant
from homeassistant.util.hass_dict import HassKey

from ..documents.beerjson_import import load_recipes
from ..documents.recipe_catalog import RecipeCatalog
from ..documents.schema_loader import DocumentLoader, DocumentValidationError
from ..domain.calculations.recipe_style import recipe_style_ranges
from ..domain.storage.sqlite import RevisionConflictError

if TYPE_CHECKING:
    from homeassistant.helpers.typing import VolDictType

    from ..domain.storage.sqlite import DocumentStore, StoredDocument
    from ..models.generated.bjcp import BjcpCatalog
    from ..models.generated.recipe import Recipe
    from ..models.generated.websocket import RecipePreview, RecipeResult
    from .storage import BreweryStorage

STORAGE = HassKey["BreweryStorage"]("brewery_storage")
_SCHEMA = Path(__file__).resolve().parents[1] / "schemas" / "websocket.json"


@cache
def _loader() -> DocumentLoader:
    return DocumentLoader()


@cache
def _bjcp_catalog() -> BjcpCatalog:
    path = Path(__file__).resolve().parents[1] / "data" / "bjcp-2021.json"
    return _loader().bjcp(path.read_text(encoding="utf-8"))


def _catalog(store: DocumentStore) -> RecipeCatalog:
    return RecipeCatalog(store, _loader())


def _recipe_result(document: StoredDocument[Recipe]) -> RecipeResult:
    return {"recipe": document.payload, "revision": document.revision}


def _read_recipe_result(store: DocumentStore, recipe_id: str) -> RecipeResult | None:
    document = _catalog(store).read(recipe_id)
    if document is None:
        return None
    result = _recipe_result(document)
    beerjson = document.payload["beerjson"]
    if "style" in beerjson:
        ranges = recipe_style_ranges(beerjson, _bjcp_catalog())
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
    _send_error(
        connection,
        msg_id,
        "invalid_document",
        f"Invalid BeerJSON at {error.path}",
        {"path": error.path},
    )


def _preview(document: str) -> list[RecipePreview]:
    return [
        {"position": position, "name": recipe["name"]}
        for position, recipe in enumerate(load_recipes(document, loader=_loader()))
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


@websocket_api.require_admin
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


@websocket_api.require_admin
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
async def _async_list(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    results = await storage.async_run(
        lambda store: [_recipe_result(document) for document in _catalog(store).list()]
    )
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


def _command_schemas() -> dict[str, VolDictType]:
    definitions = json.loads(_SCHEMA.read_text(encoding="utf-8"))["$defs"]
    fields = {"string": str, "integer": int}
    schemas: dict[str, VolDictType] = {}
    for command, contract in definitions["Commands"]["properties"].items():
        request = contract["properties"]["request"]
        properties = request["properties"]
        if set(properties) != set(request["required"]) or any(
            field.keys() != {"type"} for field in properties.values()
        ):
            raise ValueError(f"{command}: expected required primitive request fields")
        schemas[command] = {
            "type": command,
            **{
                probatio.Required(name): fields[field["type"]]
                for name, field in properties.items()
            },
        }
    return schemas


async def async_register_commands(hass: HomeAssistant) -> None:
    """Register catalog handlers with request validators from the shared contract."""
    handlers = {
        "brewery/recipes/preview": _async_preview,
        "brewery/recipes/import": _async_import,
        "brewery/recipes/reimport": _async_reimport,
        "brewery/recipes/list": _async_list,
        "brewery/recipes/get": _async_get,
    }
    schemas = await hass.async_add_executor_job(_command_schemas)
    if schemas.keys() != handlers.keys():
        raise ValueError("WebSocket handlers and command schemas must match")
    for command, handler in handlers.items():
        websocket_api.async_register_command(
            hass, websocket_api.websocket_command(schemas[command])(handler)
        )
