"""Measure request-to-result latency for read-only planning commands on live HA."""

import argparse
import asyncio
import json
import os
from pathlib import Path
from statistics import median
from time import perf_counter

from aiohttp import ClientSession, ClientWebSocketResponse


async def _authenticate(socket: ClientWebSocketResponse, token: str) -> None:
    greeting = await socket.receive_json()
    if greeting.get("type") != "auth_required":
        raise RuntimeError("Expected Home Assistant authentication challenge")
    await socket.send_json({"type": "auth", "access_token": token})
    if (await socket.receive_json()).get("type") != "auth_ok":
        raise RuntimeError("Home Assistant authentication failed")


async def _request(
    socket: ClientWebSocketResponse, msg_id: int, command: dict[str, object]
) -> tuple[float, dict]:
    start = perf_counter()
    await socket.send_json({**command, "id": msg_id})
    result = await socket.receive_json()
    if result.get("id") != msg_id:
        raise RuntimeError(f"Unexpected WS reply for command {msg_id}")
    return (perf_counter() - start) * 1000, result


OPERATIONS = ("preview", "search", "range")


async def measure(
    url: str,
    cases: list[dict],
    repeats: int,
    token: str,
    *,
    current_protocol: bool = False,
) -> None:
    """Measure live request latency and ping responsiveness on another connection."""
    async with (
        ClientSession() as session,
        session.ws_connect(url) as socket,
        session.ws_connect(url) as probe,
    ):
        await _authenticate(socket, token)
        await _authenticate(probe, token)
        msg_id = 1
        probe_id = 1
        for case in cases:
            for operation in OPERATIONS:
                command = case.get(operation)
                if command is None:
                    if operation != "range":
                        raise ValueError(f"Missing {operation} benchmark command")
                    command = {
                        **case["preview"],
                        "type": "brewery/batches/range_hop_calculation",
                    }
                samples = []
                probes = []
                outcomes = []
                for _ in range(repeats):
                    if current_protocol and operation == "range":
                        _, before = await _request(socket, msg_id, case["preview"])
                        if not before["success"]:
                            raise RuntimeError(f"Range setup failed: {before}")
                        msg_id += 1
                        command = {
                            "type": "brewery/batches/calculate_current_hop_range",
                            "preview_id": before["result"]["confirmation_id"],
                            "request_id": str(msg_id),
                        }
                    async with asyncio.TaskGroup() as tasks:
                        request = tasks.create_task(_request(socket, msg_id, command))
                        while not request.done():
                            await asyncio.wait((request,), timeout=0.02)
                            if request.done():
                                break
                            ping, pong = await _request(
                                probe, probe_id, {"type": "ping"}
                            )
                            if pong.get("type") != "pong":
                                raise RuntimeError("Expected Home Assistant pong")
                            probes.append(ping)
                            probe_id += 1
                        elapsed, response = await request
                    samples.append(elapsed)
                    if response.get("success"):
                        payload = response["result"]
                        outcomes.append(
                            {
                                field: payload[field]["status"]
                                for field in ("current", "target", "label", "aged")
                                if field in payload and "status" in payload[field]
                            }
                            | (
                                {
                                    "scenario_ranges": payload.get("scenario_ranges")
                                    if not current_protocol
                                    else {"current": payload["current"]}
                                }
                                if operation == "range"
                                else {}
                            )
                        )
                    else:
                        outcomes.append(response.get("error", {}).get("code"))
                    msg_id += 1
                print(
                    json.dumps(
                        {
                            "case": case["name"],
                            "operation": operation,
                            "first_request_wall_ms": round(samples[0], 2),
                            "wall_ms_median": round(median(samples), 2),
                            "wall_ms_max": round(max(samples), 2),
                            "during_request_ping_ms_max": round(max(probes), 2)
                            if probes
                            else None,
                            "outcomes": outcomes,
                        }
                    )
                )


def main() -> None:
    """Load live HA commands and print one timing record per case and operation."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url", help="Full HA WebSocket URL ending in /api/websocket")
    parser.add_argument(
        "fixture",
        type=Path,
        help="JSON array with name, preview, search and optional range",
    )
    parser.add_argument("--repeats", type=int, default=5)
    options = parser.parse_args()
    if options.repeats < 1:
        parser.error("repeats must be positive")
    asyncio.run(
        measure(
            options.url,
            json.loads(options.fixture.read_text()),
            options.repeats,
            os.environ["BREW_BENCH_HA_TOKEN"],
        )
    )


if __name__ == "__main__":
    main()
