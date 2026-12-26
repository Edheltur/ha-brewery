"""Verify Brewery's flow contract over its persisted transfer identities."""

from pathlib import Path
from sqlite3 import OperationalError
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock, patch

from brew_fixtures import completed_brew_batch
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
from custom_components.brewery.domain.storage.sqlite import DocumentStore


class FermentationTransferTest(IsolatedAsyncioTestCase):
    def test_default_and_distinct_transfer_names(self) -> None:
        brew = DocumentLoader().batch_payload(completed_brew_batch())["brew"]
        assert "journal" in brew
        name = brew["recipe"]["beerjson"]["name"]
        self.assertEqual(_proposals(brew, name)["name"], name)
        self.assertEqual(_proposals(brew, "Tank 2")["name"], f"{name} — Tank 2")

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
