"""Generate browser snapshots through Brewery's WebSocket adapter in HA Core."""

import argparse
import json
from pathlib import Path
from unittest import TextTestRunner

from test_catalog_websocket import _START_MASH, CatalogWebSocketTest


class MeasurementSnapshots(CatalogWebSocketTest):
    """Reuse the integration WS harness and record actual replies for the browser."""

    async def capture(self, *, automatic_only: bool = False) -> None:
        """Advance a real brew through the states replayed by Chromium."""
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]
        revision = started["revision"]

        async def execute(action: str, **values: object) -> dict:
            nonlocal revision
            reply = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=action,
                expected_revision=revision,
                values=values,
                confirm_skips=True,
            )
            if not reply["success"] or reply["result"]["outcome"] != "applied":
                self.fail(f"{action}: {reply}")
            state = reply["result"]["state"]
            revision = state["revision"]
            return {**state, "batch_id": "batch-1"}

        for action in (*_START_MASH, "finish_mashing", "finish_lautering"):
            await execute(action)
        boil = await execute("start_boil")
        if automatic_only:
            self.states = {
                "automaticCooling": await execute("finish_boil"),
                "automaticReady": await execute("prepare_fermenter"),
                "automaticTransfer": await execute("finish_cooling"),
            }
            return

        self.states = {
            "boil": boil,
            "sampleSaved": await execute(
                "measure_end_sample", hydrometer=1.06, hydrometer_temperature=20
            ),
            "cooling": await execute("finish_boil"),
            "coolingSaved": await execute("observe_wort", temperature=68),
        }
        await execute("prepare_fermenter")
        self.states["transfer"] = await execute("finish_cooling")

    async def capture_automatic_only(self) -> None:
        """Capture a transfer after the conditional point and no manual reading."""
        await self.capture(automatic_only=True)


def main() -> None:
    """Write snapshots only after the backend sequence succeeds."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    states = {}
    for mode in ("capture", "capture_automatic_only"):
        case = MeasurementSnapshots(mode)
        if not TextTestRunner().run(case).wasSuccessful():
            raise SystemExit(1)
        states.update(case.states)
    args.output.write_text(json.dumps(states), encoding="utf-8")


if __name__ == "__main__":
    main()
