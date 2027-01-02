"""Bridge local Chromium to the registered Home Assistant WebSocket handlers."""

import asyncio
import json
import sys
from contextlib import suppress
from unittest.mock import AsyncMock

from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er

from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.catalog_projection import batch_summary
from tests.test_ws_soda import SodaWebSocketTest


async def main():
    test = SodaWebSocketTest()
    await test.asyncSetUp()
    test.hass.config_entries.async_wait_initialized = AsyncMock()
    test.hass.config_entries.async_entries = lambda _domain: []
    dr.async_setup(test.hass)
    await dr.async_load(test.hass, load_empty=True)
    await er.async_load(test.hass, load_empty=True)

    async def request(message):
        if message["type"] == "fixture/carbonation/legacy":

            def seed(store):
                with store.transaction():
                    stored = store.read("batch", message["batch_id"])
                    batch = stored.payload
                    batch.setdefault("carbonations", []).append(
                        {
                            "id": "legacy",
                            "method": "forced",
                            "destination": "Legacy keg",
                            "started_at": "2026-12-27T12:00:00Z",
                            "facts": [
                                {
                                    "id": "legacy-pressure",
                                    "kind": "pressure_reading",
                                    "at": "2026-12-27T12:01:00Z",
                                    "pressure_bar": 0.8,
                                }
                            ],
                        }
                    )
                    store.replace(
                        "batch",
                        batch["id"],
                        batch,
                        summary=batch_summary(batch),
                        expected_revision=stored.revision,
                    )

            await test.hass.data[STORAGE].async_run(seed)
            return {"success": True}
        _, namespace, action = message.pop("type").split("/")
        return await test._command(action, namespace=namespace, **message)

    try:
        while True:
            content = await asyncio.to_thread(input)
            sys.stdout.write(json.dumps(await request(json.loads(content))) + "\n")
            sys.stdout.flush()
    finally:
        await test.hass.async_stop(force=True)
        test.doCleanups()


if __name__ == "__main__":
    with suppress(EOFError):
        asyncio.run(main())
