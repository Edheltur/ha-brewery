"""Resolve selected preparation and send it to Home Assistant Local to-do."""

# ruff: noqa: TID252

import asyncio
import json
import logging
from decimal import ROUND_HALF_UP, Decimal, localcontext
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING, cast

from homeassistant.auth.permissions.const import POLICY_CONTROL
from homeassistant.config_entries import SOURCE_USER
from homeassistant.exceptions import HomeAssistantError, Unauthorized
from homeassistant.helpers import entity_registry as er
from homeassistant.util import slugify
from homeassistant.util.hass_dict import HassKey

from ..documents.batch_planning import BatchPlanning, BatchStartedError
from ..documents.process_registry import select_process, supports_planned_cooling
from ..documents.recipe_catalog import RecipeCatalog, RecipeNotFoundError
from ..domain.calculations.preparation import preparation_tasks
from ..domain.storage.sqlite import RevisionConflictError, StoredDocument
from .planning import BatchNotFoundError

if TYPE_CHECKING:
    from typing import Any

    from homeassistant.auth.models import User
    from homeassistant.core import Context, HomeAssistant

    from ..documents.schema_loader import DocumentLoader
    from ..domain.calculations.preparation import PreparationSuggestion
    from ..domain.storage.sqlite import DocumentStore
    from ..models.generated.websocket import PreparationSendResult

_LOGGER = logging.getLogger(__name__)
_DOMAIN = "local_todo"
_LIST_NAME = "Пивоварение"
_LIST_KEY = slugify(_LIST_NAME)
_LOCK: HassKey[asyncio.Lock] = HassKey("brewery_preparation_list_lock")


def selected_preparation(
    store: DocumentStore, loader: DocumentLoader, msg: dict[str, Any]
) -> list[PreparationSuggestion]:
    """Read the exact batch and recipe revisions the sender saw."""
    with store.read_transaction():
        document = BatchPlanning(store, loader).read(msg["batch_id"])
        if document is None:
            raise BatchNotFoundError(msg["batch_id"])
        batch = document.payload
        if document.revision != msg["expected_revision"]:
            raise RevisionConflictError(
                msg["expected_revision"], StoredDocument(dict(batch), document.revision)
            )
        brew = batch["brew"]
        if "recipe_id" not in brew:
            raise BatchStartedError(msg["batch_id"])
        recipe = RecipeCatalog(store, loader).read(brew["recipe_id"])
        if recipe is None:
            raise RecipeNotFoundError(brew["recipe_id"])
        if recipe.revision != msg["expected_recipe_revision"]:
            raise RevisionConflictError(
                msg["expected_recipe_revision"],
                StoredDocument(dict(recipe.payload), recipe.revision),
            )
        selected = select_process(
            loader,
            recipe.payload,
            recipe.revision,
            batch.get("clarifications", {}).get("process"),
        )
    tasks = [
        task
        for task in preparation_tasks(
            batch, recipe.payload, cooling=supports_planned_cooling(selected.selection)
        )
        if task.kind in msg["selected"]
    ]
    if len(tasks) != len(msg["selected"]):
        raise RevisionConflictError(
            msg["expected_revision"], StoredDocument(dict(batch), document.revision)
        )
    return tasks


@cache
def _templates(locale: str) -> dict[str, str]:
    path = Path(__file__).resolve().parents[1] / "data" / "locales" / f"{locale}.json"
    catalog = json.loads(path.read_text(encoding="utf-8"))
    return cast("dict[str, str]", catalog["tasks"]["preparation"])


async def _async_list_entity(hass: HomeAssistant, user: User) -> str | None:
    async with hass.data.setdefault(_LOCK, asyncio.Lock()):
        entries = hass.config_entries
        # The Local to-do flow fixes the storage key at creation, independently of names
        # subsequently edited in the config entry or the entity registry.
        for create in (True, False):
            for entry in entries.async_entries(_DOMAIN):
                if entry.data.get("storage_key") == _LIST_KEY:
                    return er.async_get(hass).async_get_entity_id(
                        "todo", _DOMAIN, entry.entry_id
                    )
            if create and user.is_admin:
                await entries.flow.async_init(
                    _DOMAIN,
                    context={"source": SOURCE_USER},
                    data={"todo_list_name": _LIST_NAME},
                )
    return None


async def async_send_preparation(
    hass: HomeAssistant,
    user: User,
    context: Context,
    tasks: list[PreparationSuggestion],
) -> PreparationSendResult:
    """Send each row separately and report its confirmed service outcome."""
    result: PreparationSendResult = {"added": [], "failed": [], "uncertain": []}
    if not tasks:
        return result

    language = hass.config.language.replace("_", "-").split("-")[0].lower()
    locale = "ru" if language == "ru" else "en"
    templates = await hass.async_add_executor_job(_templates, locale)
    try:
        entity_id = await _async_list_entity(hass, user)
    except HomeAssistantError:
        _LOGGER.exception("Could not set up the brewery preparation list")
        entity_id = None
    if entity_id is None or not user.permissions.check_entity(
        entity_id, POLICY_CONTROL
    ):
        result["failed"] = [task.kind for task in tasks]
        return result
    result["entity_id"] = entity_id

    for task in tasks:
        state = hass.states.get(entity_id)
        if state is None or state.state == "unavailable":
            result["failed"].append(task.kind)
            continue
        service_data = {
            "entity_id": entity_id,
            "item": templates[task.kind].format_map({"recipe_name": task.recipe_name}),
        }
        if task.due_date is not None:
            service_data["due_date"] = task.due_date
        if task.water_l is not None:
            with localcontext(rounding=ROUND_HALF_UP):
                amount = (
                    format(Decimal(str(task.water_l)), ".2f").rstrip("0").rstrip(".")
                )
            service_data["description"] = (
                f"{amount.replace('.', ',')} л" if locale == "ru" else f"{amount} L"
            )
        try:
            await hass.services.async_call(
                "todo", "add_item", service_data, blocking=True, context=context
            )
        except Unauthorized:
            result["failed"].append(task.kind)
        except Exception:
            # Local to-do may mutate its calendar before raising a save error.
            _LOGGER.warning(
                "Unconfirmed outcome for preparation task %s", task.kind, exc_info=True
            )
            result["uncertain"].append(task.kind)
        else:
            result["added"].append(task.kind)
    return result
