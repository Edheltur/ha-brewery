"""Verify Brewery's flow contract over its persisted transfer identities."""

from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock

from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from test_brew_report import _batch

from custom_components.brewery.adapters.fermentation import async_transfer_flow
from custom_components.brewery.adapters.storage import BreweryStorage
from custom_components.brewery.documents.catalog_projection import batch_summary
from custom_components.brewery.documents.schema_loader import DocumentLoader


class FermentationTransferTest(IsolatedAsyncioTestCase):
    async def test_resumes_original_form_then_preserves_confirmed_entry(self) -> None:
        directory = Path(self.enterContext(TemporaryDirectory()))
        hass = HomeAssistant(str(directory))
        self.addAsyncCleanup(hass.async_stop, force=True)
        storage = BreweryStorage(hass, directory / "brewery.sqlite")
        await storage.async_initialize()
        batch = DocumentLoader().batch_payload(_batch())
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
            flow=SimpleNamespace(async_init=flow),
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
        self.assertEqual(await send("open"), opened)
        self.assertEqual(flow.call_args.kwargs["data"]["batch_id"], identity)

        entries.async_entry_for_domain_unique_id.return_value = object()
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
        self.assertEqual(await send("recover"), linked)
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})

        # A later removal leaves the Brewery link and the original start intact.
        entries.async_entry_for_domain_unique_id.return_value = None
        flow.reset_mock()
        self.assertEqual(await send("open"), linked)
        flow.assert_not_awaited()
        stored = await storage.async_run(lambda store: store.read("batch", batch["id"]))
        self.assertEqual(stored.revision, 3)
