import asyncio
import json
import logging
import sqlite3
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from sqlite3 import OperationalError
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock, patch

from homeassistant.auth.models import User
from homeassistant.components.websocket_api import (
    ActiveConnection,
)
from homeassistant.components.websocket_api.http import WebSocketAdapter
from homeassistant.core import HomeAssistant

from custom_components import brewery
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
)
from scripts.catalog_validation.schemas import SCHEMAS

_RECIPE_NOTES = SCHEMAS.parents[2] / "frontend/tests/fixtures/recipe-notes.json"

_START_MASH = (
    "prepare_grain",
    "prepare_brewery",
    "prepare_instruments",
    "start_mash_water_heating",
    "start_mashing",
)


async def receive(
    queue: asyncio.Queue[bytes | str | dict], *, reply_timeout: float = 5
) -> dict[str, Any]:
    message = await asyncio.wait_for(queue.get(), timeout=reply_timeout)
    return message if isinstance(message, dict) else json.loads(message)


class DelayedStorageReply:
    """Capture a completed operation and pause delivery of its result once."""

    def __init__(
        self,
        run: Callable[..., Awaitable[Any]],
        captured: asyncio.Event,
        release: asyncio.Event,
    ) -> None:
        self.run = run
        self.captured = captured
        self.release = release
        self.pause_next = True

    async def hold_reply(self, operation: Any) -> Any:
        pause = self.pause_next
        self.pause_next = False
        result = await self.run(operation)
        if pause:
            self.captured.set()
            await asyncio.wait_for(self.release.wait(), timeout=10)
        return result


class WebSocketTestCase(IsolatedAsyncioTestCase):
    _logger = logging.getLogger(__name__)

    async def asyncSetUp(self) -> None:
        self.directory = self.enterContext(TemporaryDirectory())
        self.original = json.loads((SCHEMAS / "recipe.json").read_text())["examples"][
            0
        ]["beerjson"]
        await self._start()

    async def _start(self) -> None:
        self.hass = HomeAssistant(self.directory)
        self.addAsyncCleanup(self.hass.async_stop, force=True)
        self.hass.http = SimpleNamespace(async_register_static_paths=AsyncMock())
        # Entity platform lifecycle is covered by the native HA spunding tests.
        self.hass.config_entries = SimpleNamespace(
            async_forward_entry_setups=AsyncMock(),
            async_unload_platforms=AsyncMock(return_value=True),
        )
        self.entry = SimpleNamespace(async_on_unload=Mock(), add_update_listener=Mock())
        self.assertTrue(await brewery.async_setup(self.hass, {}))
        self.hass.http.async_register_static_paths.assert_awaited_once()
        self.assertTrue(await brewery.async_setup_entry(self.hass, self.entry))
        self.client = self._connect(admin=True)

    def _connect(self, *, admin: bool) -> ActiveConnection:
        self.replies: asyncio.Queue[bytes | str | dict] = asyncio.Queue()
        return ActiveConnection(
            WebSocketAdapter(self._logger, {"connid": "test"}),
            self.hass,
            self.replies.put_nowait,
            User(name="Brewer", perm_lookup=None, is_owner=admin, is_active=True),
            refresh_token=None,
            remote=None,
        )

    async def _command(
        self,
        endpoint: str,
        *,
        namespace: str = "recipes",
        reply_timeout: float = 5,
        **fields: object,
    ) -> dict:
        msg_id = self.client.last_id + 1
        self.client.async_handle(
            {"id": msg_id, "type": f"brewery/{namespace}/{endpoint}", **fields}
        )
        response = await receive(self.replies, reply_timeout=reply_timeout)
        self.assertEqual(response["id"], msg_id)
        return response

    async def _execute_brew(
        self,
        batch_id: str,
        action: str,
        *,
        expected_revision: int,
        confirm_skips: bool,
        values: dict[str, object],
    ) -> dict:
        return await self._command(
            "execute",
            namespace="brews",
            batch_id=batch_id,
            action=action,
            expected_revision=expected_revision,
            confirm_skips=confirm_skips,
            values=values,
        )

    def _document(self, *recipes: dict) -> str:
        return json.dumps({"beerjson": {"version": 2.06, "recipes": recipes}})

    @staticmethod
    def _recipe_entry(result: dict, glass: str = "pint") -> dict:
        recipe = result["recipe"]
        beerjson = recipe["beerjson"]
        entry = {
            "id": recipe["id"],
            "revision": result["revision"],
            "name": beerjson["name"],
            "glass": glass,
        }
        if "style" in beerjson:
            entry["style"] = beerjson["style"]["name"]
        for key in ("alcohol_by_volume", "color_estimate"):
            if key in beerjson:
                entry[key] = beerjson[key]
        if "ibu_estimate" in beerjson:
            entry["ibu"] = beerjson["ibu_estimate"]["value"]
        return entry

    async def _batch_command(self, command: str, **fields: object) -> dict:
        return await self._command(command, namespace="batches", **fields)

    async def _import_plannable_recipe(self) -> str:
        recipe = {
            name: value for name, value in self.original.items() if name != "mash"
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        return imported["result"]["recipe"]["id"]

    async def _create_batch_id(self, recipe_id: str, planned_at: str) -> str:
        result = await self._batch_command(
            "create",
            recipe_id=recipe_id,
            planned_at=planned_at,
            mash_water_volume=10,
            sparge_water_volume=0,
            sparge_water_reserve_volume=2,
        )
        self.assertTrue(result["success"], result)
        return result["result"]["batch"]["id"]

    async def _start_brew_for_ws(
        self,
        *,
        sparge: float = 0,
        mash: float = 10.1,
        recipe_id: str | None = None,
        instruments: tuple[str, ...] = ("hydrometer_sg_20c",),
    ) -> dict[str, Any]:
        if recipe_id is None:
            recipe_id = await self._import_plannable_recipe()
        created = (
            await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-12-07T10:00:00Z",
                mash_water_volume=mash,
                sparge_water_volume=sparge,
                sparge_water_reserve_volume=2,
            )
        )["result"]
        return (
            await self._batch_command(
                "start",
                batch_id=created["batch"]["id"],
                expected_revision=created["revision"],
                expected_recipe_revision=1,
                instruments=list(instruments),
            )
        )["result"]

    @contextmanager
    def _failed_commit(self) -> Iterator[None]:
        original_transaction = DocumentStore.transaction

        @contextmanager
        def fail_commit(store: DocumentStore) -> Iterator[None]:
            with original_transaction(store):
                yield
                raise OperationalError("simulated commit failure")

        with patch.object(DocumentStore, "transaction", fail_commit):
            yield

    @contextmanager
    def _denied_sqlite_commit(self) -> Iterator[None]:
        connect = sqlite3.connect

        def reject_commit(*args, **kwargs):
            connection = connect(*args, **kwargs)

            def authorize(action, first, *_):
                if action == sqlite3.SQLITE_TRANSACTION and first == "COMMIT":
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK

            connection.set_authorizer(authorize)
            return connection

        with patch.object(sqlite3, "connect", reject_commit):
            yield
