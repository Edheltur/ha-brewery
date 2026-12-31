"""Run the full planning WS benchmark against an isolated loopback HA."""

import argparse
import asyncio
import json
from collections import defaultdict
from copy import deepcopy
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import thread_time
from unittest.mock import patch

from aiohttp import ClientSession, ClientWebSocketResponse
from homeassistant import auth, loader
from homeassistant.bootstrap import async_load_base_functionality
from homeassistant.components import websocket_api
from homeassistant.config_entries import ConfigEntries, ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component

from custom_components import brewery
from custom_components.brewery.adapters import websocket
from custom_components.brewery.documents.batch_planning import BatchPlanning
from scripts.benchmark_hop_planning_ws import _authenticate, _request, measure
from tests.brew_fixtures import (
    magnum_reconstruction_package,
    magnum_reconstruction_recipe,
)

_FIXTURE = (
    Path(__file__).resolve().parents[1]
    / "custom_components/brewery/schemas/recipe.json"
)
_CASES = (
    ("ordinary", 2, 20, 10, "plate"),
    ("many_packages", 24, 3, 10, "plate"),
    ("saturation", 2, 600, 10, "plate"),
    ("slow_search", 1, 20, 0.01, "immersion"),
)


class _Setup:
    def __init__(self, socket: ClientWebSocketResponse, recipe: dict) -> None:
        self.socket = socket
        self.recipe = recipe
        self.msg_id = 0

    async def command(self, kind: str, **fields: object) -> dict:
        self.msg_id += 1
        _, reply = await _request(
            self.socket, self.msg_id, {"type": f"brewery/{kind}", **fields}
        )
        if not reply["success"]:
            raise RuntimeError(f"{kind}: {reply['error']}")
        return reply["result"]

    async def case(
        self, name: str, count: int, grams: float, aa: float, chiller: str
    ) -> dict:
        hops = [
            {
                "name": "A",
                "alpha_acid": {"unit": "%", "value": aa},
                "beta_acid": {
                    "unit": "%",
                    "value": 0 if name == "slow_search" else 4.75,
                },
                "amount": {"unit": "g", "value": grams},
                "timing": {
                    "use": "add_to_boil",
                    "time": {"unit": "min", "value": 60 - i},
                },
            }
            for i in range(count)
        ]
        beer = {
            **self.recipe,
            "name": name,
            "batch_size": {"unit": "l", "value": 25},
            "original_gravity": {"unit": "sg", "value": 1.05},
            "boil": {
                "boil_time": {"unit": "min", "value": 60},
                "pre_boil_size": {"unit": "l", "value": 25},
            },
            "ingredients": {**self.recipe["ingredients"], "hop_additions": hops},
        }
        recipe = await self.command(
            "recipes/import",
            document=json.dumps({"beerjson": {"version": 2.06, "recipes": [beer]}}),
            position=0,
        )
        batch = await self.command(
            "batches/create",
            recipe_id=recipe["recipe"]["id"],
            planned_at="2026-07-14T10:00:00Z",
            mash_water_volume=10,
            sparge_water_volume=0,
            sparge_water_reserve_volume=2,
        )
        batch_id = batch["batch"]["id"]
        batch = await self.command(
            "batches/patch_cooling",
            batch_id=batch_id,
            expected_revision=batch["revision"],
            changes={"chiller_type": chiller},
        )
        revisions = {}
        additions = []
        for i in range(count):
            package = await self.command(
                "hop_packages/create",
                facts={
                    "name": "A",
                    "declared_aa_pct": aa,
                    "observed_on": "2026-07-13",
                    "purchased": {
                        "value": "2026-07-13",
                        "precision": "day",
                        "source": "reported",
                    },
                    "industrial_packed": {
                        "value": "2026-01",
                        "precision": "month",
                        "source": "reported",
                    },
                    "home_storage": {"temperature_c": 20},
                },
            )
            package_id = package["package"]["id"]
            revisions[package_id] = package["revision"]
            additions.append(
                {
                    "recipe_addition_index": i,
                    "grams": grams,
                    "variety": "A",
                    "package_id": package_id,
                    "in_correction_group": i == 0,
                }
            )
        fields = {
            "batch_id": batch_id,
            "expected_revision": batch["revision"],
            "expected_recipe_revision": recipe["revision"],
            "package_revisions": revisions,
            "additions": additions,
        }
        return {
            "name": name,
            "preview": {"type": "brewery/batches/preview_hop_calculation", **fields},
            "search": {"type": "brewery/batches/search_hop_calculation", **fields},
        }

    async def magnum(self) -> dict:
        beer = magnum_reconstruction_recipe(deepcopy(self.recipe))
        imported = await self.command(
            "recipes/import",
            document=json.dumps({"beerjson": {"version": 2.06, "recipes": [beer]}}),
            position=0,
        )
        volumes = {
            "mash_water_volume": 25,
            "sparge_water_volume": 17 * (25 / 23),
            "sparge_water_reserve_volume": 3,
        }
        created = await self.command(
            "batches/create",
            recipe_id=imported["recipe"]["id"],
            planned_at="2026-12-30T04:20:00Z",
            expected_recipe_revision=1,
            recipe_scale=25 / 23,
            **volumes,
        )
        batch_id = created["batch"]["id"]
        water = await self.command(
            "batches/set_water_volumes",
            batch_id=batch_id,
            expected_revision=created["revision"],
            expected_kettle_residual_volume=3,
            expected_recipe_revision=1,
            recipe_scale=25 / 23,
            **volumes,
        )
        cooling = await self.command(
            "batches/patch_cooling",
            batch_id=batch_id,
            expected_revision=water["revision"],
            changes={"chiller_type": "immersion", "use_prechiller": True},
        )
        matches = await self.command("hop_packages/search", name="Magnum")
        key = next(row["key"] for row in matches if row["name"] == "Magnum")
        package = await self.command(
            "hop_packages/create",
            selection=key,
            facts=magnum_reconstruction_package(),
        )
        package_id = package["package"]["id"]
        fields = {
            "batch_id": batch_id,
            "expected_revision": cooling["revision"],
            "expected_recipe_revision": 1,
            "package_revisions": {package_id: package["revision"]},
            "additions": [
                {
                    "recipe_addition_index": 0,
                    "grams": 32.065217391304344,
                    "variety": "Magnum",
                    "package_id": package_id,
                    "in_correction_group": True,
                }
            ],
        }
        return {
            "name": "magnum",
            "preview": {"type": "brewery/batches/preview_hop_calculation", **fields},
            "search": {"type": "brewery/batches/search_hop_calculation", **fields},
        }


async def _run(
    directory: str, port: int, repeats: int, recipe: dict, magnum: bool
) -> None:
    hass = HomeAssistant(directory)
    entry = ConfigEntry(
        domain="brewery",
        title="Benchmark",
        data={},
        options={},
        version=1,
        minor_version=1,
        source="user",
        unique_id=None,
        discovery_keys={},
        subentries_data=None,
    )
    try:
        loader.async_setup(hass)
        hass.config_entries = ConfigEntries(hass, {})
        await async_load_base_functionality(hass)
        hass.auth = await auth.auth_manager_from_config(hass, [], [])
        # The sandbox can deny adapter enumeration. Only the unused source IP
        # discovery is replaced. HA serves real TCP, auth and WS handlers.
        with patch(
            "homeassistant.components.http.async_get_source_ip",
            return_value="127.0.0.1",
        ):
            if not await async_setup_component(
                hass,
                "http",
                {"http": {"server_host": "127.0.0.1", "server_port": port}},
            ):
                raise RuntimeError("Could not start HA HTTP")
        await websocket_api.async_setup(hass, {})
        await brewery.async_setup(hass, {})
        with patch.object(hass.config_entries, "async_forward_entry_setups"):
            await brewery.async_setup_entry(hass, entry)
        user = await hass.auth.async_create_user("Benchmark")
        refresh = await hass.auth.async_create_refresh_token(user, "http://localhost")
        token = hass.auth.async_create_access_token(refresh)
        url = f"http://127.0.0.1:{port}/api/websocket"
        await hass.async_start()
        async with ClientSession() as session, session.ws_connect(url) as socket:
            await _authenticate(socket, token)
            setup = _Setup(socket, recipe)
            cases = (
                [await setup.magnum()]
                if magnum
                else [await setup.case(*case) for case in _CASES]
            )
        cpu = defaultdict(list)
        calculate = websocket.calculate_hop_draft

        def timed_calculation(draft, search):
            started = thread_time()
            try:
                return calculate(draft, search)
            finally:
                cpu[draft.batch_id, search].append((thread_time() - started) * 1000)

        stages = defaultdict(list)
        snapshot = BatchPlanning.draft_hop_plan
        recheck = BatchPlanning.check_hop_plan_draft

        def timed_snapshot(planning, batch_id, *args, **kwargs):
            started = thread_time()
            try:
                return snapshot(planning, batch_id, *args, **kwargs)
            finally:
                stages[batch_id, "draft"].append((thread_time() - started) * 1000)

        def timed_recheck(planning, draft):
            started = thread_time()
            try:
                return recheck(planning, draft)
            finally:
                stages[draft.batch_id, "recheck"].append(
                    (thread_time() - started) * 1000
                )

        with (
            patch.object(websocket, "calculate_hop_draft", timed_calculation),
            patch.object(BatchPlanning, "draft_hop_plan", timed_snapshot),
            patch.object(BatchPlanning, "check_hop_plan_draft", timed_recheck),
        ):
            await measure(url, cases, repeats, token)
        for case in cases:
            batch_id = case["preview"]["batch_id"]
            for phase in ("draft", "recheck"):
                samples = stages[batch_id, phase]
                for index, operation in enumerate(("preview", "search")):
                    measured = samples[index * repeats : (index + 1) * repeats]
                    if measured:
                        print(
                            json.dumps(
                                {
                                    "case": case["name"],
                                    "operation": operation,
                                    "phase": phase,
                                    "cpu_ms_median": round(median(measured), 2),
                                    "cpu_ms_max": round(max(measured), 2),
                                }
                            )
                        )
        for case in cases:
            for operation in ("preview", "search"):
                samples = cpu[case[operation]["batch_id"], operation == "search"]
                if samples:
                    print(
                        json.dumps(
                            {
                                "case": case["name"],
                                "operation": operation,
                                "worker_cpu_ms_median": round(median(samples), 2),
                                "worker_cpu_ms_max": round(max(samples), 2),
                                "completed_workers": len(samples),
                            }
                        )
                    )
    finally:
        if hasattr(entry, "runtime_data"):
            with patch.object(
                hass.config_entries, "async_unload_platforms", return_value=True
            ):
                await brewery.async_unload_entry(hass, entry)
        await hass.async_stop(force=True)


def main() -> None:
    """Start an empty HA and benchmark four deterministic planned batches."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=18971)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--magnum", action="store_true")
    options = parser.parse_args()
    if options.repeats < 1:
        parser.error("repeats must be positive")
    recipe = json.loads(_FIXTURE.read_text())["examples"][0]["beerjson"]
    recipe.pop("mash", None)
    with TemporaryDirectory() as directory:
        asyncio.run(
            _run(directory, options.port, options.repeats, recipe, options.magnum)
        )


if __name__ == "__main__":
    main()
