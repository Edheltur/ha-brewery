"""Bridge local Chromium to the registered Home Assistant WebSocket handlers."""

import asyncio
import json
import sys
from contextlib import suppress
from unittest.mock import AsyncMock

from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er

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
