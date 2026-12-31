"""Run the full planning WS benchmark against an isolated loopback HA."""

import argparse
import asyncio
import json
from collections import defaultdict
from copy import deepcopy
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from threading import Event
from time import perf_counter, thread_time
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
from scripts.benchmark_hop_planning_ws import (
    OPERATIONS,
    _authenticate,
    _request,
    measure,
)
from tests.brew_fixtures import (
    magnum_reconstruction_package,
    magnum_reconstruction_recipe,
)

_FIXTURE = (
    Path(__file__).resolve().parents[1]
    / "custom_components/brewery/schemas/recipe.json"
)
_CASES = (
    ("shared_package", 3, 20, 10, "plate"),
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
                    "value": 0 if name == "slow_search" else 3.75 + i % 4,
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
            if i == 0 or name != "shared_package":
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
                        "home_storage": {"temperature_c": (20, 4, -18)[i % 3]},
                    },
                )
            package_id = package["package"]["id"]
            revisions[package_id] = package["revision"]
            additions.append(
                {
                    "recipe_addition_index": i,
                    "grams": grams + (i % 3),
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
        beer["ingredients"]["hop_additions"].extend(
            {
                "name": "EKG",
                "form": "pellet",
                "alpha_acid": {"value": 5, "unit": "%"},
                "beta_acid": {"value": 3, "unit": "%"},
                "amount": {"value": 15, "unit": "g"},
                "timing": {
                    "use": "add_to_boil",
                    "time": {"value": minute, "unit": "min"},
                },
            }
            for minute in (30, 15, 5)
        )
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
        ekg = await self.command(
            "hop_packages/create",
            facts={
                "name": "EKG",
                "declared_aa_pct": 5,
                "observed_on": "2026-12-29",
                "industrial_packed": {
                    "value": "2026-01",
                    "precision": "month",
                    "source": "reported",
                },
                "purchased": {
                    "value": "2026-12-15",
                    "precision": "day",
                    "source": "reported",
                },
                "home_storage": {"temperature_c": -18},
            },
        )
        ekg_id = ekg["package"]["id"]
        fields = {
            "batch_id": batch_id,
            "expected_revision": cooling["revision"],
            "expected_recipe_revision": 1,
            "package_revisions": {
                package_id: package["revision"],
                ekg_id: ekg["revision"],
            },
            "additions": [
                {
                    "recipe_addition_index": 0,
                    "grams": 32.065217391304344,
                    "variety": "Magnum",
                    "package_id": package_id,
                    "in_correction_group": True,
                },
                *(
                    {
                        "recipe_addition_index": i,
                        "grams": grams,
                        "variety": "EKG",
                        "package_id": ekg_id,
                        "in_correction_group": False,
                    }
                    for i, grams in enumerate((18, 11, 0), start=1)
                ),
            ],
        }
        return {
            "name": "magnum",
            "preview": {"type": "brewery/batches/preview_hop_calculation", **fields},
            "search": {"type": "brewery/batches/search_hop_calculation", **fields},
        }


async def _measure_held_range(
    url: str, token: str, case: dict, *, current_protocol: bool
) -> None:
    loop = asyncio.get_running_loop()
    entered, release = asyncio.Event(), Event()
    calculate = websocket.calculate_hop_draft

    def hold(draft, search, **kwargs):
        if kwargs.get("range_requested"):
            loop.call_soon_threadsafe(entered.set)
            if not release.wait(5):
                raise RuntimeError("Held range was not released")
        return calculate(draft, search, **kwargs)

    async with ClientSession() as session, session.ws_connect(url) as socket:
        await _authenticate(socket, token)
        preview = case["preview"]
        _, base = await _request(socket, 1, preview)
        token = base["result"]["confirmation_id"]
        with patch.object(websocket, "calculate_hop_draft", hold):
            range_command = (
                {
                    "type": "brewery/batches/calculate_current_hop_range",
                    "preview_id": token,
                    "request_id": "held",
                }
                if current_protocol
                else {**preview, "type": "brewery/batches/range_hop_calculation"}
            )
            await socket.send_json({**range_command, "id": 2})
            try:
                await asyncio.wait_for(entered.wait(), 5)
                results = {}

                async def timed(ident, operation, command):
                    elapsed, reply = await _request(socket, ident, command)
                    results[operation] = {
                        "wall_ms": round(elapsed, 2),
                        "outcome": (
                            "ok" if reply["success"] else reply["error"]["code"]
                        ),
                    }
                    return reply

                fresh = await timed(3, "preview", preview)
                if fresh["success"]:
                    token = fresh["result"]["confirmation_id"]
                if not current_protocol:
                    await timed(4, "search", case["search"])
                reply = await timed(
                    5,
                    "save",
                    {
                        **preview,
                        "type": "brewery/batches/save_hop_plan",
                        "confirmation_id": token,
                    },
                )
                saved = reply["result"]["batch"]
            finally:
                release.set()
            late = await asyncio.wait_for(socket.receive_json(), 5)
            if late["id"] != 2:
                raise RuntimeError(f"Unexpected held range reply: {late['id']}")
        _, readback = await _request(
            socket,
            6,
            {"type": "brewery/batches/get", "batch_id": preview["batch_id"]},
        )
        print(
            json.dumps(
                {
                    "case": case["name"],
                    "held_range": results,
                    "late_range_outcome": (
                        "ok" if late["success"] else late["error"]["code"]
                    ),
                    "saved_range": saved["hop_plan"]["forecast"].get("range"),
                    "readback_matches": saved == readback["result"]["batch"],
                }
            )
        )


async def _run(
    directory: str,
    port: int,
    repeats: int,
    recipe: dict,
    magnum: bool,
    current_only: bool,
    current_protocol: bool,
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

        def timed_calculation(draft, search, **kwargs):
            operation = (
                "range"
                if kwargs.get("range_requested")
                else ("search" if search else "preview")
            )
            captured = {}
            if operation == "range" and current_only:
                # Benchmark envelope only. Production WS still requires original.
                kwargs["capture_current_range"] = lambda value: captured.update(
                    scenario_ranges={"current": value}
                )
            started_cpu = thread_time()
            started_wall = perf_counter()
            try:
                result = calculate(draft, search, **kwargs)
                return {**result, **captured}
            finally:
                cpu[draft.batch_id, operation].append(
                    (
                        (thread_time() - started_cpu) * 1000,
                        (perf_counter() - started_wall) * 1000,
                    )
                )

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
            await measure(url, cases, repeats, token, current_protocol=current_protocol)
        for case in cases:
            batch_id = case["preview"]["batch_id"]
            for phase in () if current_protocol else ("draft", "recheck"):
                samples = stages[batch_id, phase]
                for index, operation in enumerate(OPERATIONS):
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
            for operation in OPERATIONS:
                samples = cpu[case["preview"]["batch_id"], operation]
                if samples:
                    cpu_times, wall_times = zip(*samples, strict=True)
                    print(
                        json.dumps(
                            {
                                "case": case["name"],
                                "operation": operation,
                                "worker_cpu_ms_median": round(median(cpu_times), 2),
                                "worker_cpu_ms_max": round(max(cpu_times), 2),
                                "worker_wall_ms_median": round(median(wall_times), 2),
                                "worker_wall_ms_max": round(max(wall_times), 2),
                                "completed_workers": len(samples),
                            }
                        )
                    )
        if magnum and not current_only:
            await _measure_held_range(
                url, token, cases[0], current_protocol=current_protocol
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
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--current-only", action="store_true")
    modes.add_argument("--current-protocol", action="store_true")
    options = parser.parse_args()
    if options.repeats < 1:
        parser.error("repeats must be positive")
    recipe = json.loads(_FIXTURE.read_text())["examples"][0]["beerjson"]
    recipe.pop("mash", None)
    with TemporaryDirectory() as directory:
        asyncio.run(
            _run(
                directory,
                options.port,
                options.repeats,
                recipe,
                options.magnum,
                options.current_only,
                options.current_protocol,
            )
        )


if __name__ == "__main__":
    main()
