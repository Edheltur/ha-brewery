"""Verify Brewery's flow contract over its persisted transfer identities."""

from datetime import timedelta
from pathlib import Path
from sqlite3 import OperationalError
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock, patch

from brew_fixtures import BREW_START, completed_brew_batch, journal_entry
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.loader import IntegrationNotFound

from custom_components.brewery.adapters.fermentation import (
    _proposals,
    async_transfer_flow,
)
from custom_components.brewery.adapters.storage import BreweryStorage
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.catalog_projection import (
    batch_summaries,
    batch_summary,
)
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.efsm import CommandUnavailable
from custom_components.brewery.domain.efsm.brew_report import calculate_brew_report
from custom_components.brewery.domain.efsm.transfer import (
    fermentation_anchors,
    transferred_volume_l,
)
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    RevisionConflictError,
)


class FermentationTransferTest(IsolatedAsyncioTestCase):
    def test_default_and_distinct_transfer_names(self) -> None:
        brew = DocumentLoader().batch_payload(completed_brew_batch())["brew"]
        assert "journal" in brew
        name = brew["recipe"]["beerjson"]["name"]
        [anchor] = fermentation_anchors(brew)
        self.assertEqual(_proposals(brew, {**anchor, "name": name})["name"], name)
        self.assertEqual(
            _proposals(brew, {**anchor, "name": "Tank 2"})["name"], f"{name} — Tank 2"
        )

    async def test_first_transfer_does_not_inherit_second_tanks_gravity(self) -> None:
        directory = Path(self.enterContext(TemporaryDirectory()))
        hass = HomeAssistant(str(directory))
        self.addAsyncCleanup(hass.async_stop, force=True)
        storage = BreweryStorage(hass, directory / "brewery.sqlite")
        await storage.async_initialize()
        batch = DocumentLoader().batch_payload(completed_brew_batch())
        brew = batch["brew"]
        assert "journal" in brew
        first = next(row for row in brew["journal"] if row["type"] == "transfer")
        first["name"] = "A"
        first_sample = next(row for row in brew["journal"] if row["type"] == "sample")
        first_reading = first_sample["hydrometer"]
        first_reading["value"]["value"] = 1.090
        brew["journal"].extend(
            [
                journal_entry(
                    159,
                    "transfer",
                    "transfer",
                    id="transfer_b",
                    name="B",
                    volume=first["volume"],
                ),
                journal_entry(
                    160,
                    "transfer",
                    "sample",
                    id="sample_b",
                    checkpoint="end",
                    hydrometer={
                        **first_reading,
                        "value": {"value": 1.070, "unit": "sg"},
                    },
                ),
            ]
        )
        await storage.async_run(
            lambda store: store.insert(
                "batch", batch["id"], batch, summary=batch_summary(batch)
            )
        )
        flow = AsyncMock(
            return_value={"type": FlowResultType.FORM, "flow_id": "tank-a"}
        )
        hass.config_entries = SimpleNamespace(
            flow=SimpleNamespace(
                async_init=flow, async_progress_by_handler=Mock(return_value=[])
            ),
            async_entry_for_domain_unique_id=Mock(return_value=None),
        )

        async def send(action):
            return await async_transfer_flow(
                hass,
                storage,
                DocumentLoader(),
                "admin",
                batch["id"],
                first["id"],
                action=action,
            )

        opened = await send("open")
        request = flow.call_args.kwargs["data"]
        identity = request["batch_id"]

        def correct_b(store: DocumentStore) -> None:
            current = store.read("batch", batch["id"])
            assert current is not None
            raw = current.payload
            sample = next(
                row for row in raw["brew"]["journal"] if row["id"] == "sample_b"
            )
            sample["hydrometer"]["value"]["value"] = 1.075
            with store.transaction():
                store.update(
                    "batch",
                    batch["id"],
                    raw,
                    summary=batch_summary(raw),
                    expected_revision=current.revision,
                )

        await storage.async_run(correct_b)
        hass.config_entries.flow.async_progress_by_handler.return_value = [opened]
        flow.return_value = {
            "type": FlowResultType.ABORT,
            "reason": "already_in_progress",
            "description_placeholders": {"active_flow_id": "tank-a"},
        }
        self.assertEqual(await send("open"), opened)
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})

        storage = BreweryStorage(hass, directory / "brewery.sqlite")
        await storage.async_initialize()
        hass.config_entries.async_entry_for_domain_unique_id.return_value = (
            SimpleNamespace(source="prefill")
        )
        flow.return_value = {
            "type": FlowResultType.ABORT,
            "reason": "already_created",
            "description_placeholders": {"batch_id": identity, "entry_id": "device-a"},
        }
        linked = await send("recover")
        self.assertEqual(linked["entry_id"], "device-a")
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})
        self.assertEqual(await send("recover"), linked)
        current = await storage.async_run(
            lambda store: store.read("batch", batch["id"])
        )
        self.assertEqual(current.revision, 4)
        by_id = {row["id"]: row for row in current.payload["brew"]["journal"]}
        self.assertEqual(by_id[first["id"]]["fermentation_batch_id"], identity)
        self.assertNotIn("fermentation_batch_id", by_id["transfer_b"])
        self.assertTrue(request["name"].endswith(" — A"))
        self.assertIn(request.get("initial_sg"), (None, 1.090))

    async def test_direct_preparation_recovers_after_completion(self) -> None:
        directory = Path(self.enterContext(TemporaryDirectory()))
        hass = HomeAssistant(str(directory))
        self.addAsyncCleanup(hass.async_stop, force=True)
        storage = BreweryStorage(hass, directory / "brewery.sqlite")
        await storage.async_initialize()
        raw = completed_brew_batch()
        stage = "prepare_in_fermenter"
        raw["brew"]["journal"] = []
        raw["brew"]["process"] = {
            "initial_stage": stage,
            "stages": [
                {
                    "name": stage,
                    "commands": [
                        {
                            "name": "record_fermenter_preparation",
                            "type": "fermenter_preparation",
                            "on_stage_exit": "block",
                        },
                        {
                            "name": "record_transfer_yeast",
                            "type": "transfer_yeast",
                            "on_stage_exit": "block",
                        },
                        {"name": "finish_brew", "to": "completed"},
                    ],
                },
                {"name": "completed"},
            ],
        }
        loader = DocumentLoader()
        with self.assertRaisesRegex(
            ValueError, "Invalid pinned fermenter preparation stage"
        ):
            loader.batch_payload(raw)
        recipe = raw["brew"]["recipe"]["beerjson"]
        recipe["type"] = "extract"
        recipe.pop("boil")
        batch = loader.batch_payload(raw)
        batch_id = batch["id"]
        await storage.async_run(
            lambda store: store.insert(
                "batch", batch_id, batch, summary=batch_summary(batch)
            )
        )

        async def execute(name, payload, revision, minute):
            return await storage.async_run(
                lambda store: BrewJournal(store, loader, {}).execute(
                    batch_id,
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=BREW_START + timedelta(minutes=minute),
                )
            )

        with self.assertRaises(CommandUnavailable):
            await execute("finish_brew", {}, 1, 1)
        a = await execute("record_fermenter_preparation", {"name": "A"}, 1, 2)
        b = await execute(
            "record_fermenter_preparation",
            {
                "name": "B",
                "yeast_index": 0,
                "measured_volume": {"value": 8, "unit": "l"},
                "temperature": {"value": 20, "unit": "C"},
            },
            a.revision,
            3,
        )
        brew = b.payload["brew"]
        assert "journal" in brew
        anchor_a, anchor_b = fermentation_anchors(brew)
        self.assertIsNone(transferred_volume_l(brew))
        self.assertNotIn("factual_ibu", b.payload)

        flow = AsyncMock(
            return_value={"type": FlowResultType.FORM, "flow_id": "direct-a"}
        )
        hass.config_entries = SimpleNamespace(
            flow=SimpleNamespace(
                async_init=flow, async_progress_by_handler=Mock(return_value=[])
            ),
            async_entry_for_domain_unique_id=Mock(return_value=None),
        )

        async def send(action):
            return await async_transfer_flow(
                hass, storage, loader, "admin", batch_id, anchor_a["id"], action=action
            )

        self.assertEqual((await send("open"))["status"], "form")
        request = flow.call_args.kwargs["data"]
        identity = request["batch_id"]
        self.assertNotIn("initial_sg", request)
        current_revision = b.revision + 1
        with self.assertRaises(RevisionConflictError):
            await execute(
                "record_transfer_yeast",
                {"entry_id": anchor_a["id"], "yeast_index": 0},
                b.revision,
                4,
            )
        with self.assertRaises(CommandUnavailable):
            await execute("finish_brew", {}, current_revision, 4)
        entered = await execute(
            "record_transfer_yeast",
            {"entry_id": anchor_a["id"], "yeast_index": 0},
            current_revision,
            5,
        )
        pending = await execute("finish_brew", {}, entered.revision, 6)
        self.assertEqual(batch_summary(pending.payload)["status"], "completed")
        pending_brew = pending.payload["brew"]
        assert "journal" in pending_brew
        pending_a, pending_b = fermentation_anchors(pending_brew)
        self.assertEqual(
            pending_a["yeast_occurred_at"],
            (BREW_START + timedelta(minutes=5)).isoformat(),
        )
        self.assertEqual(pending_b, anchor_b)
        report = calculate_brew_report(
            pending.payload, pending_brew, BREW_START + timedelta(minutes=7)
        )
        self.assertIsNone(report.volumes.transferred_l)
        factual_ibu = pending.payload["factual_ibu"]
        self.assertEqual(factual_ibu["status"], "unavailable")
        self.assertEqual(factual_ibu["inputs"]["volume"]["fact_ids"], [])

        hass.config_entries.async_entry_for_domain_unique_id.return_value = (
            SimpleNamespace(source="prefill")
        )
        flow.return_value = {
            "type": FlowResultType.ABORT,
            "reason": "already_created",
            "description_placeholders": {
                "batch_id": identity,
                "entry_id": "direct-device-a",
            },
        }
        linked = await send("recover")
        self.assertEqual(linked["entry_id"], "direct-device-a")
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})
        self.assertEqual(await send("recover"), linked)
        with patch.object(
            DocumentStore, "read", side_effect=AssertionError("Full payload read")
        ):
            [catalog_row] = await storage.async_run(batch_summaries)
        summary = catalog_row[2]
        self.assertNotIn("transfers", summary)
        self.assertEqual(
            summary["fermenter_preparations"],
            [
                {
                    "id": anchor_a["id"],
                    "name": "A",
                    "fermentation_batch_id": identity,
                    "fermentation_entry_id": "direct-device-a",
                },
                {"id": anchor_b["id"], "name": "B"},
            ],
        )
        self.assertEqual(catalog_row[1], pending.revision + 1)

    async def test_resumes_original_form_then_preserves_confirmed_entry(self) -> None:
        directory = Path(self.enterContext(TemporaryDirectory()))
        hass = HomeAssistant(str(directory))
        self.addAsyncCleanup(hass.async_stop, force=True)
        storage = BreweryStorage(hass, directory / "brewery.sqlite")
        await storage.async_initialize()
        batch = DocumentLoader().batch_payload(completed_brew_batch())
        brew = batch["brew"]
        assert "journal" in brew
        transfer = next(
            entry for entry in brew["journal"] if entry["type"] == "transfer"
        )
        transfer["name"] = "Main"
        await storage.async_run(
            lambda store: store.insert(
                "batch", batch["id"], batch, summary=batch_summary(batch)
            )
        )
        flow = AsyncMock()
        entries = SimpleNamespace(
            flow=SimpleNamespace(
                async_init=flow,
                async_abort=Mock(),
                async_progress_by_handler=Mock(return_value=[]),
            ),
            async_entry_for_domain_unique_id=Mock(return_value=None),
        )
        hass.config_entries = entries

        async def send(action):
            return await async_transfer_flow(
                hass,
                storage,
                DocumentLoader(),
                "admin",
                batch["id"],
                transfer["id"],
                action=action,
            )

        manifest = self.enterContext(
            patch(
                "custom_components.brewery.adapters.fermentation.async_get_integration",
                return_value=SimpleNamespace(config_flow=True),
            )
        )
        self.assertEqual(await send("status"), {"status": "new"})
        manifest.side_effect = IntegrationNotFound("fermentation")
        self.assertEqual(await send("status"), {"status": "unavailable"})
        manifest.side_effect = None
        flow.assert_not_awaited()
        stored = await storage.async_run(lambda store: store.read("batch", batch["id"]))
        self.assertEqual(stored.revision, 1)

        flow.return_value = {"type": FlowResultType.FORM, "flow_id": "original"}
        opened = await send("open")
        request = flow.call_args.kwargs
        self.assertEqual(request["context"]["user_id"], "admin")
        self.assertEqual(request["data"]["initial_sg"], 1.05)
        self.assertEqual(request["data"]["start_delay_minutes"], 10)
        identity = request["data"]["batch_id"]
        code = identity.replace("-", "")[:12]
        self.assertEqual(
            opened, {"status": "form", "flow_id": "original", "request_code": code}
        )
        self.assertTrue(
            request["context"]["title_placeholders"]["name"].startswith(f"{code} · ")
        )
        self.assertFalse(request["data"]["name"].startswith(code))

        flow.return_value = {
            "type": FlowResultType.ABORT,
            "reason": "already_in_progress",
            "flow_id": "retry-attempt",
            "description_placeholders": {"active_flow_id": "original"},
        }
        entries.flow.async_progress_by_handler.return_value = [opened]
        self.assertEqual(await send("open"), opened)
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})

        flow.reset_mock()
        self.assertEqual(await send("status"), opened)
        entries.flow.async_progress_by_handler.assert_called_with(
            "fermentation",
            match_context={
                "source": "prefill",
                "unique_id": identity,
                "user_id": "admin",
            },
        )
        entries.flow.async_progress_by_handler.return_value = []
        self.assertEqual(await send("status"), {"status": "unconfirmed"})
        flow.assert_not_awaited()
        entries.flow.async_abort.assert_not_called()
        entries.flow.async_progress_by_handler.return_value = [opened]

        def correct_og(store: DocumentStore) -> None:
            current = store.read("batch", batch["id"])
            assert current is not None
            raw = current.payload
            sample = next(
                row for row in raw["brew"]["journal"] if row["type"] == "sample"
            )
            sample["hydrometer"]["value"]["value"] = 1.0538560587212333
            with store.transaction():
                store.update(
                    "batch",
                    batch["id"],
                    raw,
                    summary=batch_summary(raw),
                    expected_revision=current.revision,
                )

        await storage.async_run(correct_og)
        self.assertEqual(await send("open"), opened)
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})
        self.assertEqual(await send("cancel"), opened)
        # Native DELETE removes the old form; a new opening takes the revised measurement.
        entries.flow.async_progress_by_handler.return_value = []
        flow.return_value = {"type": FlowResultType.FORM, "flow_id": "reopened"}
        self.assertEqual((await send("open"))["flow_id"], "reopened")
        self.assertEqual(flow.call_args.kwargs["data"]["initial_sg"], 1.0539)
        persisted = await storage.async_run(
            lambda store: store.read("batch", batch["id"])
        )
        sample = next(
            row
            for row in persisted.payload["brew"]["journal"]
            if row["type"] == "sample"
        )
        self.assertEqual(sample["hydrometer"]["value"]["value"], 1.0538560587212333)

        entries.async_entry_for_domain_unique_id.return_value = SimpleNamespace(
            source="user"
        )
        self.assertEqual(await send("status"), {"status": "unconfirmed"})
        entries.async_entry_for_domain_unique_id.return_value = SimpleNamespace(
            source="prefill"
        )
        flow.reset_mock()
        self.assertEqual(await send("status"), {"status": "entry_exists"})
        entries.async_entry_for_domain_unique_id.assert_called_with(
            "fermentation", identity
        )
        flow.assert_not_awaited()
        flow.return_value = {
            "type": FlowResultType.ABORT,
            "reason": "already_created",
            "description_placeholders": {
                "batch_id": identity,
                "entry_id": "saved-entry",
                "initial_start": "1800000123.5",
            },
        }
        linked = {
            "status": "linked",
            "entry_id": "saved-entry",
            "initial_start": 1800000123.5,
        }
        created = flow.return_value
        flow.return_value = {"type": FlowResultType.FORM, "flow_id": "vanished-entry"}
        self.assertEqual(await send("open"), {"status": "unconfirmed"})
        entries.flow.async_abort.assert_called_once_with("vanished-entry")
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})
        flow.return_value = created
        with (
            patch.object(
                BrewJournal, "_save", side_effect=OperationalError("Write failed")
            ),
            self.assertRaisesRegex(OperationalError, "Write failed"),
        ):
            await send("recover")
        stored = await storage.async_run(lambda store: store.read("batch", batch["id"]))
        self.assertEqual(stored.revision, 3)
        self.assertEqual(await send("status"), {"status": "entry_exists"})
        with patch(
            "custom_components.brewery.adapters.fermentation._proposals",
            side_effect=AssertionError("Recovery must not select measurements"),
        ):
            self.assertEqual(await send("open"), linked)
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})

        with patch.object(
            DocumentStore, "read", side_effect=AssertionError("Full payload read")
        ):
            [catalog_row] = await storage.async_run(batch_summaries)
        self.assertEqual(
            catalog_row[2]["transfers"][0]["fermentation_entry_id"], "saved-entry"
        )

        # A later removal leaves the Brewery link and the original start intact.
        entries.async_entry_for_domain_unique_id.return_value = None
        flow.reset_mock()
        self.assertEqual(await send("open"), linked)
        self.assertEqual(await send("status"), linked)
        flow.assert_not_awaited()
        stored = await storage.async_run(lambda store: store.read("batch", batch["id"]))
        self.assertEqual(stored.revision, 4)
