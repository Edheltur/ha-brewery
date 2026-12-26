import asyncio
from dataclasses import asdict
from pathlib import Path
from shutil import copyfile
from unittest.mock import patch
from uuid import UUID

from ws_support import WebSocketTestCase, receive

from custom_components.brewery import async_setup_entry, async_unload_entry
from custom_components.brewery.backup import async_post_backup, async_pre_backup
from custom_components.brewery.documents.hop_catalog import (
    hop_candidates,
    hop_card_details,
)

_FACTS = {"name": "Northern Brewer", "observed_on": "2026-12-26"}


class HopPackageWebSocketTest(WebSocketTestCase):
    async def _package(self, command: str, **fields: object) -> dict:
        return await self._command(command, namespace="hop_packages", **fields)

    async def test_distinct_uuids_facts_and_permissions(self) -> None:
        self.client = self._connect(admin=False)
        self.assertEqual((await self._package("list"))["result"], [])
        facts = {
            **_FACTS,
            "declared_aa_pct": 0,
            "form": {"kind": "unsupported", "label": "CO₂ extract", "source": "label"},
            "growing_origin": {"place": "Germany", "source": "reported"},
            "harvest_year": {"value": 2027, "source": "label"},
            "industrial_packed": {
                "precision": "day",
                "value": "2027-01-03",
                "source": "label",
            },
            "retail_repacked": {
                "precision": "month",
                "value": "2026-11",
                "source": "retail_manufacture_assumption",
            },
            "home_storage": {"temperature_c": -18, "packaging": "vacuum"},
        }
        first, second = [
            (await self._package("create", facts=facts))["result"] for _ in range(2)
        ]
        package_id = first["package"]["id"]
        other_id = second["package"]["id"]
        self.assertEqual(UUID(package_id).version, 4)
        self.assertEqual(UUID(other_id).version, 4)
        self.assertNotEqual(package_id, other_id)
        self.assertEqual(first["package"]["facts"], facts)
        self.assertEqual(second["package"]["facts"], facts)
        self.assertNotIn("catalog", first["package"])
        self.assertEqual(
            (await self._package("get", package_id=package_id))["result"], first
        )
        self.assertCountEqual((await self._package("list"))["result"], [first, second])
        updated = (
            await self._package(
                "update", package_id=package_id, expected_revision=1, facts=_FACTS
            )
        )["result"]
        self.assertEqual(updated["revision"], 2)
        self.assertEqual(updated["package"]["facts"], _FACTS)
        self.assertEqual(
            updated["presets"],
            {
                "home_temperature_c": -18,
                "home_packaging": "vacuum",
                "retail_packaging": "vacuum",
            },
        )
        for invalid_revision in (True, 0, "2"):
            reply = await self._package(
                "update",
                package_id=package_id,
                expected_revision=invalid_revision,
                facts={**_FACTS, "notes": "Invalid revision"},
            )
            self.assertEqual(reply["error"]["code"], "invalid_format")
        self.assertEqual(
            (await self._package("get", package_id=package_id))["result"], updated
        )
        denied = await self._package(
            "delete", package_id=package_id, expected_revision=2
        )
        self.assertEqual(denied["error"]["code"], "unauthorized")
        self.client = self._connect(admin=True)
        conflict = await self._package(
            "delete", package_id=package_id, expected_revision=1
        )
        self.assertEqual(conflict["error"]["code"], "revision_conflict")
        self.assertTrue(
            (await self._package("delete", package_id=package_id, expected_revision=2))[
                "success"
            ]
        )
        missing = await self._package("get", package_id=package_id)
        self.assertEqual(missing["error"]["code"], "hop_package_not_found")
        self.assertEqual((await self._package("list"))["result"], [second])

    async def test_validation_preserves_passport_on_refusal(self) -> None:
        for changes in (
            {"name": " \t"},
            {"observed_on": "2026-02-29"},
            {"declared_aa_pct": True},
            {"declared_aa_pct": -1},
            {
                "purchased": {
                    "precision": "month",
                    "value": "2026-13",
                    "source": "reported",
                }
            },
            {
                "industrial_packed": {
                    "precision": "day",
                    "value": "2026-08-01",
                    "source": "retail_manufacture_assumption",
                }
            },
            {"form": {"kind": "unsupported", "source": "label"}},
            {"retail_storage": {"temperature_c": -18}},
            {"retail_storage": {"packaging": "nitrogen"}},
            {"remaining_aa_pct": 7},
            {"weight_g": 100},
            {"f": 0.9},
        ):
            with self.subTest(changes=changes):
                reply = await self._package("create", facts={**_FACTS, **changes})
                self.assertEqual(reply["error"]["code"], "invalid_hop_package")
        self.assertEqual((await self._package("list"))["result"], [])

    async def test_exact_card_snapshot_survives_catalog_changes(self) -> None:
        key = hop_candidates(name=_FACTS["name"])[0].key
        details = hop_card_details(key)
        selection = asdict(key)
        stale = {**selection, "version": "older"}
        refused = await self._package("create", facts=_FACTS, selection=stale)
        self.assertEqual(refused["error"]["code"], "hop_card_unavailable")
        result = (await self._package("create", facts=_FACTS, selection=selection))[
            "result"
        ]
        package = result["package"]
        self.assertEqual(package["catalog"], asdict(details))
        self.assertEqual(package["facts"], _FACTS)
        package_id = package["id"]
        with patch(
            "custom_components.brewery.documents.hop_packages.hop_card_details",
            return_value=None,
        ) as lookup:
            self.assertEqual(
                (await self._package("get", package_id=package_id))["result"], result
            )
            changed = {
                "package_id": package_id,
                "facts": {**_FACTS, "notes": "Label corrected"},
            }
            saved = (await self._package("update", **changed, expected_revision=1))[
                "result"
            ]
            self.assertEqual(saved["package"]["catalog"], package["catalog"])
            lookup.assert_not_called()
            reply = await self._package(
                "update", **changed, expected_revision=2, selection=stale
            )
            self.assertEqual(reply["error"]["code"], "hop_card_unavailable")
            self.assertEqual(
                (await self._package("get", package_id=package_id))["result"], saved
            )
            cleared = (
                await self._package(
                    "update", **changed, expected_revision=2, selection=None
                )
            )["result"]
            self.assertNotIn("catalog", cleared["package"])

        other_key = hop_candidates(name=_FACTS["name"])[1].key
        replacement = (
            await self._package(
                "update", **changed, expected_revision=3, selection=asdict(other_key)
            )
        )["result"]
        self.assertEqual(
            replacement["package"]["catalog"], asdict(hop_card_details(other_key))
        )
        self.assertEqual(replacement["package"]["facts"], changed["facts"])

    async def test_conflicting_writers_and_rollback(self) -> None:
        original = (await self._package("create", facts=_FACTS))["result"]
        package_id = original["package"]["id"]
        with self._denied_sqlite_commit():
            for command, args in (
                ("create", {"facts": _FACTS}),
                (
                    "update",
                    {
                        "package_id": package_id,
                        "expected_revision": 1,
                        "facts": {**_FACTS, "declared_aa_pct": 0},
                    },
                ),
                ("delete", {"package_id": package_id, "expected_revision": 1}),
            ):
                with self.subTest(command=command):
                    reply = await self._package(command, **args)
                    self.assertEqual(reply["error"]["code"], "unknown_error")
        self.assertEqual((await self._package("list"))["result"], [original])

        response_queues = []
        for notes in ("first", "second"):
            client = self._connect(admin=False)
            response_queues.append(self.replies)
            client.async_handle(
                {
                    "id": 1,
                    "type": "brewery/hop_packages/update",
                    "package_id": package_id,
                    "expected_revision": 1,
                    "facts": {**_FACTS, "notes": notes},
                }
            )
        replies = await asyncio.gather(*(receive(queue) for queue in response_queues))
        (winner,) = (reply["result"] for reply in replies if reply["success"])
        (loser,) = (reply["error"] for reply in replies if not reply["success"])
        self.assertEqual(loser["code"], "revision_conflict")
        self.assertEqual(winner["revision"], 2)
        self.client = self._connect(admin=False)
        self.assertEqual(
            (await self._package("get", package_id=package_id))["result"], winner
        )

    async def test_legacy_recipe_and_batch_and_passport_restore_together(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        batch_id = await self._create_batch_id(recipe_id, "2090-01-01T10:00:00+05:00")
        recipe_before = (await self._command("get", recipe_id=recipe_id))["result"]
        batch_before = (await self._batch_command("get", batch_id=batch_id))["result"]
        selection = asdict(hop_candidates(name=_FACTS["name"])[0].key)
        passport = (await self._package("create", facts=_FACTS, selection=selection))[
            "result"
        ]
        package_id = passport["package"]["id"]
        passport = (
            await self._package(
                "update",
                package_id=package_id,
                expected_revision=1,
                facts={**_FACTS, "declared_aa_pct": 0},
            )
        )["result"]
        root = Path(self.directory)
        path = root / ".storage" / "brewery" / "brewery.sqlite3"
        backup = root / "backup.sqlite3"
        await async_pre_backup(self.hass)
        try:
            copyfile(path, backup)
        finally:
            await async_post_backup(self.hass)
        self.assertTrue(
            (await self._package("delete", package_id=package_id, expected_revision=2))[
                "success"
            ]
        )
        self.assertEqual(
            (await self._command("get", recipe_id=recipe_id))["result"], recipe_before
        )
        self.assertEqual(
            (await self._batch_command("get", batch_id=batch_id))["result"],
            batch_before,
        )
        self.assertTrue(await async_unload_entry(self.hass, self.entry))
        backup.replace(path)
        self.assertTrue(await async_setup_entry(self.hass, self.entry))
        self.assertEqual(
            (await self._package("get", package_id=package_id))["result"], passport
        )
        self.assertEqual(
            (await self._command("get", recipe_id=recipe_id))["result"], recipe_before
        )
        self.assertEqual(
            (await self._batch_command("get", batch_id=batch_id))["result"],
            batch_before,
        )
