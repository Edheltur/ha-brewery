import asyncio
import json
from datetime import datetime, timedelta
from typing import Any
from unittest.mock import patch

from schema_support import stock_validators
from ws_support import _RECIPE_NOTES, _START_MASH, WebSocketTestCase

from custom_components.brewery.adapters.websocket import STORAGE
from custom_components.brewery.documents.catalog_projection import (
    batch_summary,
)
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    StoredDocument,
)


class BrewWebSocketTest(WebSocketTestCase):
    async def test_brew_notes_distinguish_new_unit_scale_and_legacy_snapshot(
        self,
    ) -> None:
        source = json.loads(await asyncio.to_thread(_RECIPE_NOTES.read_text))
        recipe_id = (
            await self._command(
                "import",
                document=self._document(source),
                position=0,
            )
        )["result"]["recipe"]["id"]

        async def start(recipe_id: str, **scale: float) -> dict:
            created = await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-12-10T12:15:00Z",
                mash_water_volume=20,
                sparge_water_volume=10,
                sparge_water_reserve_volume=2,
                expected_recipe_revision=1,
                **scale,
            )
            self.assertTrue(created["success"], created)
            batch = created["result"]["batch"]
            self.assertEqual(batch.get("recipe_scale"), scale.get("recipe_scale"))
            started = await self._batch_command(
                "start",
                batch_id=batch["id"],
                expected_revision=created["result"]["revision"],
                expected_recipe_revision=1,
            )
            self.assertTrue(started["success"], started)
            return started["result"]["batch"]

        async def read(batch_id: str) -> dict:
            return (await self._command("get", namespace="brews", batch_id=batch_id))[
                "result"
            ]

        ordinary = await start(recipe_id)
        explicit = await start(recipe_id, recipe_scale=1)
        for batch in (ordinary, explicit):
            self.assertEqual(batch["recipe_scale"], 1)
            self.assertEqual(
                (await read(batch["id"]))["recipe_notes"]["scale"], "original"
            )

        def legacy_snapshot(store: DocumentStore) -> None:
            with store.transaction():
                current = store.read("batch", ordinary["id"])
                assert current is not None
                del current.payload["recipe_scale"]
                store.update(
                    "batch",
                    ordinary["id"],
                    current.payload,
                    summary=batch_summary(current.payload),
                    expected_revision=current.revision,
                )

        storage = self.hass.data[STORAGE]
        await storage.async_run(legacy_snapshot)
        self.assertEqual(
            (await read(ordinary["id"]))["recipe_notes"]["scale"], "unknown"
        )
        legacy = (await self._batch_command("get", batch_id=ordinary["id"]))["result"][
            "batch"
        ]
        self.assertNotIn("recipe_scale", legacy)

        empty = {
            **source,
            "name": "No note text",
            "notes": "    ",
            "mash": {
                **source["mash"],
                "notes": "  ",
                "mash_steps": [
                    {**step, "description": " "}
                    for step in source["mash"]["mash_steps"]
                ],
            },
            "boil": {"boil_time": source["boil"]["boil_time"]},
        }
        del empty["fermentation"], empty["packaging"]
        empty_id = (
            await self._command(
                "import",
                document=self._document(empty),
                position=0,
            )
        )["result"]["recipe"]["id"]
        self.assertNotIn("recipe_notes", await read((await start(empty_id))["id"]))

    async def test_non_grain_timing_presence_and_mash_step_agree_across_views(
        self,
    ) -> None:
        source = self.original
        source["type"] = "extract"
        source.pop("boil", None)
        ingredients = source["ingredients"]
        fermentable = {**ingredients["fermentable_additions"][0], "type": "honey"}
        fermentable.pop("timing", None)
        start_offset = {"value": 4, "unit": "min"}
        mash_timing = {"use": "add_to_mash", "time": start_offset}
        ingredients["fermentable_additions"] = [
            {**fermentable, "name": "Absent"},
            {**fermentable, "name": "Empty", "timing": {}},
            {**fermentable, "name": "Partial", "timing": {"time": start_offset}},
            {**fermentable, "name": "Mash step", "timing": {**mash_timing, "step": 99}},
        ]
        ingredients["hop_additions"] = []
        ingredients["miscellaneous_additions"] = [
            {
                "name": "Mash spice",
                "type": "spice",
                "amount": {"value": 10, "unit": "g"},
                "timing": mash_timing,
            },
        ]
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2026-12-10T12:15:00Z")
        catalog = (await self._command("get", recipe_id=recipe_id))["result"]
        planned = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(
            catalog["recipe"]["beerjson"]["ingredients"]["fermentable_additions"],
            ingredients["fermentable_additions"],
        )
        expected = {
            "Empty": "undefined_phase",
            "Partial": "undefined_phase",
            "Mash step": "incompatible_phase",
        }
        for view in (catalog, planned):
            self.assertEqual(
                {
                    position["name"]: issue["phase_reason"]
                    for issue in view["diagnostics"]
                    if issue.get("phase_reason")
                    for position in issue["positions"]
                },
                expected,
            )

        def pin_fixture(store: DocumentStore, next_stage: str) -> None:
            with store.transaction():
                current = store.read("batch", batch_id)
                assert current is not None
                batch = current.payload
                date = batch["brew"]["planned_at"]
                batch["brew"] = {
                    "planned_at": date,
                    "started_at": date,
                    "recipe": planned["effective_recipe"],
                    "instruments": [],
                    "journal": [],
                    "process": {
                        "initial_stage": "mixing",
                        "stages": [
                            {
                                "name": "mixing",
                                "commands": [
                                    {
                                        "name": "add_fermentable",
                                        "type": "recipe_addition",
                                        "on_stage_exit": "allow",
                                        "parameters": {
                                            "phase": "mixing",
                                            "ingredient_kind": "fermentable",
                                        },
                                    },
                                    {"name": "finish_mixing", "to": next_stage},
                                ],
                            },
                            {"name": next_stage},
                        ],
                    },
                }
                store.update(
                    "batch",
                    batch_id,
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=current.revision,
                )

        for next_stage in ("completed", "heating"):
            with self.subTest(next_stage=next_stage):
                await self.hass.data[STORAGE].async_run(
                    lambda store, stage=next_stage: pin_fixture(store, stage)
                )
                response = await self._command(
                    "get", namespace="brews", batch_id=batch_id
                )
                self.assertTrue(response["success"], response)
                state = response["result"]
                self.assertEqual([row["index"] for row in state["additions"]], [0])
                [offer] = [
                    command
                    for command in state["commands"]
                    if command["name"] == "add_fermentable"
                ]
                self.assertEqual(
                    [item["recipe_addition_index"] for item in offer["timing"]], [0]
                )
                self.assertFalse(any(group["entries"] for group in state["journal"]))
                hints = {
                    entry["position"]["name"]: entry
                    for entry in state["manual_additions"]
                }
                self.assertEqual(len(state["manual_additions"]), 4)
                self.assertEqual(
                    {
                        name: entry["phase_reason"]
                        for name, entry in hints.items()
                        if "phase_reason" in entry
                    },
                    expected,
                )
                self.assertNotIn("phase", hints["Empty"])
                self.assertEqual(hints["Empty"]["timing"], {})
                self.assertEqual(hints["Partial"]["timing"], {"time": start_offset})
                self.assertEqual(hints["Mash step"]["phase"], "mash")
                self.assertEqual(
                    hints["Mash step"]["timing"], {**mash_timing, "step": 99}
                )
                self.assertEqual(hints["Mash spice"]["phase"], "mixing")
                self.assertEqual(hints["Mash spice"]["timing"], mash_timing)
                self.assertTrue(hints["Mash spice"]["missing_operation"])

    async def test_batch_diagnostics_and_manual_additions_use_the_saved_recipe(
        self,
    ) -> None:
        source = json.loads(await asyncio.to_thread(_RECIPE_NOTES.read_text))
        source["style"] = {
            "name": "American Light Lager",
            "category": "Standard American Beer",
            "category_number": 1,
            "style_letter": "A",
            "style_guide": "BJCP 2021",
            "type": "beer",
        }
        source["color_estimate"] = {"unit": "EBC", "value": 10}
        cocoa = {
            "name": "Cocoa",
            "type": "flavor",
            "amount": {"unit": "g", "value": 20},
            "timing": {"use": "add_to_boil", "time": {"unit": "min", "value": 10}},
        }
        mash_cocoa = {
            **cocoa,
            "name": "Mash cocoa",
            "timing": {"use": "add_to_mash", "time": {"unit": "min", "value": 0}},
        }
        steep_cocoa = {
            **cocoa,
            "name": "Steep cocoa",
            "timing": {
                "use": "add_to_boil",
                "time": {"unit": "min", "value": 0},
                "duration": {"unit": "min", "value": 20},
            },
        }
        source["ingredients"]["miscellaneous_additions"] = [
            cocoa,
            mash_cocoa,
            steep_cocoa,
            {**cocoa, "name": "Unknown phase", "timing": {"continuous": True}},
            {**cocoa, "name": "Packaging", "timing": {"use": "add_to_package"}},
        ]
        hop = {
            "name": "Cascade",
            "alpha_acid": {"unit": "%", "value": 6},
            "amount": {"unit": "g", "value": 10},
            "timing": {
                "use": "add_to_boil",
                "specific_gravity": {"unit": "sg", "value": 1.03},
            },
        }
        source["ingredients"]["hop_additions"] = [hop]
        imported = await self._command(
            "import", document=self._document(source), position=0
        )
        self.assertTrue(imported["success"], imported)
        recipe_id = imported["result"]["recipe"]["id"]
        created = await self._batch_command(
            "create",
            recipe_id=recipe_id,
            planned_at="2026-12-10T12:15:00Z",
            mash_water_volume=30,
            sparge_water_volume=15,
            sparge_water_reserve_volume=2,
            expected_recipe_revision=1,
            recipe_scale=1.5,
        )
        self.assertTrue(created["success"], created)
        batch_id = created["result"]["batch"]["id"]
        catalog = (await self._command("get", recipe_id=recipe_id))["result"]
        [manual] = [
            d for d in catalog["diagnostics"] if d["code"] == "manual_operation"
        ]
        names = ["Cocoa", "Mash cocoa", "Steep cocoa", "Unknown phase"]
        self.assertEqual([position["name"] for position in manual["positions"]], names)
        self.assertEqual(
            [position["amount"]["value"] for position in manual["positions"]], [20] * 4
        )
        planned = (await self._batch_command("get", batch_id=batch_id))["result"]
        diagnostics = {d["code"]: d for d in planned["diagnostics"]}
        self.assertEqual(
            [
                x["amount"]["value"]
                for x in diagnostics["manual_operation"]["positions"]
            ],
            [30] * 4,
        )
        self.assertEqual(
            [p["name"] for p in diagnostics["manual_operation"]["positions"]], names
        )
        self.assertIn("manual_timing", diagnostics)
        self.assertIn("bjcp", diagnostics)

        started = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=planned["revision"],
            expected_recipe_revision=1,
        )
        self.assertTrue(started["success"], started)
        revision = started["result"]["revision"]
        active = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(active["diagnostics"], [diagnostics["bjcp"]])
        self.assertNotIn("style_ranges", active)

        async def brew_state() -> dict:
            return (await self._command("get", namespace="brews", batch_id=batch_id))[
                "result"
            ]

        preparation = await brew_state()
        hints = preparation["manual_additions"]
        self.assertEqual([hint["position"]["name"] for hint in hints], names)
        self.assertEqual(hints[0]["position"]["amount"], {"unit": "g", "value": 30})
        for hint, source_item, phase in zip(
            hints[:3],
            (cocoa, mash_cocoa, steep_cocoa),
            ("boil", "mash", "cooling"),
            strict=True,
        ):
            self.assertEqual(hint["timing"], source_item["timing"])
            self.assertEqual(hint["phase"], phase)
            self.assertTrue(hint["missing_operation"])
        self.assertNotIn("phase", hints[3])
        self.assertFalse(preparation["stage_program"]["incomplete_additions"])
        self.assertIn("recipe_notes", preparation)
        response = await self._command(
            "reimport",
            recipe_id=recipe_id,
            position=0,
            expected_revision=1,
            document=self._document(
                {
                    **source,
                    "ingredients": {
                        **source["ingredients"],
                        "miscellaneous_additions": [],
                    },
                }
            ),
        )
        self.assertTrue(response["success"], response)
        deleted = await self._command(
            "delete", recipe_id=recipe_id, expected_revision=2
        )
        self.assertTrue(deleted["success"], deleted)
        for action in (
            *_START_MASH,
            "finish_mashing",
            "finish_lautering",
            "start_boil",
        ):
            ack = await self._command(
                "execute",
                namespace="brews",
                batch_id=batch_id,
                action=action,
                expected_revision=revision,
                confirm_skips=True,
            )
            self.assertTrue(ack["success"], (action, ack))
            state = ack["result"]["state"]
            self.assertEqual(state["manual_additions"], hints)
            revision = state["revision"]

        state = await brew_state()
        self.assertEqual(state["stage"], "boil")
        self.assertEqual(state["manual_additions"], hints)
        self.assertNotIn("Cocoa", [row["name"] for row in state["additions"]])
        [conditioned] = [
            row for row in state["additions"] if row["name"] == hop["name"]
        ]
        self.assertEqual(conditioned["author_condition"], hop["timing"])
        self.assertTrue(conditioned["command"])
        active = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(active["diagnostics"], [diagnostics["bjcp"]])

        cancelled = await self._command(
            "execute",
            namespace="brews",
            batch_id=batch_id,
            action="cancel_brew",
            expected_revision=state["revision"],
        )
        self.assertTrue(cancelled["success"], cancelled)
        self.assertEqual(cancelled["result"]["state"]["stage"], "cancelled")
        historical = (await self._batch_command("get", batch_id=batch_id))["result"]
        self.assertEqual(historical["diagnostics"], [diagnostics["bjcp"]])

    async def test_note_after_cancellation_does_not_extend_brew_duration(self) -> None:
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]

        async def command(name, **values):
            response = await self._command(
                name, namespace="brews", batch_id=batch_id, **values
            )
            self.assertTrue(response["success"], response)
            return response["result"]

        state = (
            await command(
                "execute", action="cancel_brew", expected_revision=started["revision"]
            )
        )["state"]
        before = await command("report")
        ended = datetime.fromisoformat(state["stage_started_at"])
        later = ended + timedelta(hours=3)
        with patch(
            "custom_components.brewery.adapters.brew_commands.datetime", wraps=datetime
        ) as clock:
            clock.now.return_value = later
            fresh = await command("get")
            result = await command(
                "add_historical",
                stage="cancelled",
                action="add_note",
                occurred_at=fresh["observed_at"],
                expected_revision=state["revision"],
                values={"text": "Inspected the fermenter after cancellation"},
            )
            after = await command("report")

        note = result["state"]["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(result["outcome"], "applied")
        self.assertEqual(datetime.fromisoformat(note["occurred_at"]), later)
        self.assertEqual(result["state"]["stage_started_at"], state["stage_started_at"])
        self.assertEqual(after["elapsed_seconds"], before["elapsed_seconds"])
        self.assertEqual(after["stages"], before["stages"])
        self.assertEqual(after["revision"], before["revision"] + 1)

    async def test_required_exit_and_transition_comment_over_websocket(self) -> None:
        recipe = {
            **self.original,
            "mash": {
                "name": "Mash program",
                "grain_temperature": {"unit": "C", "value": 20},
                "mash_steps": [
                    {
                        "name": "First rest",
                        "type": "infusion",
                        "step_temperature": {"unit": "C", "value": 65},
                        "step_time": {"unit": "min", "value": 45},
                        "ramp_time": {"unit": "min", "value": 10},
                        "infuse_temperature": {"unit": "C", "value": 72},
                        "amount": {"unit": "l", "value": 10.1},
                    }
                ],
            },
            "boil": {"name": "Boil", "boil_time": {"unit": "min", "value": 60}},
        }

        def timing(minutes: int) -> dict[str, Any]:
            return {"use": "add_to_boil", "time": {"unit": "min", "value": minutes}}

        malt = self.original["ingredients"]["fermentable_additions"][0]
        recipe["ingredients"] = {
            **self.original["ingredients"],
            "fermentable_additions": [
                {
                    **malt,
                    "name": "Initial malt",
                    "amount": {"unit": "kg", "value": 5.75},
                    "timing": {**timing(0), "use": "add_to_mash"},
                },
                {
                    **malt,
                    "name": "Delayed malt",
                    "amount": {"unit": "kg", "value": 0.7},
                    "timing": {**timing(10), "use": "add_to_mash"},
                },
            ],
            "hop_additions": [
                {
                    "name": name,
                    "alpha_acid": {"unit": "%", "value": 6},
                    "amount": {"unit": "g", "value": 30},
                    "timing": addition_timing,
                }
                for name, addition_timing in (
                    ("Cascade", timing(10)),
                    ("Centennial", timing(10)),
                    ("Steep", {**timing(0), "duration": {"unit": "min", "value": 20}}),
                    ("FWH without a phase", {"time": {"unit": "min", "value": 60}}),
                    ("Unknown time", {"use": "add_to_boil"}),
                    ("Initial hop", {**timing(0), "use": "add_to_mash"}),
                    ("Delayed hop", {**timing(10), "use": "add_to_mash"}),
                )
            ],
            "miscellaneous_additions": [
                {
                    "name": "Author salt",
                    "type": "water agent",
                    "amount": {"unit": "g", "value": 1},
                    "timing": timing(10),
                },
                {
                    "name": "Whirlfloc",
                    "type": "fining",
                    "amount": {"unit": "unit", "value": 1},
                    "timing": timing(10),
                },
            ],
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        self.assertTrue(imported["success"], imported)
        started = await self._start_brew_for_ws(
            recipe_id=imported["result"]["recipe"]["id"],
            mash=25,
            instruments=("hydrometer_sg_20c", "ph818"),
        )
        batch_id = started["batch"]["id"]
        revision = started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def execute(action: str, *, confirm: bool = False) -> dict[str, Any]:
            return await command(
                "execute",
                action=action,
                expected_revision=revision,
                confirm_skips=confirm,
            )

        state = (await command("get"))["result"]
        validator = stock_validators()["websocket.json"]
        validator.evolve(
            schema={**validator.schema, "$ref": "#/$defs/BrewState"}
        ).validate(state)
        self.assertEqual(
            state["stage_program"]["instruments"], ["hydrometer_sg_20c", "ph818"]
        )
        self.assertEqual(state["stage_program"]["mash"]["seconds"], 2700)
        self.assertEqual(
            state["stage_program"]["heating_temperature"], {"unit": "C", "value": 72}
        )
        self.assertFalse(state["stage_program"]["incomplete_additions"])
        boil = state["stage_program"]["boil"]
        self.assertEqual(boil["seconds"], 3600)
        self.assertEqual(
            [
                (
                    row["kind"],
                    row["index"],
                    row["name"],
                    row["amount"]["unit"],
                    row["from_start_seconds"],
                    row["to_end_seconds"],
                )
                for row in boil["additions"]
            ],
            [
                ("hop", 0, "Cascade", "g", 3000, 600),
                ("hop", 1, "Centennial", "g", 3000, 600),
                ("miscellaneous", 1, "Whirlfloc", "unit", 3000, 600),
                ("hop", 4, "Unknown time", "g", None, None),
            ],
        )
        self.assertEqual(state["stage_program"]["salts"], [])
        self.assertNotIn(
            "mineralize_water", {action["name"] for action in state["commands"]}
        )
        self.assertIn("cancel_brew", {action["name"] for action in state["commands"]})
        [transition] = [
            action
            for action in state["commands"]
            if action["name"] == "start_mash_water_heating"
        ]
        self.assertEqual(
            transition["blocking_actions"],
            ["prepare_grain", "prepare_brewery", "prepare_instruments"],
        )
        unavailable = await execute("start_mash_water_heating", confirm=True)
        self.assertEqual(unavailable["error"]["code"], "brew_action_unavailable")

        for name in ("prepare_instruments", "prepare_brewery", "prepare_grain"):
            state = (await execute(name))["result"]["state"]
            revision = state["revision"]

        entry = state["journal"][-1]["entries"][-1]["entry"]
        state = (
            await command(
                "delete_entry", expected_revision=revision, entry_id=entry["id"]
            )
        )["result"]["state"]
        revision = state["revision"]
        [transition] = [
            action
            for action in state["commands"]
            if action["name"] == "start_mash_water_heating"
        ]
        self.assertEqual(transition["blocking_actions"], ["prepare_grain"])
        revision = (await execute("prepare_grain"))["result"]["state"]["revision"]
        state = (await execute("start_mash_water_heating"))["result"]["state"]
        self.assertEqual(state["stage"], "mash_water_heating")
        validator.evolve(
            schema={**validator.schema, "$ref": "#/$defs/BrewState"}
        ).validate(state)
        self.assertEqual(
            state["stage_program"]["mash_water"], {"unit": "l", "value": 25}
        )
        self.assertEqual(
            state["stage_program"]["initial_grain"], {"unit": "kg", "value": 5.75}
        )
        self.assertEqual(
            state["stage_program"]["initial_other_additions"],
            [
                {
                    "kind": "hop",
                    "index": 5,
                    "name": "Initial hop",
                    "amount": {"unit": "g", "value": 30},
                },
            ],
        )
        self.assertEqual(
            [
                action["name"]
                for action in state["commands"]
                if action.get("action_type") == "measurement"
            ],
            ["confirm_mash_water"],
        )
        revision = state["revision"]
        state = (await execute("start_mashing"))["result"]["state"]
        self.assertEqual(state["stage"], "mashing")
        [add_malt] = [
            action for action in state["commands"] if action["name"] == "add_malt"
        ]
        self.assertEqual(add_malt["parameters"]["recipe_addition_indices"], [1])
        [delayed_malt] = [row for row in state["additions"] if row["kind"] == "malt"]
        self.assertEqual(delayed_malt["index"], 1)
        self.assertEqual(delayed_malt["amount"], {"unit": "kg", "value": 0.7})
        self.assertEqual(delayed_malt["from_start_seconds"], 600)
        [add_hop] = [
            action for action in state["commands"] if action["name"] == "add_hop"
        ]
        self.assertEqual(add_hop["parameters"]["recipe_addition_indices"], [6])
        self.assertEqual(
            [row["stage"] for row in state["journal"]],
            [
                "preparation",
                "mash_water_heating",
                "mashing",
            ],
        )
        self.assertEqual(
            (await execute("start_mashing"))["result"]["outcome"], "revision_conflict"
        )
        revision = state["revision"]
        duplicate = await execute("start_mashing")
        self.assertEqual(duplicate["error"]["code"], "brew_action_unavailable")
        self.assertEqual((await command("get"))["result"]["revision"], revision)
        row = state["journal"][-1]["entries"][0]
        original = row["entry"]
        self.assertEqual([field["name"] for field in row["form"]["schema"]], ["text"])
        self.assertFalse(row["can_delete"])
        edit = {"entry_id": original["id"], "expected_revision": state["revision"]}
        invalid = await command(
            "correct_entry",
            **edit,
            values={"text": "Moved"},
            occurred_at=original["occurred_at"],
        )
        self.assertEqual(invalid["error"]["code"], "invalid_brew_input")
        for text in ("Checked", "Updated", ""):
            with self.subTest(text=text):
                result = await command("correct_entry", **edit, values={"text": text})
                state = result["result"]["state"]
                row = state["journal"][-1]["entries"][0]
                self.assertEqual(
                    row["entry"], {**original, "text": text} if text else original
                )
                edit["expected_revision"] = state["revision"]

    async def test_brew_forms_and_atomic_journal_mutations(self) -> None:
        self.client = self._connect(admin=False)
        started = await self._start_brew_for_ws()
        batch_id = started["batch"]["id"]
        revision = started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def execute(action: str, **values: object) -> dict[str, Any]:
            return (
                await self._execute_brew(
                    batch_id,
                    action,
                    expected_revision=revision,
                    values=values,
                    confirm_skips=True,
                )
            )["result"]["state"]

        for action in (
            *_START_MASH,
            "finish_mashing",
            "finish_lautering",
            "start_boil",
        ):
            state = await execute(action)
            revision = state["revision"]
        [start_volume] = [
            action for action in state["commands"] if action["name"] == "observe_wort"
        ]
        self.assertEqual(
            [
                (field["name"], field["required"])
                for field in start_volume["form"]["schema"]
            ],
            [("value", False), ("temperature", True)],
        )
        volume_field = start_volume["form"]["schema"][0]
        self.assertEqual(volume_field["label_key"], "brew.journal.fields.volume")
        self.assertEqual(start_volume["form"]["data"]["temperature"], 100)
        state = await execute("observe_wort", value=0, temperature=100)
        revision = state["revision"]
        record = state["journal"][-1]["entries"][-1]
        measurement = record["entry"]
        self.assertEqual(
            measurement["value"],
            {
                "volume": {"value": 0, "unit": "l"},
                "temperature": {"value": 100, "unit": "C"},
            },
        )
        self.assertEqual(record["volume_at_20_c_l"], 0)
        edit = {"entry_id": measurement["id"], "expected_revision": revision}
        for value, unit, temperature in ((12, "l", 103), (1e308, "gal", 20)):
            with self.subTest(value=value, unit=unit, temperature=temperature):
                invalid = await command(
                    "correct_entry",
                    **edit,
                    values={
                        "value": value,
                        "value_unit": unit,
                        "temperature": temperature,
                        "temperature_unit": "C",
                        "checkpoint": "end",
                    },
                )
                self.assertEqual(invalid["error"]["code"], "invalid_brew_input")
                self.assertEqual((await command("get"))["result"]["revision"], revision)
        corrected = (
            await command(
                "correct_entry",
                **edit,
                values={
                    "value": 12,
                    "value_unit": "l",
                    "temperature": 68,
                    "temperature_unit": "F",
                    "checkpoint": "end",
                },
            )
        )["result"]["state"]
        revision = corrected["revision"]
        row = corrected["journal"][-1]["entries"][-1]
        self.assertEqual(row["entry"]["occurred_at"], measurement["occurred_at"])
        self.assertEqual(row["entry"]["checkpoint"], "end")
        self.assertEqual(row["form"]["data"]["temperature_unit"], "F")
        self.assertAlmostEqual(row["volume_at_20_c_l"], 12)
        stale = (await command("correct_entry", **edit, values={}))["result"]
        self.assertEqual(stale["outcome"], "revision_conflict")
        self.assertEqual(stale["state"]["revision"], revision)

        state = await execute("finish_boil")
        revision = state["revision"]

        def offered(state: dict, name: str) -> dict:
            return next(
                action for action in state["commands"] if action["name"] == name
            )

        self.assertEqual(offered(state, "observe_wort")["form"]["data"], {})
        refused = await self._command(
            "execute",
            namespace="brews",
            batch_id=batch_id,
            action="observe_wort",
            expected_revision=revision,
            values={"value": 20},
        )
        self.assertEqual(refused["error"]["code"], "invalid_brew_input")
        state = await execute("observe_wort", temperature=68)
        revision = state["revision"]
        self.assertEqual(offered(state, "observe_wort")["form"]["data"], {})
        reading = state["journal"][-1]["entries"][-1]
        self.assertEqual(reading["entry"]["metric"], "temperature")
        self.assertEqual(reading["entry"]["value"], {"value": 68, "unit": "C"})
        self.assertEqual(reading["form"]["data"]["value"], 68)
        state = await execute("prepare_fermenter")
        revision = state["revision"]
        state = await execute("finish_cooling")
        revision = state["revision"]
        self.assertEqual(
            offered(state, "record_transfer")["form"]["data"]["temperature"], 68
        )
        self.assertEqual(
            offered(state, "measure_residual")["form"]["data"]["temperature"], 68
        )
        state = await execute("record_transfer", name="Main", volume=7, temperature=18)
        revision = state["revision"]
        self.assertGreater(state["transferred_l"], 7)
        self.assertIsNone(state["residual_l"])
        state = await execute("measure_residual", value=0, temperature=18)
        revision = state["revision"]
        self.assertEqual(state["residual_l"], 0)

        lautering_at = next(
            s["entered_at"] for s in state["journal"] if s["stage"] == "lautering"
        )
        historical = (
            await command(
                "historical_actions", stage="lautering", occurred_at=lautering_at
            )
        )["result"]
        self.assertEqual(historical["revision"], revision)
        state = (
            await command(
                "add_historical",
                expected_revision=revision,
                stage="lautering",
                action="add_sparge_water",
                occurred_at=lautering_at,
                values={"volume": 2, "temperature": 70},
            )
        )["result"]["state"]
        lautering = next(s for s in state["journal"] if s["stage"] == "lautering")
        transition, addition = lautering["entries"]
        self.assertFalse(transition["can_delete"])
        self.assertTrue(addition["can_delete"])
        self.assertEqual(addition["entry"]["volume"]["temperature"]["value"], 70)
        removed = (
            await command(
                "delete_entry",
                expected_revision=state["revision"],
                entry_id=addition["entry"]["id"],
            )
        )["result"]["state"]
        self.assertEqual(
            next(s for s in removed["journal"] if s["stage"] == "lautering")["entries"],
            [transition],
        )

    async def test_brew_available_history_and_hop_timing(self) -> None:
        self.client = self._connect(admin=False)
        recipe = {
            name: value for name, value in self.original.items() if name != "mash"
        }
        recipe["boil"] = {"boil_time": {"value": 60, "unit": "min"}}
        recipe["ingredients"] = {
            **recipe["ingredients"],
            "hop_additions": [
                {
                    "name": name,
                    "alpha_acid": {"value": 5, "unit": "%"},
                    "amount": {"value": 15 if minutes == 60 else 23, "unit": "g"},
                    "timing": {
                        "use": "add_to_boil",
                        "time": {"value": minutes, "unit": "min"},
                    },
                }
                for name, minutes in (("Cascade", 60), ("Cascade", 10), ("Cascade", 70))
            ],
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        started = await self._start_brew_for_ws(
            recipe_id=imported["result"]["recipe"]["id"]
        )
        batch_id, revision = started["batch"]["id"], started["revision"]

        async def command(name: str, **fields: object) -> dict[str, Any]:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def execute(action: str, **values: object) -> dict[str, Any]:
            nonlocal revision
            state = (
                await self._execute_brew(
                    batch_id,
                    action,
                    expected_revision=revision,
                    values=values,
                    confirm_skips=True,
                )
            )["result"]["state"]
            revision = state["revision"]
            return state

        async def historical(stage: str, occurred_at: str) -> list[dict[str, Any]]:
            result = (
                await command(
                    "historical_actions", stage=stage, occurred_at=occurred_at
                )
            )["result"]
            self.assertEqual(result["revision"], revision)
            return result["actions"]

        def hop_indices(action: dict[str, Any]) -> list[str]:
            [field] = [
                field
                for field in action["form"]["schema"]
                if field["name"] == "recipe_addition_index"
            ]
            return [
                option["value"] for option in field["selector"]["select"]["options"]
            ]

        state = await execute("prepare_grain")
        preparation_at = state["started_at"]
        prepared = state["stage_program"]["boil"]["additions"]
        refused = await command(
            "historical_actions", stage="boil", occurred_at=preparation_at
        )
        self.assertEqual(refused["error"]["code"], "invalid_brew_input")
        self.assertNotIn(
            "prepare_grain",
            {
                action["name"]
                for action in await historical("preparation", preparation_at)
            },
        )
        for action in (
            *_START_MASH[1:],
            "finish_mashing",
            "finish_lautering",
            "start_boil",
        ):
            state = await execute(action)
        boil_at = state["stage_started_at"]
        active_positions = state["additions"]
        self.assertEqual(
            [
                {key: value for key, value in row.items() if key != "planned_due_at"}
                for row in active_positions
            ],
            prepared,
        )
        self.assertEqual(
            [row.get("planned_due_at") for row in active_positions],
            [
                boil_at,
                (datetime.fromisoformat(boil_at) + timedelta(minutes=50)).isoformat(),
                None,
            ],
        )
        self.assertEqual(
            [
                (row["index"], row["number"], row["from_start_seconds"])
                for row in prepared
            ],
            [(0, 1, 0), (1, 2, 3000), (2, 3, None)],
        )
        [hop] = [action for action in state["commands"] if action["name"] == "add_hop"]
        self.assertEqual(hop_indices(hop), ["0", "1", "2"])
        self.assertEqual(
            [row["recipe_addition_index"] for row in hop["timing"]], [0, 1, 2]
        )

        self.assertEqual(
            prepared[2]["author_condition"]["time"], {"value": 70, "unit": "min"}
        )
        self.assertIsNone(hop["timing"][2]["due_at"])

        async def mark(index: int, elapsed: float, grams: int) -> dict[str, Any]:
            moment = datetime.fromisoformat(boil_at) + timedelta(seconds=elapsed)
            with patch(
                "custom_components.brewery.adapters.brew_commands.datetime",
                wraps=datetime,
            ) as clock:
                clock.now.return_value = moment
                snapshot = await execute("add_hop", recipe_addition_index=str(index))
            fact = snapshot["journal"][-1]["entries"][-1]["entry"]
            self.assertEqual(fact["recipe_addition_index"], index)
            self.assertEqual(fact["amount"], {"value": grams, "unit": "g"})
            self.assertEqual(fact["occurred_at"], moment.isoformat())
            deadline = datetime.fromisoformat(active_positions[index]["planned_due_at"])
            if index == 0:
                self.assertGreater(moment, deadline)
            else:
                self.assertLess(moment, deadline)
            self.assertEqual(snapshot["additions"], active_positions)
            readback = (await command("get"))["result"]
            self.assertEqual(readback["additions"], active_positions)
            self.assertEqual(readback["journal"][-1]["entries"][-1]["entry"], fact)
            return snapshot

        state = await mark(0, 0.001, 15)
        [hop] = [action for action in state["commands"] if action["name"] == "add_hop"]
        self.assertEqual(hop_indices(hop), ["1", "2"])
        self.assertEqual(
            [row["recipe_addition_index"] for row in hop["timing"]], [1, 2]
        )
        [offered] = [
            action
            for action in await historical("boil", boil_at)
            if action["name"] == "add_hop"
        ]
        self.assertEqual(hop_indices(offered), ["1", "2"])

        first = state["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(first["amount"], {"value": 15, "unit": "g"})
        stale = await command(
            "execute",
            action="add_hop",
            expected_revision=revision - 1,
            values={"recipe_addition_index": "0"},
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        repeated = await command(
            "execute",
            action="add_hop",
            expected_revision=revision,
            values={"recipe_addition_index": "0"},
        )
        self.assertFalse(repeated["success"])
        state = await mark(1, 0.002, 23)
        second = state["journal"][-1]["entries"][-1]["entry"]
        state = (
            await command(
                "delete_entry", expected_revision=revision, entry_id=first["id"]
            )
        )["result"]["state"]
        revision = state["revision"]
        self.assertEqual(state["additions"], active_positions)
        self.assertEqual(state["journal"][-1]["entries"][-1]["entry"], second)
        state = await execute("add_hop", recipe_addition_index="0")
        replacement = state["journal"][-1]["entries"][-1]["entry"]
        self.assertNotEqual(replacement["id"], first["id"])
        self.assertGreater(replacement["occurred_at"], first["occurred_at"])
        state = (
            await command(
                "correct_entry",
                expected_revision=revision,
                entry_id=replacement["id"],
                occurred_at=boil_at,
                values={"amount": 12},
            )
        )["result"]["state"]
        revision = state["revision"]
        [edited] = [
            row["entry"]
            for row in state["journal"][-1]["entries"]
            if row["entry"]["id"] == replacement["id"]
        ]
        self.assertEqual(edited["amount"], {"value": 12, "unit": "g"})
        self.assertEqual(edited["occurred_at"], boil_at)
        self.assertEqual(state["additions"], active_positions)

        storage = self.hass.data[STORAGE]

        def persist_legacy_dose(store: Any) -> Any:
            with store.transaction():
                current = store.read("batch", batch_id)
                payload = current.payload
                entry = next(
                    item
                    for item in payload["brew"]["journal"]
                    if item["id"] == second["id"]
                )
                del entry["amount"]
                return store.update(
                    "batch",
                    batch_id,
                    payload,
                    summary=batch_summary(payload),
                    expected_revision=current.revision,
                )

        legacy = await storage.async_run(persist_legacy_dose)
        revision = legacy.revision
        reopened = (await command("get"))["result"]
        [legacy_row] = [
            row
            for row in reopened["journal"][-1]["entries"]
            if row["entry"]["id"] == second["id"]
        ]
        self.assertEqual(reopened["revision"], revision)
        self.assertEqual(
            legacy_row["entry"],
            {key: value for key, value in second.items() if key != "amount"},
        )
        self.assertNotIn("amount", legacy_row["form"]["data"])
        [dose_field] = [
            field for field in legacy_row["form"]["schema"] if field["name"] == "amount"
        ]
        self.assertEqual(dose_field["selector"]["number"]["unit_of_measurement"], "g")
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)), legacy
        )
        result = await command(
            "correct_entry",
            expected_revision=revision,
            entry_id=second["id"],
            values={"amount": 9},
        )
        revision = result["result"]["state"]["revision"]
        reopened = (await command("get"))["result"]
        [corrected] = [
            row
            for row in reopened["journal"][-1]["entries"]
            if row["entry"]["id"] == second["id"]
        ]
        self.assertEqual(
            corrected["entry"], {**second, "amount": {"unit": "g", "value": 9}}
        )
        self.assertEqual(corrected["form"]["data"]["amount"], 9)
        self.assertEqual(reopened["revision"], revision)
        self.assertEqual(reopened["additions"], active_positions)
        persisted = await storage.async_run(lambda store: store.read("batch", batch_id))
        self.assertEqual(
            persisted.payload["brew"]["recipe"], legacy.payload["brew"]["recipe"]
        )
        durations = {
            row["entry"]["id"]: row.get("boil_seconds")
            for row in reopened["journal"][-1]["entries"]
        }
        self.assertAlmostEqual(
            durations[replacement["id"]] - durations[second["id"]],
            (
                datetime.fromisoformat(second["occurred_at"])
                - datetime.fromisoformat(boil_at)
            ).total_seconds(),
        )

        await execute("finish_boil")
        state = await execute("observe_wort", temperature=18)
        early_at = state["journal"][-1]["entries"][-1]["entry"]["occurred_at"]
        state = await execute("observe_wort", temperature=25, value=12)
        self.assertEqual(
            [point["temperature_c"] for point in state["cooling"]], [100, 18, 25]
        )
        self.assertEqual(
            state["journal"][-1]["entries"][-1]["entry"]["metric"], "volume"
        )
        [measurement] = [
            action
            for action in await historical("cooling", early_at)
            if action["name"] == "observe_wort"
        ]
        self.assertNotIn("temperature", measurement["form"]["data"])

        later = state["journal"][-1]["entries"][-1]["entry"]
        tied = (
            await command(
                "correct_entry",
                entry_id=later["id"],
                expected_revision=revision,
                occurred_at=early_at,
                values={"value": 12, "temperature": 25},
            )
        )["result"]["state"]
        revision = tied["revision"]
        self.assertEqual(
            [point["temperature_c"] for point in tied["cooling"]], [100, 18, 25]
        )
        elapsed = (
            datetime.fromisoformat(early_at)
            - datetime.fromisoformat(tied["cooling"][0]["occurred_at"])
        ).total_seconds()
        self.assertAlmostEqual(tied["cooling_c_per_minute"], 75 * 60 / elapsed)

        await execute("prepare_fermenter")
        await execute("finish_cooling")
        await execute("record_transfer", name="Main", yeast_index="0")
        state = await execute("finish_brew")
        [transition] = [row["entry"] for row in state["journal"][-1]["entries"]]
        completed_at = transition["occurred_at"]
        delete = await command(
            "delete_entry", entry_id=transition["id"], expected_revision=revision
        )
        self.assertEqual(delete["error"]["code"], "invalid_brew_input")
        [note] = await historical("completed", completed_at)
        self.assertEqual(note["name"], "add_note")
        state = (
            await command(
                "add_historical",
                stage="completed",
                action="add_note",
                occurred_at=completed_at,
                expected_revision=revision,
                values={"text": "Brew complete"},
            )
        )["result"]["state"]
        self.assertEqual(
            state["journal"][-1]["entries"][-1]["entry"]["text"], "Brew complete"
        )

    async def test_transfer_completion_preserves_facts_and_checks_latest_revision(
        self,
    ) -> None:
        self.client = self._connect(admin=False)
        for measured in (False, True):
            with self.subTest(measured=measured):
                await self._check_transfer_completion(measured=measured)

    async def _check_transfer_completion(self, *, measured: bool) -> None:
        recipe = {
            name: value for name, value in self.original.items() if name != "mash"
        }
        [first_strain] = recipe["ingredients"]["culture_additions"]
        recipe["ingredients"] = {
            **recipe["ingredients"],
            "culture_additions": [first_strain, {**first_strain, "name": "S-04"}],
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        started = await self._start_brew_for_ws(
            recipe_id=imported["result"]["recipe"]["id"]
        )
        batch_id, revision = started["batch"]["id"], started["revision"]

        async def command(name: str, **fields: object) -> dict:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        async def request(
            action: str, *, confirm: bool = False, **values: object
        ) -> dict:
            return await self._execute_brew(
                batch_id,
                action,
                expected_revision=revision,
                confirm_skips=confirm,
                values=values,
            )

        async def execute(
            action: str, *, confirm: bool = False, **values: object
        ) -> dict:
            nonlocal revision
            response = await request(action, confirm=confirm, **values)
            self.assertTrue(response["success"], response)
            self.assertEqual(response["result"]["outcome"], "applied")
            state = response["result"]["state"]
            self.assertEqual(state["revision"], revision + 1)
            revision = state["revision"]
            return state

        for action in (
            *_START_MASH,
            "finish_mashing",
            "finish_lautering",
            "start_boil",
            "finish_boil",
        ):
            await execute(action, confirm=True)

        self.assertFalse((await request("finish_cooling", confirm=True))["success"])
        state = await execute("prepare_fermenter")
        ready = state["journal"][-1]["entries"][-1]["entry"]["id"]
        await execute("observe_wort", temperature=18)
        state = await execute("finish_cooling")
        self.assertIsNone(state["transferred_l"])
        self.assertFalse((await request("finish_brew", confirm=True))["success"])
        self.assertFalse(
            (await command("delete_entry", expected_revision=revision, entry_id=ready))[
                "success"
            ]
        )
        transfer_form = next(
            action["form"]
            for action in state["commands"]
            if action["name"] == "record_transfer"
        )
        self.assertEqual(
            transfer_form["data"],
            {"name": recipe["name"], "temperature": 18, "yeast_index": "none"},
        )
        self.assertEqual(transfer_form["rows"], [["volume", "temperature"]])

        for invalid in ({}, {"name": "  "}):
            self.assertFalse((await request("record_transfer", **invalid))["success"])
            self.assertEqual((await command("get"))["result"]["revision"], revision)

        state = await execute(
            "record_transfer", name=" Main ", volume=7, temperature=20, yeast_index="0"
        )
        first = state["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(first["name"], "Main")
        self.assertEqual(state["transferred_l"], 7)
        self.assertEqual(first["yeast_index"], 0)
        self.assertIn("yeast_occurred_at", first)
        self.assertNotIn("amount", first)
        state = await execute("measure_residual", value=0, temperature=18)
        self.assertEqual(state["residual_l"], 0)

        state = await execute("record_transfer", name="Split", volume=6)
        second = state["journal"][-1]["entries"][-1]["entry"]
        self.assertIsNone(state["transferred_l"])
        self.assertIsNone(state["residual_l"])
        edit_form = state["journal"][-1]["entries"][-1]["form"]
        self.assertEqual(
            edit_form["rows"],
            [["volume", "volume_unit"], ["temperature", "temperature_unit"]],
        )
        self.assertEqual(edit_form["data"]["volume"], 6)
        self.assertEqual(edit_form["data"]["volume_unit"], "l")
        self.assertNotIn("temperature", edit_form["data"])
        self.assertIsNone(second["yeast_index"])
        self.assertNotIn("temperature", second)
        self.assertFalse((await request("finish_brew", confirm=True))["success"])
        stale_revision = revision
        state = await execute(
            "record_transfer_yeast", entry_id=second["id"], yeast_index="1"
        )
        pitched = state["journal"][-1]["entries"][-1]["entry"]
        self.assertEqual(pitched["occurred_at"], second["occurred_at"])
        self.assertGreater(pitched["yeast_occurred_at"], pitched["occurred_at"])
        self.assertEqual(pitched["yeast_index"], 1)
        state = await execute(
            "record_transfer_yeast", entry_id=second["id"], yeast_index="none"
        )
        self.assertEqual(state["journal"][-1]["entries"][-1]["entry"], second)
        state = await execute(
            "record_transfer_yeast", entry_id=second["id"], yeast_index="1"
        )
        pitched_again = state["journal"][-1]["entries"][-1]["entry"]
        self.assertGreater(
            pitched_again["yeast_occurred_at"], pitched["yeast_occurred_at"]
        )

        edit = await command(
            "correct_entry",
            entry_id=second["id"],
            expected_revision=revision,
            values={
                "volume": 6,
                "temperature": 20,
                "yeast_index": "1",
                "yeast_occurred_at": pitched["yeast_occurred_at"],
            },
        )
        self.assertTrue(edit["success"], edit)
        state = edit["result"]["state"]
        revision = state["revision"]
        self.assertEqual(state["transferred_l"], 13)
        self.assertEqual(
            state["journal"][-1]["entries"][-1]["entry"]["occurred_at"],
            second["occurred_at"],
        )
        self.assertEqual(
            state["journal"][-1]["entries"][-1]["entry"]["yeast_occurred_at"],
            pitched["yeast_occurred_at"],
        )
        if measured:
            await execute(
                "measure_og_sample", hydrometer=1.050, hydrometer_temperature=20
            )
            await execute("measure_residual", value=0, temperature=20)
        else:
            cleared = await command(
                "correct_entry",
                entry_id=second["id"],
                expected_revision=revision,
                values={"volume": 6, "yeast_index": "1"},
            )
            state = cleared["result"]["state"]
            revision = state["revision"]
            self.assertIsNone(state["transferred_l"])
            self.assertNotIn(
                "temperature", state["journal"][-1]["entries"][-1]["entry"]
            )

        stale = await command(
            "execute",
            action="finish_brew",
            expected_revision=stale_revision,
            confirm_skips=True,
        )
        self.assertEqual(stale["result"]["outcome"], "revision_conflict")
        if not measured:
            warning = (await request("finish_brew"))["result"]
            self.assertEqual(warning["outcome"], "confirmation_required")
            self.assertEqual(
                warning["skipped_actions"],
                ["measure_transfer_readings", "measure_og_sample", "measure_residual"],
            )
            self.assertEqual(warning["state"]["revision"], revision)
        state = await execute("finish_brew", confirm=not measured)
        self.assertEqual(state["stage"], "completed")
        for name in ("  ", "Renamed"):
            reply = await command(
                "correct_entry",
                entry_id=first["id"],
                expected_revision=revision,
                values={
                    "name": name,
                    "volume": 7,
                    "temperature": 20,
                    "yeast_index": "0",
                },
            )
            if name == "Renamed":
                state = reply["result"]["state"]
                revision = state["revision"]
                rows = [
                    row["entry"]
                    for group in state["journal"]
                    for row in group["entries"]
                ]
                self.assertEqual(
                    next(row["name"] for row in rows if row["id"] == first["id"]), name
                )
            else:
                self.assertFalse(reply["success"])
                self.assertEqual((await command("get"))["result"]["revision"], revision)

        report = (await command("report"))["result"]
        self.assertEqual(report["volumes"]["transferred_l"], 13 if measured else None)

        storage = self.hass.data[STORAGE]

        async def read() -> StoredDocument[dict] | None:
            return await storage.async_run(lambda store: store.read("batch", batch_id))

        before_time_edit = await read()
        assert before_time_edit is not None
        corrected = await command(
            "correct_entry",
            entry_id=second["id"],
            expected_revision=revision,
            values={
                "volume": 6,
                **({"temperature": 20} if measured else {}),
                "yeast_index": "1",
                "yeast_occurred_at": pitched_again["yeast_occurred_at"],
            },
        )
        self.assertTrue(corrected["success"], corrected)
        revision += 1
        completed = await read()
        assert completed is not None
        self.assertEqual(completed.revision, revision)
        self.assertEqual(
            completed.payload["brew"]["journal"],
            [
                {**entry, "yeast_occurred_at": pitched_again["yeast_occurred_at"]}
                if entry["id"] == second["id"]
                else entry
                for entry in before_time_edit.payload["brew"]["journal"]
            ],
        )
        for name, fields in (
            (
                "correct_entry",
                {
                    "entry_id": second["id"],
                    "values": {"volume": 6, "yeast_index": "none"},
                },
            ),
            (
                "add_historical",
                {
                    "stage": "transfer",
                    "action": "record_transfer",
                    "occurred_at": second["occurred_at"],
                    "values": {"yeast_index": "none"},
                },
            ),
        ):
            refused = await command(name, expected_revision=revision, **fields)
            self.assertFalse(refused["success"], refused)
            self.assertEqual(await read(), completed)

        removed = await command(
            "delete_entry", expected_revision=revision, entry_id=first["id"]
        )
        self.assertTrue(removed["success"], removed)
        remaining = await read()
        assert remaining is not None
        self.assertEqual(remaining.revision, revision + 1)
        self.assertEqual(
            remaining.payload["brew"]["journal"],
            [
                entry
                for entry in completed.payload["brew"]["journal"]
                if entry["id"] != first["id"]
            ],
        )
        refused = await command(
            "delete_entry", expected_revision=remaining.revision, entry_id=second["id"]
        )
        self.assertFalse(refused["success"])
        self.assertEqual(await read(), remaining)

    async def test_chiller_exit_warning_depends_on_main_chiller(self) -> None:
        self.original["boil"] = {"boil_time": {"value": 5, "unit": "min"}}
        recipe_id = await self._import_plannable_recipe()
        for cooling in (
            {"use_prechiller": True},
            {"chiller_type": "plate", "use_prechiller": True},
            {"chiller_type": "counterflow"},
            {"chiller_type": "none"},
            {"chiller_type": "immersion", "use_prechiller": False},
        ):
            with self.subTest(cooling=cooling):
                created = (
                    await self._batch_command(
                        "create",
                        recipe_id=recipe_id,
                        planned_at="2026-12-07T10:00:00Z",
                        mash_water_volume=10,
                        sparge_water_volume=0,
                        sparge_water_reserve_volume=0,
                        **cooling,
                    )
                )["result"]
                batch_id = created["batch"]["id"]
                started = (
                    await self._batch_command(
                        "start",
                        batch_id=batch_id,
                        expected_revision=created["revision"],
                        expected_recipe_revision=1,
                    )
                )["result"]
                revision = started["revision"]
                for action in (
                    *_START_MASH,
                    "finish_mashing",
                    "finish_lautering",
                    "start_boil",
                ):
                    response = await self._command(
                        "execute",
                        namespace="brews",
                        batch_id=batch_id,
                        action=action,
                        expected_revision=revision,
                        confirm_skips=True,
                    )
                    self.assertTrue(response["success"], response)
                    state = response["result"]["state"]
                    revision = state["revision"]
                commands = {command["name"]: command for command in state["commands"]}
                immersion = cooling.get("chiller_type") == "immersion"
                self.assertEqual("insert_chiller" in commands, immersion)
                self.assertEqual(
                    "insert_chiller" in commands["finish_boil"]["skipped_actions"],
                    immersion,
                )

                if immersion:
                    self.assertEqual(
                        state["chiller_schedule"],
                        {"elapsed_seconds": 0, "due_at": state["stage_started_at"]},
                    )
                else:
                    self.assertNotIn("chiller_schedule", state)

                for action in ("finish_boil", "prepare_fermenter", "finish_cooling"):
                    response = await self._execute_brew(
                        batch_id,
                        action,
                        expected_revision=revision,
                        confirm_skips=True,
                        values={},
                    )
                    self.assertTrue(response["success"], response)
                    state = response["result"]["state"]
                    revision = state["revision"]
                    if action == "finish_boil":
                        self.assertEqual(
                            state.get("kettle_cooling", False),
                            cooling.get("chiller_type") in {"immersion", "none"},
                        )
                        cooling_stage = state["journal"][-1]
                        self.assertEqual(cooling_stage["stage"], "cooling")
                        self.assertFalse(
                            any(
                                item["entry"]["type"] == "measurement"
                                and not item["entry"].get("automatic")
                                for item in cooling_stage["entries"]
                            )
                        )
                self.assertEqual(state["stage"], "transfer")
                self.assertNotIn("kettle_cooling", state)

    async def test_saved_legacy_transfer_respects_the_actual_stage(self) -> None:
        for policy in ("warn", "block"):
            with self.subTest(policy=policy):
                await self._check_saved_legacy_transfer(policy)

    async def _check_saved_legacy_transfer(self, policy: str) -> None:
        started = await self._start_brew_for_ws()
        batch = started["batch"]
        batch_id = batch["id"]
        brew = batch["brew"]
        del brew["recipe"]["beerjson"]["ingredients"]["culture_additions"]
        stage = "rack_to_fermenter"
        brew["process"] = {
            "initial_stage": stage,
            "stages": [
                {
                    "name": stage,
                    "commands": [
                        {
                            "name": "record_transfer",
                            "type": "transfer",
                            "on_stage_exit": policy,
                        },
                        {"name": "finish_brew", "to": "completed"},
                    ],
                },
                {"name": "completed"},
            ],
        }
        storage = self.hass.data[STORAGE]

        def save(store: DocumentStore) -> StoredDocument[dict]:
            with store.transaction():
                return store.update(
                    "batch",
                    batch_id,
                    batch,
                    summary=batch_summary(batch),
                    expected_revision=started["revision"],
                )

        async def command(name: str, **fields: object) -> dict:
            return await self._command(
                name, namespace="brews", batch_id=batch_id, **fields
            )

        saved = await storage.async_run(save)
        state = (await command("get"))["result"]
        self.assertEqual(state["revision"], saved.revision)
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)), saved
        )
        [exit_command] = [
            item for item in state["commands"] if item["name"] == "finish_brew"
        ]
        field = "skipped_actions" if policy == "warn" else "blocking_actions"
        self.assertEqual(exit_command[field], ["record_transfer"])
        response = await command(
            "execute",
            action="record_transfer",
            expected_revision=saved.revision,
            values={
                "volume": 7,
                "temperature": 20,
                "fermentation_device_id": "existing-pairing",
            },
        )
        self.assertTrue(response["success"], response)
        state = response["result"]["state"]
        self.assertEqual(state["revision"], saved.revision + 1)
        [row] = state["journal"][0]["entries"]
        transfer = row["entry"]
        self.assertEqual(transfer["stage"], stage)
        self.assertEqual(transfer["fermentation_device_id"], "existing-pairing")
        self.assertNotIn("yeast_index", transfer)
        persisted = await storage.async_run(lambda store: store.read("batch", batch_id))
        reopened = (await command("get"))["result"]
        self.assertEqual(reopened["revision"], state["revision"])
        self.assertEqual(reopened["commands"], state["commands"])
        self.assertEqual(reopened["journal"][0]["entries"], [row])
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)),
            persisted,
        )
        [exit_command] = [
            item for item in state["commands"] if item["name"] == "finish_brew"
        ]
        self.assertFalse(exit_command.get(field))
        response = await command(
            "execute", action="finish_brew", expected_revision=state["revision"]
        )
        self.assertEqual(response["result"]["outcome"], "applied")
        completed = await storage.async_run(lambda store: store.read("batch", batch_id))
        assert completed is not None
        self.assertEqual(completed.revision, saved.revision + 2)
        self.assertEqual(completed.payload["brew"]["journal"][0], transfer)
        self.assertEqual(completed.payload["brew"]["process"], brew["process"])
        self.assertNotIn(
            "culture_additions",
            completed.payload["brew"]["recipe"]["beerjson"]["ingredients"],
        )
