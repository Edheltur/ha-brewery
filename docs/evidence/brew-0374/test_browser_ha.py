# ruff: noqa: S101
"""Reproduce the local Chromium check against registered HA WS handlers."""

import asyncio
import json
from pathlib import Path

from aiohttp import web
from test_ws_hop_calculation import HopCalculationWebSocketTest


class BrowserHopFlow(HopCalculationWebSocketTest):
    """Forward browser messages through the existing HA test connection."""

    async def test_real_ha(self):
        """Compare proposal, preview, range, Save and get."""
        draft, recipe = await self._draft(pre_boil_l=31.5)
        batch = draft["batch_id"]
        cooling = await self._batch_command(
            "patch_cooling",
            batch_id=batch,
            expected_revision=draft["expected_revision"],
            changes={"chiller_type": "immersion"},
        )
        assert cooling["success"], cooling
        draft["expected_revision"] = cooling["result"]["revision"]
        saved = await self._batch_command("save_hop_plan", **draft)
        assert saved["success"], saved
        calls = []
        lock = asyncio.Lock()

        def remap(value, old, new):
            return json.loads(
                json.dumps(value).replace(json.dumps(old), json.dumps(new))
            )

        async def rpc(request):
            message = await request.json()
            command = message.pop("type").rsplit("/", 1)[-1]
            message = remap(remap(message, "batch-1", batch), "stout", recipe)
            async with lock:
                reply = await self._batch_command(command, reply_timeout=20, **message)
            calls.append((command, message, reply))
            mapped = remap(remap(reply, batch, "batch-1"), recipe, "stout")
            return web.json_response(mapped)

        app = web.Application()
        app.router.add_post("/rpc", rpc)
        runner = web.AppRunner(app)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        server = web.TCPSite(runner, "127.0.0.1", 48188)
        await server.start()
        p = await asyncio.create_subprocess_exec(
            "node", str(Path(__file__).with_name("browser-ha.cjs"))
        )
        assert await asyncio.wait_for(p.wait(), 100) == 0
        by_type = {}
        for command, request, reply in calls:
            by_type.setdefault(command, []).append((request, reply))
        assert len(by_type["search_hop_calculation"]) == 1
        assert len(by_type["save_hop_plan"]) == 1
        original = by_type["preview_hop_calculation"][0][1]["result"]
        selected = by_type["search_hop_calculation"][0][1]["result"]["recommendation"]
        updated = by_type["preview_hop_calculation"][-1][1]["result"]
        request, response = by_type["save_hop_plan"][0]
        readback = by_type["get"][-1][1]["result"]
        plan = readback["batch"]["hop_plan"]
        assert updated["target"] == original["target"]
        assert selected["actual_forecast"] == updated["current"]
        assert request["confirmation_id"] == updated["confirmation_id"]
        assert [row["grams"] for row in plan["additions"]] == selected["grams"]
        assert plan["forecast"]["baseline_ibu"] == updated["current"]["ibu_42"]
        assert plan["target_ibu"] == original["target"]["ibu_42"]
        assert response["result"]["batch"] == readback["batch"]
        bounds = by_type["calculate_current_hop_range"][-1][1]["result"]["current"]
        assert plan["forecast"]["range"] == {
            **bounds["bounds"],
            "coverage": bounds["coverage"],
        }
        print(  # noqa: T201
            json.dumps(
                {
                    "proposal": selected,
                    "preview_baseline": updated["current"]["ibu_42"],
                    "preview_target": updated["target"]["ibu_42"],
                    "range": bounds,
                    "save": response["result"]["batch"]["hop_plan"]["forecast"],
                    "get": plan["forecast"],
                    "save_target": response["result"]["batch"]["hop_plan"][
                        "target_ibu"
                    ],
                    "get_target": plan["target_ibu"],
                    "writes": len(by_type["save_hop_plan"]),
                }
            )
        )
