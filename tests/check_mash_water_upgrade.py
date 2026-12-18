"""Run seed with the previous HACS package, then reopen with the current Core."""

import argparse
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("seed", "reopen"))
    parser.add_argument("directory", type=Path)
    parser.add_argument("--previous", type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    if (args.phase == "seed") != bool(args.previous):
        parser.error("--previous is required only for seed")
    sys.path[0:0] = [str(root)]
    if args.previous:
        sys.path.insert(0, str(args.previous.resolve()))

    from test_catalog_websocket import (
        _START_MASH,
        SCHEMAS,
        CatalogWebSocketTest,
        brewery,
    )

    directory = args.directory.resolve()
    reference = directory / "before.json"
    if args.previous:
        assert Path(brewery.__file__).is_relative_to(args.previous.resolve())
        directory.mkdir(parents=True, exist_ok=True)
        assert not (directory / ".storage").exists()
    else:
        assert Path(brewery.__file__).is_relative_to(root)

    class Upgrade(CatalogWebSocketTest):
        async def asyncSetUp(self):
            self.directory = str(directory)
            self.original = json.loads((SCHEMAS / "recipe.json").read_text())[
                "examples"
            ][0]["beerjson"]
            await self._start()

        async def brew(self, batch_id, name, **fields):
            response = await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )
            self.assertTrue(response["success"], (name, fields, response))
            return response["result"]

        async def snapshot(self, batch_id):
            response = await self._batch_command("get", batch_id=batch_id)
            value = response["result"]
            brew = value["batch"]["brew"]
            return {
                "revision": value["revision"],
                "process": brew["process"],
                "journal": brew["journal"],
            }

        async def execute(self, batch_id, revision, action, **values):
            result = await self.brew(
                batch_id,
                "execute",
                action=action,
                expected_revision=revision,
                confirm_skips=True,
                values=values,
            )
            state = result["state"]
            self.assertEqual(state["revision"], revision + 1)
            return state

        async def start(self, recipe_id=None):
            started = await self._start_brew_for_ws(recipe_id=recipe_id, mash=40)
            batch_id = started["batch"]["id"]
            revision = started["revision"]
            for action in _START_MASH:
                state = await self.execute(batch_id, revision, action)
                revision = state["revision"]
            return batch_id, state

        async def test_upgrade(self):
            if args.phase == "seed":
                recipe_id = await self._import_plannable_recipe()
                historical, state = await self.start(recipe_id)
                for action in (
                    "finish_mashing",
                    "finish_lautering",
                    "start_boil",
                    "finish_boil",
                    "prepare_fermenter",
                    "finish_cooling",
                    "record_transfer",
                    "finish_brew",
                ):
                    values = (
                        {
                            "name": "Main",
                            "volume": 13,
                            "temperature": 20,
                            "yeast_index": "0",
                        }
                        if action == "record_transfer"
                        else {}
                    )
                    state = await self.execute(
                        historical, state["revision"], action, **values
                    )
                self.assertEqual(state["stage"], "completed")
                active, state = await self.start(recipe_id)
                self.assertIn(
                    "confirm_mash_water",
                    {command["name"] for command in state["commands"]},
                )
                reference.write_text(
                    json.dumps(
                        {
                            "recipe": recipe_id,
                            "active": active,
                            "historical": historical,
                            "snapshots": {
                                key: await self.snapshot(key)
                                for key in (active, historical)
                            },
                            "volumes": (await self.brew(historical, "report"))[
                                "volumes"
                            ],
                        }
                    )
                )
            else:
                before = json.loads(reference.read_text())
                active, historical = before["active"], before["historical"]
                for key in (active, historical):
                    self.assertEqual(await self.snapshot(key), before["snapshots"][key])
                state = await self.brew(active, "get")
                self.assertEqual(state["stage"], "mashing")
                self.assertIn(
                    "confirm_mash_water",
                    {command["name"] for command in state["commands"]},
                )
                self.assertIsNone(
                    (await self.brew(active, "report"))["volumes"]["mash_water_l"]
                )
                self.assertEqual(
                    (await self.brew(historical, "report"))["volumes"],
                    before["volumes"],
                )
                self.assertIsNone(before["volumes"]["mash_water_l"])
                self.assertEqual(
                    await self.snapshot(active), before["snapshots"][active]
                )
                state = await self.execute(
                    active,
                    state["revision"],
                    "confirm_mash_water",
                    volume=39,
                    temperature=20,
                )
                after = await self.snapshot(active)
                self.assertEqual(
                    after["process"], before["snapshots"][active]["process"]
                )
                self.assertEqual(
                    after["journal"][:-1], before["snapshots"][active]["journal"]
                )
                volumes = (await self.brew(active, "report"))["volumes"]
                self.assertEqual(volumes["mash_water_l"], 39)
                self.assertNotIn("mash_water_source", volumes)
                new, state = await self.start(before["recipe"])
                self.assertNotIn(
                    "confirm_mash_water",
                    {command["name"] for command in state["commands"]},
                )
                self.assertEqual(state["stage_program"]["mash_water_source"], "plan")
                self.assertEqual(
                    (await self.brew(new, "report"))["volumes"]["mash_water_l"], 40
                )
                self.assertEqual(
                    await self.snapshot(historical), before["snapshots"][historical]
                )
            with closing(
                sqlite3.connect(directory / ".storage/brewery/brewery.sqlite3")
            ) as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (10,))

    import unittest

    result = unittest.TextTestRunner().run(
        unittest.TestSuite([Upgrade("test_upgrade")])
    )
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
