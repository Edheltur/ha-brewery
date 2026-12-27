"""Exercise brew journal measurements against SQLite."""

import json
from collections.abc import Mapping
from datetime import datetime, timedelta

from journal_support import (
    _FIRST,
    _SECOND,
    JournalTestCase,
    NoteHandler,
    _tempered,
)

from custom_components.brewery.adapters.mash_water import (
    mash_water_form,
    mash_water_from_form,
)
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.schema_loader import (
    DocumentValidationError,
)
from custom_components.brewery.domain.efsm import (
    ActionAvailability,
    AvailableTransition,
    CommandUnavailable,
    StageExitConfirmationRequired,
    StageState,
)
from custom_components.brewery.domain.efsm.brew_report import cooling_history
from custom_components.brewery.domain.efsm.journal import restore_stage
from custom_components.brewery.domain.efsm.report_measurements import (
    actual_mash_water,
)
from custom_components.brewery.domain.efsm.transfer import (
    current_residual_l,
    transferred_volume_l,
    wort_temperature_default,
)
from custom_components.brewery.domain.storage.sqlite import (
    RevisionConflictError,
    open_document_store,
)
from custom_components.brewery.models.generated.brew import StartedBrew


class JournalMeasurementsTest(JournalTestCase):
    def test_measurements_keep_readings_and_process_context(self) -> None:
        density = {
            "value": {"value": 13.2, "unit": "brix"},
            "instrument": "refractometer_brix_atc_32",
            "temperature": {"value": 21.3, "unit": "C"},
        }
        ph = {"value": {"value": 5.32, "unit": "pH"}}
        volume = {"value": {"value": 25, "unit": "l"}}
        temperature = {"value": {"value": 18.5, "unit": "C"}}
        commands = (
            ("start_mash", {}),
            ("measure_ph", ph),
            ("start_boil", {}),
            ("measure_start_volume", volume),
            ("measure_volume", volume),
            ("measure_density", density),
            ("measure_end_volume", volume),
        )
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            for revision, (name, payload) in enumerate(commands, start=1):
                if name == "measure_density":
                    before = store.read("batch", self.batch_id)
                    with self.assertRaisesRegex(
                        ValueError, "Missing instrument snapshot"
                    ):
                        journal.execute(
                            self.batch_id,
                            name,
                            {**payload, "instrument": "missing"},
                            expected_revision=revision,
                            occurred_at=_FIRST,
                        )
                    self.assertEqual(store.read("batch", self.batch_id), before)
                journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=_FIRST,
                )

            last_volume = self._read_brew()["journal"][-1]
            assert last_volume["type"] == "measurement"
            assert last_volume["metric"] == "volume"
            self.assertEqual(last_volume["value"], _tempered(25, 100))

            view = journal.inspect_commands(self.batch_id)
            self.assertIn(AvailableTransition("finish_boil", "cooling"), view.payload)
            cooling = journal.execute(
                self.batch_id,
                "finish_boil",
                {},
                expected_revision=view.revision,
                occurred_at=_FIRST,
            )

            def cooling_volume_offer(
                observed_at: datetime = _FIRST,
            ) -> Mapping[str, object]:
                offered = next(
                    item.command
                    for item in journal.inspect_commands(
                        self.batch_id, observed_at=observed_at
                    ).payload
                    if isinstance(item, ActionAvailability)
                    and item.name == "measure_volume"
                )
                assert offered is not None
                return offered.parameters

            self.assertEqual(
                cooling_volume_offer()["default_temperature"],
                {"value": 20, "unit": "C"},
            )
            after_temperature = journal.execute(
                self.batch_id,
                "measure_temperature",
                temperature,
                expected_revision=cooling.revision,
                occurred_at=_FIRST,
            )
            self.assertEqual(
                cooling_volume_offer()["default_temperature"], temperature["value"]
            )
            cooling_volume = {
                "value": {
                    "volume": {"value": 25000.125, "unit": "ml"},
                    "temperature": {"value": 64.4, "unit": "F"},
                }
            }
            after_volume = journal.execute(
                self.batch_id,
                "measure_volume",
                cooling_volume,
                expected_revision=after_temperature.revision,
                occurred_at=_FIRST,
            )
            self.assertEqual(
                cooling_volume_offer()["default_temperature"],
                cooling_volume["value"]["temperature"],
            )

            future = _FIRST + timedelta(minutes=10)
            future_temperature = {"value": {"value": 18, "unit": "C"}}
            after_future = journal.execute(
                self.batch_id,
                "measure_temperature",
                future_temperature,
                expected_revision=after_volume.revision,
                occurred_at=future,
            )
            observed_at = _FIRST + timedelta(minutes=5)
            self.assertEqual(
                cooling_volume_offer(observed_at)["default_temperature"],
                cooling_volume["value"]["temperature"],
            )
            self.assertEqual(
                cooling_volume_offer(future)["default_temperature"],
                future_temperature["value"],
            )
            self.assertEqual(
                cooling_volume_offer(_SECOND)["default_temperature"],
                {"value": 20, "unit": "C"},
            )
            journal.execute(
                self.batch_id,
                "finish_cooling",
                {},
                expected_revision=after_future.revision,
                occurred_at=observed_at,
            )
            transfer_offers = {
                item.name: item.command.parameters["default_temperature"]
                for item in journal.inspect_commands(
                    self.batch_id, observed_at=observed_at
                ).payload
                if isinstance(item, ActionAvailability)
                and item.command is not None
                and item.name in {"record_transfer", "measure_residual"}
            }
            self.assertEqual(
                transfer_offers,
                dict.fromkeys(
                    ("record_transfer", "measure_residual"),
                    cooling_volume["value"]["temperature"],
                ),
            )

        entries = [
            {key: value for key, value in entry.items() if key != "id"}
            for entry in self._read_brew()["journal"]
            if entry["type"] == "measurement"
        ]
        volume = {"value": _tempered(volume["value"]["value"], 100)}
        recorded = {"type": "measurement", "occurred_at": _FIRST.isoformat()}
        self.assertEqual(
            entries,
            [
                {**recorded, "stage": "mashing", "metric": "ph", **ph},
                {
                    **recorded,
                    "stage": "boil",
                    "metric": "volume",
                    "checkpoint": "start",
                    **volume,
                },
                {**recorded, "stage": "boil", "metric": "volume", **volume},
                {**recorded, "stage": "boil", "metric": "density", **density},
                {
                    **recorded,
                    "stage": "boil",
                    "metric": "volume",
                    "checkpoint": "end",
                    **volume,
                },
                {
                    **recorded,
                    "stage": "cooling",
                    "metric": "temperature",
                    "automatic": True,
                    "value": {"value": 100, "unit": "C"},
                },
                {
                    **recorded,
                    "stage": "cooling",
                    "metric": "temperature",
                    **temperature,
                },
                {
                    **recorded,
                    "stage": "cooling",
                    "metric": "volume",
                    **cooling_volume,
                },
                {
                    **recorded,
                    "occurred_at": future.isoformat(),
                    "stage": "cooling",
                    "metric": "temperature",
                    **future_temperature,
                },
            ],
        )
        brew = self._read_brew()
        snapshots = {profile["name"]: profile for profile in brew["instruments"]}
        self.assertIn("refractometer_brix_atc_32", snapshots)
        self.assertNotIn("accuracy_class", snapshots["refractometer_brix_atc_32"])
        self.assertNotIn("default_density_instrument", brew)

    def test_mash_water_suggestion_requires_explicit_confirmation(self) -> None:
        with open_document_store(self.path) as store:
            name = "confirm_mash_water"
            self._submit_boil_command(store, "start_mash", {})
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            [offer] = [
                item.command
                for item in journal.inspect_commands(self.batch_id).payload
                if isinstance(item, ActionAvailability) and item.name == name
            ]
            assert offer is not None
            self.assertEqual(offer.parameters["suggested_volume"], _tempered(20, 20))
            self.assertIsNone(actual_mash_water(self._read_brew()))
            with self.assertRaises(ValueError):
                self._submit_boil_command(store, name, {})
            with self.assertRaises(ValueError):
                self._submit_boil_command(store, name, {"value": _tempered(-1, 20)})
            self.assertIsNone(actual_mash_water(self._read_brew()))

            form = mash_water_form(suggested_volume=_tempered(20, 20))
            self.assertEqual(form["data"], {"volume": 20, "temperature": 20})
            payload = mash_water_from_form({"volume": 0, "temperature": 68})
            self._submit_boil_command(store, name, payload)
            reading = actual_mash_water(self._read_brew())
            assert reading is not None
            self.assertEqual(reading.to_dict(), _tempered(0, 68))
            self.assertEqual(
                mash_water_form(suggested_volume=reading.to_dict())["data"],
                {"volume": 0, "temperature": 68},
            )

    def test_cooling_start_uses_pinned_temperature_after_restart(self) -> None:
        for mode in ("boil", "legacy", "heat", "mix"):
            with self.subTest(mode=mode):
                with open_document_store(self.path) as store:
                    batch = (
                        BrewJournal(store, self.loader, {}).read(self.batch_id).payload
                    )
                brew = batch["brew"]
                assert "started_at" in brew
                stage = next(
                    stage
                    for stage in brew["process"]["stages"]
                    if stage["name"] == "cooling"
                )
                source = "boil" if mode == "legacy" else mode
                target = "completed" if mode == "mix" else "cooling"
                stages = [
                    {"name": source, "commands": [{"name": "finish", "to": target}]},
                    {"name": "completed"},
                ]
                if mode != "mix":
                    if mode in {"legacy", "heat"}:
                        del stage["default_start_temperature"]
                    else:
                        stage["default_start_temperature"] = {"value": 176, "unit": "F"}
                    stages.extend([stage, {"name": "transfer"}])
                brew["process"] = self.loader.process(
                    json.dumps({"initial_stage": source, "stages": stages})
                )
                path = self.path.with_name(f"{mode}.db")
                with open_document_store(path) as store:
                    store.insert("batch", self.batch_id, batch, summary={})
                    finished = BrewJournal(store, self.loader, {}).execute(
                        self.batch_id,
                        "finish",
                        {},
                        expected_revision=1,
                        occurred_at=_FIRST,
                    )

                with open_document_store(path) as store:
                    journal = BrewJournal(store, self.loader, {})
                    for revision, error in (
                        (1, RevisionConflictError),
                        (finished.revision, CommandUnavailable),
                    ):
                        with self.assertRaises(error):
                            journal.execute(
                                self.batch_id,
                                "finish",
                                {},
                                expected_revision=revision,
                                occurred_at=_FIRST,
                            )
                    restored = journal.read(self.batch_id)
                    self.assertEqual(restored, finished)
                    brew = restored.payload["brew"]
                    assert "started_at" in brew
                    self.assertEqual(restore_stage(brew).stage, target)
                    points = cooling_history(brew, observed_at=_FIRST)
                    if mode == "boil":
                        self.assertEqual(len(brew["journal"]), 2)
                        entry = brew["journal"][-1]
                        self.assertTrue(entry["automatic"])
                        self.assertEqual(entry["value"], {"value": 176, "unit": "F"})
                        self.assertEqual(entry["occurred_at"], _FIRST.isoformat())
                        self.assertEqual(
                            [point.temperature_c for point in points], [80]
                        )
                    else:
                        self.assertEqual(len(brew["journal"]), 1)
                        self.assertEqual(points, [])
                        if mode == "legacy":
                            measured = journal.execute(
                                self.batch_id,
                                "measure_temperature",
                                {"value": {"value": 79, "unit": "C"}},
                                expected_revision=restored.revision,
                                occurred_at=_FIRST,
                            )
                            self.assertNotIn(
                                "automatic", measured.payload["brew"]["journal"][-1]
                            )

    def test_cooling_origin_survives_comment_until_temperature_changes(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            for revision, name in enumerate(
                ("start_mash", "start_boil", "finish_boil"), 1
            ):
                cooling = journal.execute(
                    self.batch_id,
                    name,
                    {},
                    expected_revision=revision,
                    occurred_at=_SECOND,
                    confirm_skips=True,
                )
            point = cooling.payload["brew"]["journal"][-1]
            self.assertTrue(point["automatic"])
            legacy = cooling.payload
            brew = legacy["brew"]
            assert "started_at" in brew
            stage = next(
                stage
                for stage in brew["process"]["stages"]
                if stage["name"] == "cooling"
            )
            del stage["default_start_temperature"]
            with store.transaction():
                store.update(
                    "batch",
                    self.batch_id,
                    legacy,
                    summary={},
                    expected_revision=cooling.revision,
                )

        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            restored = journal.read(self.batch_id)
            self.assertEqual(restored.payload["brew"]["journal"][-1], point)
            commented = journal.correct_entry(
                self.batch_id,
                point["id"],
                {"text": "start", "value": point["value"]},
                expected_revision=restored.revision,
                observed_at=_SECOND,
            )
            self.assertTrue(commented.payload["brew"]["journal"][-1]["automatic"])
            converted = journal.correct_entry(
                self.batch_id,
                point["id"],
                {"value": {"value": 212, "unit": "F"}},
                expected_revision=commented.revision,
                observed_at=_SECOND,
            )
            self.assertTrue(converted.payload["brew"]["journal"][-1]["automatic"])
            transfer = journal.execute(
                self.batch_id,
                "finish_cooling",
                {},
                expected_revision=converted.revision,
                occurred_at=_FIRST,
            )
            self.assertEqual(
                wort_temperature_default(transfer.payload, observed_at=_FIRST),
                {"value": 20, "unit": "C"},
            )
            actual = {"value": 94, "unit": "C"}
            corrected = journal.correct_entry(
                self.batch_id,
                point["id"],
                {"value": actual},
                expected_revision=transfer.revision,
                observed_at=_FIRST,
            )
            self.assertNotIn("automatic", corrected.payload["brew"]["journal"][-2])
            self.assertEqual(
                wort_temperature_default(corrected.payload, observed_at=_FIRST), actual
            )

    def test_rejected_measurements_do_not_prevent_finishing_cooling(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            volume = {"value": {"value": 25, "unit": "l"}}
            for revision, (name, payload) in enumerate(
                (
                    ("start_mash", {}),
                    ("start_boil", {}),
                    ("measure_start_volume", volume),
                    ("measure_volume", volume),
                ),
                start=1,
            ):
                journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=_FIRST,
                )

            self.assertIn(
                AvailableTransition("finish_boil", "cooling", ("measure_end_volume",)),
                journal.inspect_commands(self.batch_id).payload,
            )
            before = store.read("batch", self.batch_id)
            with self.assertRaises(StageExitConfirmationRequired) as raised:
                journal.execute(
                    self.batch_id,
                    "finish_boil",
                    {},
                    expected_revision=5,
                    occurred_at=_FIRST,
                )
            self.assertEqual(raised.exception.actions, ("measure_end_volume",))
            self.assertEqual(store.read("batch", self.batch_id), before)
            cooling = journal.execute(
                self.batch_id,
                "finish_boil",
                {},
                expected_revision=5,
                occurred_at=_FIRST,
                confirm_skips=True,
            )
            self.assertIn(
                AvailableTransition("finish_cooling", "transfer"),
                journal.inspect_commands(self.batch_id).payload,
            )
            before = store.read("batch", self.batch_id)
            with self.assertRaises(DocumentValidationError):
                journal.execute(
                    self.batch_id,
                    "measure_temperature",
                    {"value": {"value": 18, "unit": "l"}},
                    expected_revision=cooling.revision,
                    occurred_at=_SECOND,
                )
            with self.assertRaisesRegex(ValueError, "Unexpected measurement payload"):
                journal.execute(
                    self.batch_id,
                    "measure_temperature",
                    {"value": {"value": 18, "unit": "C"}, "metric": "volume"},
                    expected_revision=cooling.revision,
                    occurred_at=_SECOND,
                )
            self.assertEqual(store.read("batch", self.batch_id), before)
            journal.execute(
                self.batch_id,
                "finish_cooling",
                {},
                expected_revision=cooling.revision,
                occurred_at=_FIRST,
            )
        self.assertEqual(
            restore_stage(self._read_brew()), StageState("transfer", _FIRST)
        )

    def test_transfers_and_current_residual_follow_the_journal(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            revision = 1

            def execute(
                name: str,
                payload: Mapping[str, object],
                occurred_at: datetime = _FIRST,
            ) -> StartedBrew:
                nonlocal revision
                accepted = journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=occurred_at,
                    confirm_skips=name == "finish_boil",
                )
                revision = accepted.revision
                brew = accepted.payload["brew"]
                assert "started_at" in brew
                return brew

            def assert_exit_warnings(*actions: str) -> None:
                self.assertIn(
                    AvailableTransition("finish_brew", "completed", actions),
                    journal.inspect_commands(self.batch_id).payload,
                )

            for command in (
                "start_mash",
                "start_boil",
                "finish_boil",
                "finish_cooling",
            ):
                execute(command, {})
            assert_exit_warnings("record_transfer", "measure_residual")

            before = store.read("batch", self.batch_id)
            for invalid in (
                {"volume": _tempered(0, 20)},
                {"volume": _tempered(14, 20), "fermentation_device_id": ""},
            ):
                with self.assertRaises(DocumentValidationError):
                    execute("record_transfer", invalid)
                self.assertEqual(store.read("batch", self.batch_id), before)

            volume = {"volume": _tempered(14, 20)}
            execute(
                "record_transfer", {**volume, "fermentation_device_id": "fermenter"}
            )
            execute("measure_residual", {"value": _tempered(1.5, 20)})
            brew = execute("record_transfer", {"volume": _tempered(14, 40)}, _SECOND)
            self.assertAlmostEqual(transferred_volume_l(brew), 27.91599, places=5)
            self.assertEqual(current_residual_l(brew), 1.5)
            self.assertEqual(brew["journal"][-1]["occurred_at"], _SECOND.isoformat())
            self.assertEqual(
                [
                    entry.get("fermentation_device_id")
                    for entry in brew["journal"]
                    if entry["type"] == "transfer"
                ],
                ["fermenter", None],
            )
            assert_exit_warnings()

            brew = execute("record_transfer", volume)
            self.assertIsNone(current_residual_l(brew))
            assert_exit_warnings("measure_residual")

            brew = execute("measure_residual", {"value": _tempered(1, 20)}, _SECOND)
            self.assertIsNone(current_residual_l(brew))
            assert_exit_warnings("measure_residual")

            brew = execute("measure_residual", {"value": _tempered(0, 20)})
            self.assertEqual(current_residual_l(brew), 0)
            assert_exit_warnings()
            execute("finish_brew", {})
