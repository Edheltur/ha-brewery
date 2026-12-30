"""Verify Brewery's flow contract over its persisted transfer identities."""

import json
from datetime import timedelta
from pathlib import Path
from sqlite3 import OperationalError
from tempfile import TemporaryDirectory
from threading import get_ident
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock, patch

from brew_fixtures import (
    BREW_START,
    completed_brew_batch,
    journal_entry,
)
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.loader import IntegrationNotFound
from ws_support import WebSocketTestCase

from custom_components.brewery.adapters.fermentation import (
    _proposals,
    async_transfer_flow,
)
from custom_components.brewery.adapters.planning import run_planning_command
from custom_components.brewery.adapters.storage import BreweryStorage
from custom_components.brewery.adapters.websocket import STORAGE, _bjcp_catalog
from custom_components.brewery.documents import schema_loader
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.catalog_projection import (
    batch_summaries,
    batch_summary,
)
from custom_components.brewery.documents.hop_plan import hop_plan_basis
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.efsm import ActionAvailability, CommandUnavailable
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

    async def test_prefill_uses_archived_day_42_ibu_and_the_selected_portion(self):
        directory = Path(self.enterContext(TemporaryDirectory()))
        hass = HomeAssistant(str(directory))
        self.addAsyncCleanup(hass.async_stop, force=True)
        storage = BreweryStorage(hass, directory / "brewery.sqlite")
        await storage.async_initialize()
        flow = AsyncMock(
            return_value={"type": FlowResultType.FORM, "flow_id": "transfer"}
        )
        hass.config_entries = SimpleNamespace(
            flow=SimpleNamespace(
                async_init=flow, async_progress_by_handler=Mock(return_value=[])
            ),
            async_entry_for_domain_unique_id=Mock(return_value=None),
        )
        loader = DocumentLoader()
        archive = Path(__file__).parent / "fixtures/factual-ibu-smph-1-archive.json"
        read_text = Path.read_text
        for completed in (True, False):
            raw = completed_brew_batch()
            raw["id"] = "carmelita_complete" if completed else "carmelita_active"
            brew = raw["brew"]
            recipe = brew["recipe"]
            recipe["beerjson"].update(
                name="Кармелита",
                ibu_estimate={
                    "method": "Tinseth",
                    "value": {"value": 25, "unit": "IBUs"},
                },
                style={
                    "name": "Sweet Stout",
                    "category": "Dark British Beer",
                    "category_number": 16,
                    "style_letter": "A",
                    "style_guide": "BJCP 2021",
                    "type": "beer",
                },
            )
            ingredients = recipe["beerjson"]["ingredients"]
            ingredients["hop_additions"] = []
            ingredients["culture_additions"][0]["name"] = "SafAle S-04"
            transfer_stage = next(
                stage
                for stage in brew["process"]["stages"]
                if stage["name"] == "transfer"
            )
            transfer_stage["commands"] = [
                command
                for command in transfer_stage["commands"]
                if command["name"] != "record_transfer"
            ] + [
                {
                    "name": "record_transfer",
                    "type": "wort_transfer",
                    "on_stage_exit": "block",
                }
            ]
            raw.update(
                hop_plan_at_start="plan",
                hop_plan={
                    "basis": hop_plan_basis(raw, recipe),
                    "packages": {},
                    "additions": [],
                    "forecast": {
                        "baseline_ibu": 18,
                        "model_version": "smph-1",
                        "input_basis": "0" * 64,
                    },
                },
            )
            first = next(row for row in brew["journal"] if row["type"] == "transfer")
            first.pop("volume")
            first.update(
                name="Корнелиус №1",
                measured_volume={"value": 14, "unit": "l"},
                temperature={"value": 20, "unit": "C"},
                yeast_index=0,
                yeast_occurred_at=first["occurred_at"],
                yeast_at_recording=True,
            )
            second = journal_entry(
                159,
                "transfer",
                "transfer",
                id="transfer_b",
                name="Корнелиус №2",
                measured_volume={"value": 13, "unit": "l"},
                temperature={"value": 20, "unit": "C"},
                yeast_index=0,
                yeast_occurred_at=(BREW_START + timedelta(minutes=159)).isoformat(),
                yeast_at_recording=True,
            )
            brew["journal"].insert(-1, second)
            if completed:
                raw["factual_ibu"] = {**json.loads(archive.read_text()), "ibu_42": 11.9}
            else:
                brew["journal"].pop()
            batch = loader.batch_payload(raw)
            await storage.async_run(
                lambda store, batch=batch: store.insert(
                    "batch", batch["id"], batch, summary=batch_summary(batch)
                )
            )
            with (
                patch(
                    "custom_components.brewery.documents.factual_ibu.calculate_factual_ibu"
                ) as calculate,
                patch(
                    "custom_components.brewery.documents.brew_journal.calculate_factual_ibu"
                ) as archive_calculate,
            ):
                for entry, language, expected in (
                    (
                        first,
                        "ru",
                        "Сладкий стаут · BJCP 16A\nОбъём 14 л · Дрожжи SafAle S-04",
                    ),
                    (
                        second,
                        "en",
                        "Sweet Stout · BJCP 16A\nVolume 13 L · Yeast SafAle S-04",
                    ),
                ):
                    result = await async_transfer_flow(
                        hass,
                        storage,
                        loader,
                        "admin",
                        batch["id"],
                        entry["id"],
                        action="open",
                        language=language,
                        catalog_for=_bjcp_catalog,
                    )
                    self.assertEqual(result["status"], "form")
                    description = flow.call_args.kwargs["data"]["description"]
                    if completed:
                        expected += (
                            "\nРасчётная горечь на 42-е сутки 11,9 IBU"
                            if language == "ru"
                            else "\nEstimated bitterness at day 42: 11.9 IBU"
                        )
                    self.assertEqual(description, expected)
                if not completed:

                    def unreadable_locale(path, *args, **kwargs):
                        if path.name == "ru.json" and path.parent.name == "locales":
                            raise UnicodeDecodeError(
                                "utf-8", b"\xff", 0, 1, "invalid locale"
                            )
                        return read_text(path, *args, **kwargs)

                    known = await async_transfer_flow(
                        hass,
                        storage,
                        loader,
                        "admin",
                        batch["id"],
                        first["id"],
                        action="open",
                    )
                    with (
                        patch.object(Path, "read_text", unreadable_locale),
                        self.assertLogs(
                            "custom_components.brewery.adapters.fermentation",
                            level="WARNING",
                        ),
                    ):
                        fallback = await async_transfer_flow(
                            hass,
                            storage,
                            loader,
                            "admin",
                            batch["id"],
                            first["id"],
                            action="open",
                            language="ru",
                            catalog_for=_bjcp_catalog,
                        )
                    self.assertEqual(fallback, known)
                    self.assertEqual(
                        flow.call_args.kwargs["data"],
                        {
                            "batch_id": known["fermentation_batch_id"],
                            **_proposals(brew, first),
                            "description": "Sweet Stout\nОбъём 14 л · Дрожжи SafAle S-04",
                        },
                    )
                calculate.assert_not_called()
                archive_calculate.assert_not_called()

    async def test_pinned_transfer_forms_offer_only_a_representative_shared_sample(
        self,
    ) -> None:
        directory = Path(self.enterContext(TemporaryDirectory()))
        hass = HomeAssistant(str(directory))
        self.addAsyncCleanup(hass.async_stop, force=True)
        storage = BreweryStorage(hass, directory / "brewery.sqlite")
        await storage.async_initialize()
        flow = AsyncMock(
            return_value={"type": FlowResultType.FORM, "flow_id": "transfer"}
        )
        hass.config_entries = SimpleNamespace(
            flow=SimpleNamespace(
                async_init=flow, async_progress_by_handler=Mock(return_value=[])
            ),
            async_entry_for_domain_unique_id=Mock(return_value=None),
        )
        loader = DocumentLoader()
        for conflict in (False, True):
            with self.subTest(conflict=conflict):
                raw = completed_brew_batch()
                raw["id"] = "conflicting_og" if conflict else "shared_og"
                journal = raw["brew"]["journal"]
                first = next(row for row in journal if row["type"] == "transfer")
                first["name"] = "A"
                second = journal_entry(
                    159,
                    "transfer",
                    "transfer",
                    id="transfer_b",
                    name="B",
                    volume=first["volume"],
                )
                journal.append(second)
                sample = next(row for row in journal if row["type"] == "sample")
                optics = {
                    "instrument": "refractometer_brix_atc_32",
                    "value": {"value": 21.6 if conflict else 13.0, "unit": "brix"},
                }
                sample["refractometer"] = optics
                if conflict:
                    reading = sample["hydrometer"]
                    reading["value"]["value"] = 1.090
                    journal.append(
                        journal_entry(
                            160,
                            "transfer",
                            "sample",
                            id="sample_b",
                            checkpoint="end",
                            hydrometer={
                                **reading,
                                "value": {"value": 1.070, "unit": "sg"},
                            },
                            refractometer={
                                **optics,
                                "value": {"value": 17, "unit": "brix"},
                            },
                        )
                    )
                batch = loader.batch_payload(raw)
                await storage.async_run(
                    lambda store, batch=batch: store.insert(
                        "batch", batch["id"], batch, summary=batch_summary(batch)
                    )
                )
                for entry in (first, second):
                    await async_transfer_flow(
                        hass,
                        storage,
                        loader,
                        "admin",
                        batch["id"],
                        entry["id"],
                        action="open",
                    )
                    proposal = flow.call_args.kwargs["data"]
                    self.assertTrue(proposal["name"].endswith(f" — {entry['name']}"))
                    if conflict:
                        self.assertTrue(
                            {"initial_sg", "initial_refractometer", "wcf"}.isdisjoint(
                                proposal
                            )
                        )
                    else:
                        self.assertEqual(proposal["initial_sg"], 1.050)
                        self.assertEqual(proposal["initial_refractometer"], 13.0)
                        self.assertEqual(proposal["wcf"], 1.04)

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
        for anchor in fermentation_anchors(brew):
            self.assertTrue(
                {"initial_sg", "initial_refractometer", "wcf"}.isdisjoint(
                    _proposals(brew, anchor)
                )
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
        self.assertNotIn("initial_sg", request)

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
                        {
                            "name": "measure_og_sample",
                            "type": "measurement",
                            "parameters": {"metric": "sample", "checkpoint": "end"},
                            "on_stage_exit": "allow",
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

        async def read():
            return await storage.async_run(lambda store: store.read("batch", batch_id))

        async def correct(entry_id, changes, revision, minute):
            return await storage.async_run(
                lambda store: BrewJournal(store, loader, {}).correct_entry(
                    batch_id,
                    entry_id,
                    changes,
                    expected_revision=revision,
                    observed_at=BREW_START + timedelta(minutes=minute),
                )
            )

        def hydrometer(sg):
            return {
                "instrument": "hydrometer_sg_20c",
                "value": {"value": sg, "unit": "sg"},
                "temperature": {"value": 20, "unit": "C"},
            }

        a = await execute("record_fermenter_preparation", {"name": "A"}, 1, 2)
        [anchor_a] = fermentation_anchors(a.payload["brew"])
        first = await execute(
            "measure_og_sample", {"hydrometer": hydrometer(1.088)}, a.revision, 3
        )
        sample_a = next(
            row for row in first.payload["brew"]["journal"] if row["type"] == "sample"
        )

        flow = AsyncMock(
            return_value={"type": FlowResultType.FORM, "flow_id": "direct-a"}
        )
        hass.config_entries = SimpleNamespace(
            flow=SimpleNamespace(
                async_init=flow, async_progress_by_handler=Mock(return_value=[])
            ),
            async_entry_for_domain_unique_id=Mock(return_value=None),
        )

        async def send(action, anchor=anchor_a):
            return await async_transfer_flow(
                hass, storage, loader, "admin", batch_id, anchor["id"], action=action
            )

        opened = await send("open")
        request = flow.call_args.kwargs["data"]
        identity = request["batch_id"]
        self.assertEqual(request["initial_sg"], 1.088)
        with self.assertRaises(RevisionConflictError):
            await correct(
                sample_a["id"], {"hydrometer": hydrometer(1.090)}, first.revision, 4
            )
        edited = await correct(
            sample_a["id"], {"hydrometer": hydrometer(1.090)}, first.revision + 1, 4
        )
        progress = hass.config_entries.flow.async_progress_by_handler
        progress.return_value = [opened]
        flow.return_value = {
            "type": FlowResultType.ABORT,
            "reason": "already_in_progress",
            "description_placeholders": {"active_flow_id": opened["flow_id"]},
        }
        with patch(
            "custom_components.brewery.adapters.fermentation._proposals",
            side_effect=AssertionError("Reselection"),
        ):
            self.assertEqual(await send("open"), opened)
            self.assertEqual(await send("cancel"), opened)
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})
        # The frontend deletes the native HA form after the cancel response.
        progress.return_value = []
        flow.return_value = {"type": FlowResultType.FORM, "flow_id": "direct-a-fresh"}
        fresh = await send("open")
        self.assertEqual(fresh["flow_id"], "direct-a-fresh")
        self.assertEqual(flow.call_args.kwargs["data"]["initial_sg"], 1.090)
        self.assertEqual(flow.call_args.kwargs["data"]["batch_id"], identity)
        self.assertEqual((await read()).revision, edited.revision)

        b = await execute(
            "record_fermenter_preparation",
            {
                "name": "B",
                "yeast_index": 0,
                "measured_volume": {"value": 8, "unit": "l"},
                "temperature": {"value": 20, "unit": "C"},
            },
            edited.revision,
            5,
        )
        second = await execute(
            "measure_og_sample", {"hydrometer": hydrometer(1.070)}, b.revision, 6
        )
        brew = second.payload["brew"]
        assert "journal" in brew
        _, anchor_b = fermentation_anchors(brew)
        self.assertIsNone(transferred_volume_l(brew))
        self.assertNotIn("factual_ibu", second.payload)

        progress.return_value = [fresh]
        flow.return_value = {
            "type": FlowResultType.ABORT,
            "reason": "already_in_progress",
            "description_placeholders": {"active_flow_id": fresh["flow_id"]},
        }
        self.assertEqual(await send("cancel"), fresh)
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})
        # The frontend deletes the fresh native form after this cancel response.
        progress.return_value = []
        for anchor in (anchor_a, anchor_b):
            flow_id = f"split-{anchor['name']}"
            flow.return_value = {"type": FlowResultType.FORM, "flow_id": flow_id}
            self.assertEqual((await send("open", anchor))["flow_id"], flow_id)
            self.assertTrue(
                {"initial_sg", "initial_refractometer", "wcf"}.isdisjoint(
                    flow.call_args.kwargs["data"]
                )
            )
        current = await read()
        _, reserved_b = fermentation_anchors(current.payload["brew"])
        self.assertNotEqual(reserved_b["fermentation_batch_id"], identity)
        with self.assertRaises(CommandUnavailable):
            await execute("finish_brew", {}, current.revision, 7)

        pitched_at = BREW_START + timedelta(minutes=7)
        offers = await storage.async_run(
            lambda store: BrewJournal(store, loader, {}).commands(
                current.payload, observed_at=pitched_at
            )
        )
        yeast_offer = next(
            offer for offer in offers if offer.name == "record_transfer_yeast"
        )
        assert isinstance(yeast_offer, ActionAvailability)
        self.assertEqual(yeast_offer.status, "available")
        assert yeast_offer.command is not None
        self.assertEqual(yeast_offer.command.action_type, "transfer_yeast")
        self.assertEqual(
            yeast_offer.command.parameters["transfer_ids"],
            [anchor_a["id"], anchor_b["id"]],
        )
        yeast = {"entry_id": anchor_a["id"], "yeast_index": 0}
        with self.assertRaises(RevisionConflictError):
            await execute(yeast_offer.name, yeast, current.revision - 1, 7)
        entered = await execute(yeast_offer.name, yeast, current.revision, 7)
        entered_a, entered_b = fermentation_anchors(entered.payload["brew"])
        self.assertEqual(entered_a["yeast_index"], 0)
        self.assertEqual(entered_a["yeast_occurred_at"], pitched_at.isoformat())
        self.assertEqual(entered_a["fermentation_batch_id"], identity)
        self.assertEqual(entered_b, reserved_b)

        corrected = await correct(
            anchor_a["id"],
            {
                "name": "A corrected",
                "measured_volume": {"value": 12, "unit": "l"},
                "temperature": {"value": 21, "unit": "C"},
            },
            entered.revision,
            8,
        )
        pending = await execute("finish_brew", {}, corrected.revision, 9)
        with self.assertRaises(CommandUnavailable):
            await correct(
                anchor_a["id"],
                {"yeast_index": None, "yeast_occurred_at": None},
                pending.revision,
                10,
            )
        self.assertEqual(batch_summary(pending.payload)["status"], "completed")
        pending_brew = pending.payload["brew"]
        assert "journal" in pending_brew
        pending_a, pending_b = fermentation_anchors(pending_brew)
        self.assertEqual(
            pending_a["yeast_occurred_at"],
            pitched_at.isoformat(),
        )
        self.assertEqual(pending_a["name"], "A corrected")
        self.assertEqual(pending_a["measured_volume"]["value"], 12)
        self.assertEqual(pending_a["temperature"]["value"], 21)
        self.assertEqual(pending_a["fermentation_batch_id"], identity)
        self.assertEqual(pending_b, reserved_b)
        report = calculate_brew_report(
            pending.payload, pending_brew, BREW_START + timedelta(minutes=10)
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
        with patch(
            "custom_components.brewery.adapters.fermentation._proposals",
            side_effect=AssertionError("Recovery must not select measurements"),
        ):
            linked = await send("recover")
        self.assertEqual(linked["entry_id"], "direct-device-a")
        self.assertEqual(flow.call_args.kwargs["data"], {"batch_id": identity})
        self.assertEqual(await send("recover"), linked)
        with patch.object(
            DocumentStore, "read", side_effect=AssertionError("Full payload read")
        ):
            [catalog_row] = await storage.async_run(batch_summaries)
            [public_row] = await storage.async_run(
                lambda store: run_planning_command(
                    store,
                    loader,
                    {"type": "brewery/batches/list"},
                    "UTC",
                    Mock(side_effect=AssertionError),
                    Mock(side_effect=AssertionError),
                    Mock(side_effect=AssertionError),
                )
            )
        summary = catalog_row[2]
        self.assertNotIn("transfers", summary)
        self.assertNotIn("transfers", public_row)
        self.assertEqual(
            public_row["fermenter_preparations"], summary["fermenter_preparations"]
        )
        self.assertEqual(
            summary["fermenter_preparations"],
            [
                {
                    "id": anchor_a["id"],
                    "name": "A corrected",
                    "fermentation_batch_id": identity,
                    "fermentation_entry_id": "direct-device-a",
                },
                {
                    "id": anchor_b["id"],
                    "name": "B",
                    "fermentation_batch_id": reserved_b["fermentation_batch_id"],
                },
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
        with (
            patch(
                "custom_components.brewery.adapters.fermentation._description",
                side_effect=OSError("locale file unavailable"),
            ),
            self.assertLogs(
                "custom_components.brewery.adapters.fermentation", level="WARNING"
            ),
        ):
            opened = await send("open")
        request = flow.call_args.kwargs
        self.assertEqual(request["context"]["user_id"], "admin")
        self.assertEqual(request["data"]["initial_sg"], 1.05)
        self.assertNotIn("description", request["data"])
        self.assertEqual(request["data"]["start_delay_minutes"], 10)
        identity = request["data"]["batch_id"]
        code = identity.replace("-", "")[:12]
        self.assertEqual(
            opened,
            {
                "status": "form",
                "flow_id": "original",
                "request_code": code,
                "fermentation_batch_id": identity,
            },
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
        with patch(
            "custom_components.brewery.adapters.fermentation._description"
        ) as describe:
            self.assertEqual(await send("open"), opened)
            describe.assert_not_called()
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
        self.assertEqual(
            await send("status"),
            {"status": "unconfirmed", "fermentation_batch_id": identity},
        )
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
        self.assertEqual(
            await send("status"),
            {"status": "unconfirmed", "fermentation_batch_id": identity},
        )
        entries.async_entry_for_domain_unique_id.return_value = SimpleNamespace(
            source="prefill"
        )
        flow.reset_mock()
        self.assertEqual(
            await send("status"),
            {"status": "entry_exists", "fermentation_batch_id": identity},
        )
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
            patch(
                "custom_components.brewery.adapters.fermentation._description",
                side_effect=AssertionError("Recovery must not build a description"),
            ),
        ):
            await send("recover")
        stored = await storage.async_run(lambda store: store.read("batch", batch["id"]))
        self.assertEqual(stored.revision, 3)
        self.assertEqual(
            await send("status"),
            {"status": "entry_exists", "fermentation_batch_id": identity},
        )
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


class FermentationColdWebSocketTest(WebSocketTestCase):
    async def test_first_fermentation_status_loads_packaged_schemas_off_loop(self):
        batch = DocumentLoader().batch_payload(completed_brew_batch())
        brew = batch["brew"]
        assert "journal" in brew
        [anchor] = fermentation_anchors(brew)
        anchor["name"] = "Tank A"
        anchor["fermentation_entry_id"] = "linked"
        await self.hass.data[STORAGE].async_run(
            lambda store: store.insert(
                "batch", batch["id"], batch, summary=batch_summary(batch)
            )
        )
        loop_thread = get_ident()
        reads = []
        read_text = Path.read_text

        def observe_read(path, *args, **kwargs):
            if path.is_relative_to(schema_loader._SCHEMAS):
                reads.append((path.name, get_ident()))
            return read_text(path, *args, **kwargs)

        with (
            patch.object(schema_loader, "_packaged_loader", None),
            patch.object(Path, "read_text", observe_read),
        ):
            status = await self._command(
                "fermentation",
                namespace="brews",
                action="status",
                batch_id=batch["id"],
                entry_id=anchor["id"],
            )
            self.assertTrue(status["success"], status)
            self.assertEqual(status["result"]["status"], "linked")
            self.assertTrue(reads)
            self.assertNotIn(loop_thread, {thread for _, thread in reads}, reads)
            reads.clear()

            # An active/finished batch exercises the stage name schema.
            catalog = await self._batch_command("list")
            self.assertTrue(catalog["success"], catalog)
            self.assertEqual(
                [row["batch_id"] for row in catalog["result"]], [batch["id"]]
            )
            self.assertEqual(reads, [])
