"""Expose the recipe catalog through Home Assistant WebSocket commands."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from functools import cache
from typing import TYPE_CHECKING, Any

import probatio
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.util.hass_dict import HassKey

from ..documents.beerjson_import import load_recipes
from ..documents.recipe_catalog import RecipeCatalog
from ..documents.schema_loader import DocumentLoader, DocumentValidationError
from ..domain.storage.sqlite import RevisionConflictError

if TYPE_CHECKING:
    from ..domain.storage.sqlite import DocumentStore, StoredDocument
    from .storage import BreweryStorage

STORAGE = HassKey["BreweryStorage"]("brewery_storage")
_DOCUMENT = probatio.Required("document")


@cache
def _loader() -> DocumentLoader:
    return DocumentLoader()


def _catalog(store: DocumentStore) -> RecipeCatalog:
    return RecipeCatalog(store, _loader())


def _recipe_result(document: StoredDocument) -> dict[str, object]:
    return {"recipe": document.payload, "revision": document.revision}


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


def _preview(document: str) -> list[dict[str, object]]:
    return [
        {"position": position, "name": recipe["name"]}
        for position, recipe in enumerate(load_recipes(document, loader=_loader()))
    ]


@websocket_api.websocket_command({"type": "brewery/recipes/preview", _DOCUMENT: str})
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


@websocket_api.websocket_command(
    {
        "type": "brewery/recipes/import",
        _DOCUMENT: str,
        probatio.Required("position"): int,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def _async_import(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    try:
        document = await storage.async_run(
            lambda store: _catalog(store).import_new(msg["document"], msg["position"])
        )
    except DocumentValidationError as error:
        _invalid_document(connection, msg["id"], error)
        return
    connection.send_result(msg["id"], _recipe_result(document))


@websocket_api.websocket_command(
    {
        "type": "brewery/recipes/reimport",
        _DOCUMENT: str,
        probatio.Required("position"): int,
        probatio.Required("recipe_id"): str,
        probatio.Required("expected_revision"): int,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def _async_reimport(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    try:
        document = await storage.async_run(
            lambda store: _catalog(store).reimport(
                msg["recipe_id"],
                msg["document"],
                msg["position"],
                expected_revision=msg["expected_revision"],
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
    connection.send_result(msg["id"], _recipe_result(document))


@websocket_api.websocket_command({"type": "brewery/recipes/list"})
@websocket_api.async_response
async def _async_list(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    documents = await storage.async_run(lambda store: _catalog(store).list())
    connection.send_result(msg["id"], [_recipe_result(doc) for doc in documents])


@websocket_api.websocket_command(
    {"type": "brewery/recipes/get", probatio.Required("recipe_id"): str}
)
@websocket_api.async_response
async def _async_get(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    if (storage := _storage(hass, connection, msg["id"])) is None:
        return
    document = await storage.async_run(
        lambda store: _catalog(store).read(msg["recipe_id"])
    )
    if document is None:
        _send_error(connection, msg["id"], "recipe_not_found", "Recipe was not found")
        return
    connection.send_result(msg["id"], _recipe_result(document))


@callback
def async_register_commands(hass: HomeAssistant) -> None:
    """Register the supported catalog commands."""
    for command in (
        _async_preview,
        _async_import,
        _async_reimport,
        _async_list,
        _async_get,
    ):
        websocket_api.async_register_command(hass, command)
