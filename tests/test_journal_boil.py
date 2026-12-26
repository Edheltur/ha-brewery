"""Exercise brew journal boil against SQLite."""

import json
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from journal_support import (
    _FIRST,
    _SECOND,
    JournalTestCase,
    NoteHandler,
    _tempered,
)

from custom_components.brewery.adapters.boil_conditions import (
    boil_conditions_form,
    boil_conditions_from_form,
)
from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.documents.schema_loader import (
    DocumentValidationError,
)
from custom_components.brewery.domain.density import (
    DensityUnavailable,
    extract_from_sg,
    gravity_sg,
)
from custom_components.brewery.domain.efsm import (
    ActionAvailability,
    AvailableTransition,
    CommandUnavailable,
)
from custom_components.brewery.domain.efsm.report_measurements import (
    boil_checkpoint,
)
from custom_components.brewery.domain.efsm.sparge import sparge_progress
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    open_document_store,
)
from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l
from scripts.catalog_validation.schemas import SCHEMAS


class JournalBoilTest(JournalTestCase):
    def test_manual_top_up_invalidates_end_volume_in_event_order(self) -> None:
        volume = {"value": {"value": 20, "unit": "l"}}
        added = {"volume": _tempered(2, 35)}
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            for revision, (name, payload) in enumerate(
                (
                    ("start_mash", {}),
                    ("start_boil", {}),
                    ("measure_start_volume", volume),
                    ("measure_end_volume", volume),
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

            before = store.read("batch", self.batch_id)
            assert before is not None
            before_progress = sparge_progress(self.loader.batch_payload(before.payload))
            view = journal.inspect_commands(self.batch_id, observed_at=_FIRST)
            offer = next(
                item.command
                for item in view.payload
                if isinstance(item, ActionAvailability)
                and item.name == "add_top_up_water"
            )
            assert offer is not None
            self.assertEqual(
                offer.parameters["default_temperature"], {"value": 20, "unit": "C"}
            )

            with self.assertRaises(DocumentValidationError):
                journal.execute(
                    self.batch_id,
                    "add_top_up_water",
                    {"volume": _tempered(0, 35)},
                    expected_revision=view.revision,
                    occurred_at=_FIRST,
                )

            result = journal.execute(
                self.batch_id,
                "add_top_up_water",
                added,
                expected_revision=view.revision,
                occurred_at=_FIRST,
            )
            self.assertEqual(result.revision, view.revision + 1)
            self.assertEqual(sparge_progress(result.payload), before_progress)
            self.assertIn(
                AvailableTransition("finish_boil", "cooling", ("measure_end_volume",)),
                journal.inspect_commands(self.batch_id, observed_at=_FIRST).payload,
            )
            journal.execute(
                self.batch_id,
                "measure_end_volume",
                volume,
                expected_revision=result.revision,
                occurred_at=_FIRST,
            )
            self.assertIn(
                AvailableTransition("finish_boil", "cooling"),
                journal.inspect_commands(self.batch_id, observed_at=_FIRST).payload,
            )

        entry = self._read_brew()["journal"][-2]
        self.assertEqual(entry["type"], "top_up_water_added")
        assert entry["type"] == "top_up_water_added"
        self.assertEqual(entry["volume"], added["volume"])

    def test_top_up_recommends_only_from_current_comparable_readings(self) -> None:
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            brew["recipe"]["beerjson"]["original_gravity"] = {
                "value": 1.05,
                "unit": "sg",
            }
            with store.transaction():
                store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )

            def submit(
                name: str, payload: Mapping[str, object], when: datetime = _FIRST
            ) -> None:
                current = store.read("batch", self.batch_id)
                assert current is not None
                journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=current.revision,
                    occurred_at=when,
                )

            def recommendation(observed_at: datetime = _FIRST) -> float | None:
                commands = journal.inspect_commands(
                    self.batch_id, observed_at=observed_at
                ).payload
                offer = next(
                    item.command
                    for item in commands
                    if isinstance(item, ActionAvailability)
                    and item.name == "add_top_up_water"
                )
                assert offer is not None
                recommended = offer.parameters.get("recommended_top_up_volume")
                if recommended is None:
                    return None
                assert isinstance(recommended, dict)
                self.assertEqual(recommended["temperature"], {"value": 20, "unit": "C"})
                self.assertEqual(recommended["volume"]["unit"], "l")
                return recommended["volume"]["value"]

            def density(
                value: float, unit: str, temperature: float, scale: str = "C"
            ) -> None:
                submit(
                    "measure_density",
                    {
                        "value": {"value": value, "unit": unit},
                        "instrument": "test_hydrometer"
                        if unit == "sg"
                        else "refractometer_brix_atc_32",
                        "temperature": {"value": temperature, "unit": scale},
                    },
                )

            submit("start_mash", {})
            submit("start_boil", {})
            hot_l = recalculate_volume_l(20, 20, 100)
            submit("measure_volume", {"value": {"value": hot_l, "unit": "l"}})
            density(1.06, "sg", 21)
            self.assertIsNone(recommendation())
            density(13, "brix", 31)
            self.assertIsNone(recommendation())
            density(1.05, "sg", 20)
            self.assertIsNone(recommendation())
            density(1.06, "sg", 68, "F")
            self.assertAlmostEqual(recommendation(), 4)
            submit(
                "measure_start_density",
                {
                    "instrument": "test_hydrometer",
                    "value": {"unit": "sg", "value": 1.10},
                    "temperature": {"unit": "C", "value": 20},
                },
            )
            self.assertAlmostEqual(recommendation(), 4)
            submit(
                "measure_density",
                {
                    "instrument": "as2_0_10",
                    "value": {"unit": "brix", "value": 4.99},
                    "temperature": {"unit": "C", "value": 15},
                },
            )
            self.assertIsNone(recommendation())
            brew = self._read_brew()
            measurement = brew["journal"][-1]
            self.assertEqual(measurement["value"], {"unit": "brix", "value": 4.99})
            self.assertNotIn("sg", measurement)
            with patch(
                "custom_components.brewery.documents.instruments._CATALOG",
                self.path.with_name("empty_instruments.json"),
            ) as catalog_path:
                catalog_path.write_text('{"profiles":[]}', encoding="utf-8")
                density(1.06, "sg", 20)
                self.assertAlmostEqual(recommendation(), 4)
            self.assertIsNone(recommendation(_SECOND))

            # An edit of the primary reading must affect the next projection.
            current = store.read("batch", self.batch_id)
            assert current is not None
            batch = self.loader.batch_payload(current.payload)
            brew = batch["brew"]
            assert "started_at" in brew
            volume_entry = brew["journal"][2]
            assert volume_entry["type"] == "measurement"
            assert volume_entry["metric"] == "volume"
            volume_entry["value"] = _tempered(20, 20)
            with store.transaction():
                store.update(
                    "batch",
                    self.batch_id,
                    batch,
                    summary={},
                    expected_revision=current.revision,
                )
            self.assertAlmostEqual(recommendation(), 4)

            for instrument in ("hydrometer_sg_20c", "stevenson_reeves_s1500"):
                sample = {
                    "instrument": instrument,
                    "value": {"unit": "sg", "value": 1.06},
                    "temperature": {"unit": "F", "value": 68},
                }
                submit("measure_density", sample)
                self.assertAlmostEqual(recommendation(), 4)
                off_reference = {"unit": "C", "value": 21}
                submit("measure_density", {**sample, "temperature": off_reference})
                self.assertIsNone(recommendation())
                entry = self._read_brew()["journal"][-1]
                self.assertEqual(entry["temperature"], off_reference)

            saber = {
                "instrument": "kegland_kl25072",
                "value": {"unit": "brix", "value": extract_from_sg(1.06) * 1.04},
                "temperature": {"unit": "C", "value": 30},
            }
            submit("measure_density", saber)
            self.assertAlmostEqual(recommendation(), 4)
            warmer = {"unit": "C", "value": 30.0125}
            submit("measure_density", {**saber, "temperature": warmer})
            self.assertIsNone(recommendation())
            fact = self._read_brew()["journal"][-1]
            self.assertEqual(fact["value"], saber["value"])
            self.assertEqual(fact["temperature"], warmer)

            submit("add_top_up_water", {"volume": _tempered(2, 35)})
            self.assertIsNone(recommendation())
            density(1.055, "sg", 20)
            self.assertIsNone(recommendation())
            next_hot_l = recalculate_volume_l(22, 20, 100)
            later = _FIRST + timedelta(minutes=1)
            submit(
                "measure_volume", {"value": {"value": next_hot_l, "unit": "l"}}, later
            )
            self.assertIsNone(recommendation())
            self.assertAlmostEqual(recommendation(later), 2.2)
            submit("measure_volume", {"value": {"value": next_hot_l, "unit": "l"}})
            self.assertAlmostEqual(recommendation(), 2.2)

    def test_boil_checkpoint_follow_checkpoint_and_event_order(self) -> None:
        density = {
            "instrument": "test_hydrometer",
            "value": {"value": 1.061, "unit": "sg"},
            "temperature": {"value": 19, "unit": "C"},
        }
        volume = {"value": {"value": recalculate_volume_l(20, 20, 100), "unit": "l"}}
        with open_document_store(self.path) as store:
            self._submit_boil_command(store, "start_mash", {})
            self._submit_boil_command(store, "start_boil", {})
            for name, payload in (
                ("measure_start_volume", volume),
                ("measure_density", density),
                ("measure_end_volume", volume),
            ):
                self._submit_boil_command(store, name, payload)
            brew = self._read_brew()
            self.assertFalse(boil_checkpoint(brew, "start").paired)
            self.assertFalse(boil_checkpoint(brew, "end").paired)

            self._submit_boil_command(store, "measure_start_density", density)
            self._submit_boil_command(store, "measure_end_density", density)
            self._submit_boil_command(
                store, "add_top_up_water", {"volume": _tempered(2, 20)}
            )
            brew = self._read_brew()
            self.assertTrue(boil_checkpoint(brew, "start").paired)
            self.assertFalse(boil_checkpoint(brew, "end").paired)
            self._submit_boil_command(store, "measure_end_density", density)
            self.assertFalse(boil_checkpoint(self._read_brew(), "end").paired)
            self._submit_boil_command(store, "measure_end_volume", volume)
            brew = self._read_brew()
            pair = boil_checkpoint(brew, "end")
            assert pair.paired
            assert pair.volume is not None
            assert pair.density is not None
            self.assertAlmostEqual(pair.volume.liters_at(20), 20)
            self.assertAlmostEqual(pair.density.sg, 1.060)

            # A correction to the same instant, in another timezone, keeps journal order.
            addition = next(
                entry
                for entry in brew["journal"]
                if entry["type"] == "top_up_water_added"
            )
            addition["occurred_at"] = _FIRST.astimezone(
                timezone(timedelta(hours=5))
            ).isoformat()
            self.assertTrue(boil_checkpoint(brew, "end").paired)
            # Moving the addition after the readings invalidates the previously valid pair.
            addition["occurred_at"] = (_FIRST + timedelta(seconds=1)).isoformat()
            self.assertFalse(boil_checkpoint(brew, "end").paired)

            addition["occurred_at"] = _FIRST.isoformat()
            brew["journal"].insert(
                -1,
                {
                    "type": "ingredient_added",
                    "id": "boil-addition",
                    "stage": "boil",
                    "occurred_at": _FIRST.isoformat(),
                    "ingredient_kind": "miscellaneous",
                    "recipe_addition_index": 0,
                },
            )
            self.assertFalse(boil_checkpoint(brew, "end").paired)

    def test_boil_start_pair_survives_partial_repeats_after_addition(self) -> None:
        start = _FIRST.replace(hour=12, minute=0)
        after_addition = start + timedelta(minutes=31)
        initial_volume = {"value": {"value": 25, "unit": "l"}}
        repeated_volume = {"value": {"value": 27, "unit": "l"}}
        initial_density = {
            "instrument": "test_hydrometer",
            "value": {"value": 1.050, "unit": "sg"},
            "temperature": {"value": 20, "unit": "C"},
        }
        repeated_density = {
            **initial_density,
            "value": {"value": 1.046, "unit": "sg"},
        }
        with open_document_store(self.path) as store:
            self._submit_boil_command(store, "start_mash", {})
            self._submit_boil_command(store, "start_boil", {})
            for name, payload, occurred_at in (
                ("measure_start_volume", initial_volume, start),
                (
                    "measure_start_density",
                    initial_density,
                    start + timedelta(minutes=1),
                ),
                (
                    "add_top_up_water",
                    {"volume": _tempered(2, 20)},
                    start + timedelta(minutes=30),
                ),
                ("measure_start_volume", repeated_volume, after_addition),
                ("measure_start_density", repeated_density, after_addition),
            ):
                self._submit_boil_command(store, name, payload, occurred_at=occurred_at)

        brew = self._read_brew()
        journal = brew["journal"]
        addition, last_volume, last_density = journal[-3:]
        for late in (last_volume, last_density):
            with self.subTest(late=late):
                brew["journal"] = [*journal[:-2], late]
                pair = boil_checkpoint(brew, "start")
                assert pair.paired
                assert pair.volume is not None
                assert pair.density is not None
                self.assertEqual(pair.volume.to_dict(), _tempered(25, 100))
                self.assertAlmostEqual(pair.density.sg, 1.050)

        # Both repeated readings at the same instant are later in journal order.
        addition["occurred_at"] = after_addition.astimezone(
            timezone(timedelta(hours=5))
        ).isoformat()
        brew["journal"] = journal
        pair = boil_checkpoint(brew, "start")
        assert pair.paired
        assert pair.volume is not None
        assert pair.density is not None
        self.assertEqual(pair.volume.to_dict(), _tempered(27, 100))
        self.assertAlmostEqual(pair.density.sg, 1.046)

        # Moving the addition between the initial readings breaks the initial pair.
        addition["occurred_at"] = (start + timedelta(seconds=30)).isoformat()
        brew["journal"] = [*journal[:-2], last_density]
        self.assertFalse(boil_checkpoint(brew, "start").paired)

        # At equal times append order still keeps opposite sides apart.
        addition["occurred_at"] = after_addition.isoformat()
        brew["journal"] = [*journal[:-5], last_density, addition, last_volume]
        self.assertFalse(boil_checkpoint(brew, "start").paired)

    def test_boil_conditions_are_atomic_and_suggested_in_observation_order(
        self,
    ) -> None:
        name = "record_boil_conditions"
        zero = {"power_w": 0, "lid_open": False}
        later = _FIRST + timedelta(minutes=5)
        with open_document_store(self.path) as store:
            journal = BrewJournal(store, self.loader, {"note": NoteHandler()})

            def submit(payload: Mapping[str, object], when: datetime = _FIRST) -> None:
                current = store.read("batch", self.batch_id)
                assert current is not None
                journal.execute(
                    self.batch_id,
                    name,
                    payload,
                    expected_revision=current.revision,
                    occurred_at=when,
                )

            def parameters(when: datetime) -> Mapping[str, object]:
                [availability] = [
                    item
                    for item in journal.inspect_commands(
                        self.batch_id, observed_at=when
                    ).payload
                    if isinstance(item, ActionAvailability) and item.name == name
                ]
                assert availability.command is not None
                return availability.command.parameters

            with self.assertRaises(CommandUnavailable):
                submit(zero)
            self._submit_boil_command(store, "start_mash", {})
            self._submit_boil_command(store, "start_boil", {})
            self.assertEqual(parameters(_FIRST), {})
            self.assertEqual(boil_conditions_form(parameters(_FIRST))["data"], {})
            with self.assertRaises(ValueError):
                boil_conditions_from_form({"power_w": 0})

            submit({"power_w": 500.5, "lid_open": True})
            submit({"power_w": 800, "lid_open": True}, later)
            submit(zero, _FIRST.astimezone(timezone(timedelta(hours=5))))

            before = store.read("batch", self.batch_id)
            for invalid in (
                {"power_w": -1, "lid_open": False},
                {"power_w": float("inf"), "lid_open": False},
                {"power_w": float("nan"), "lid_open": True},
                {"power_w": True, "lid_open": False},
                {"power_w": 0},
                {"power_w": 0, "lid_open": "closed"},
            ):
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    submit(invalid)
                self.assertEqual(store.read("batch", self.batch_id), before)

            self.assertEqual(parameters(_FIRST - timedelta(seconds=1)), {})
            self.assertEqual(parameters(_FIRST), zero)
            self.assertEqual(parameters(later), {"power_w": 800, "lid_open": True})

            facts = [
                entry
                for entry in self._read_brew()["journal"]
                if entry["type"] == "boil_conditions"
            ]
            self.assertEqual([entry["power_w"] for entry in facts], [500.5, 800, 0])
            self.assertEqual(
                [entry["lid_open"] for entry in facts], [True, True, False]
            )
            self.assertEqual(len({entry["id"] for entry in facts}), 3)
            edit_form = boil_conditions_form(facts[-1])
            self.assertEqual(edit_form["data"], {"power_w": 0, "lid_open": "closed"})
            self.assertEqual(boil_conditions_from_form(edit_form["data"]), zero)
            self.assertEqual(
                boil_conditions_from_form({"power_w": 1250.5, "lid_open": "open"}),
                {"power_w": 1250.5, "lid_open": True},
            )

            self._submit_boil_command(
                store, "measure_start_volume", {"value": {"value": 20, "unit": "l"}}
            )
            self._submit_boil_command(
                store, "measure_end_volume", {"value": {"value": 20, "unit": "l"}}
            )
            self._submit_boil_command(store, "finish_boil", {})
            with self.assertRaises(CommandUnavailable):
                submit(zero, later)

    @staticmethod
    def _optical_profile() -> dict[str, object]:
        data = (SCHEMAS.parent / "data" / "instruments.json").read_text(
            encoding="utf-8"
        )
        return next(
            item
            for item in json.loads(data)["profiles"]
            if item["name"] == "refractometer_brix_atc_32"
        )

    def _add_snapshot_to_fixture(
        self, store: DocumentStore, profile: dict[str, object]
    ) -> None:
        snapshot = self.loader.instruments(json.dumps({"profiles": [profile]}))
        current = store.read("batch", self.batch_id)
        assert current is not None
        batch = self.loader.batch_payload(current.payload)
        brew = batch["brew"]
        assert "started_at" in brew
        brew["instruments"].extend(snapshot.values())
        with store.transaction():
            store.update(
                "batch",
                self.batch_id,
                batch,
                summary={},
                expected_revision=current.revision,
            )

    def test_optical_snapshot_survives_catalog_replacement_and_reopen(self) -> None:
        profile = self._optical_profile()
        profile = {
            **profile,
            "name": "test_optical",
            "accuracy_class": "test-class",
            "wcf": 1.04,
        }
        sample = {
            "instrument": "test_optical",
            "value": {"unit": "brix", "value": extract_from_sg(1.06) * 1.04},
            "temperature": {"unit": "C", "value": 20},
        }
        catalog = self.path.with_name("instruments.json")
        catalog.write_text(json.dumps({"profiles": [profile]}), encoding="utf-8")
        with patch("custom_components.brewery.documents.instruments._CATALOG", catalog):
            with open_document_store(self.path) as store:
                self._add_snapshot_to_fixture(store, profile)
                self._set_gravity_target(store, 1.05, "sg")
                self._start_boil_with_volume(store)
                before = store.read("batch", self.batch_id)
                with self.assertRaisesRegex(ValueError, "instrument scale"):
                    self._submit_boil_command(
                        store,
                        "measure_density",
                        {
                            **sample,
                            "value": {"unit": "sg", "value": 1.06},
                        },
                    )
                self.assertEqual(store.read("batch", self.batch_id), before)
                self._submit_boil_command(store, "measure_density", sample)
                snapshot = self._read_brew()["instruments"][-1]
                self.assertEqual(snapshot, profile)
                offer = self._top_up_parameters(store)
                self.assertIn("recommended_top_up_volume", offer)

            catalog.write_text('{"profiles": []}', encoding="utf-8")
            with open_document_store(self.path) as store:
                self._submit_boil_command(store, "measure_density", sample)
                brew = self._read_brew()
                self.assertEqual(
                    [
                        item
                        for item in brew["instruments"]
                        if item["name"] == "test_optical"
                    ],
                    [snapshot],
                )
                self.assertEqual(self._top_up_parameters(store), offer)

    def test_optical_top_up_uses_uncorrected_recipe_extract_targets(self) -> None:
        goal = gravity_sg(12, "plato")
        assert goal is not None
        expected = round(20 * (1.06 - goal) / (goal - 1), 1)
        with open_document_store(self.path) as store:
            self._start_boil_with_volume(store)
            self._submit_boil_command(
                store,
                "measure_density",
                {
                    "instrument": "kegland_kl25072",
                    "value": {"unit": "brix", "value": extract_from_sg(1.06) * 1.04},
                    "temperature": {"unit": "C", "value": 20},
                },
            )
            for unit in ("plato", "brix"):
                with self.subTest(unit=unit):
                    self._set_gravity_target(store, 12, unit)
                    offer = self._top_up_parameters(store)
                    recommendation = offer["recommended_top_up_volume"]
                    assert isinstance(recommendation, dict)
                    self.assertAlmostEqual(recommendation["volume"]["value"], expected)

    def test_invalid_corrected_density_allows_manual_top_up(self) -> None:
        profile = self._optical_profile()
        profile = {**profile, "name": "test_invalid_result", "wcf": 0.01}
        sample = {
            "instrument": "test_invalid_result",
            "value": {"unit": "brix", "value": 12.48},
            "temperature": {"unit": "C", "value": 20},
        }
        with open_document_store(self.path) as store:
            self._add_snapshot_to_fixture(store, profile)
            self._set_gravity_target(store, 1.05, "sg")
            self._start_boil_with_volume(store)
            self._submit_boil_command(store, "measure_density", sample)
            fact = self._read_brew()["journal"][-1]
            self.assertEqual({key: fact[key] for key in sample}, sample)
            self.assertNotIn("sg", fact)
            offer = self._top_up_parameters(store)
            self.assertEqual(
                offer.get("density_unavailable"), DensityUnavailable.RESULT
            )
            self.assertNotIn("recommended_top_up_volume", offer)
            volume = _tempered(2, 35)
            self._submit_boil_command(store, "add_top_up_water", {"volume": volume})
            addition = self._read_brew()["journal"][-1]
            self.assertEqual(addition["type"], "top_up_water_added")
            self.assertEqual(addition["volume"], volume)

    def test_boil_boundary_freshness_after_persisted_journal_corrections(self) -> None:
        paired_at = _FIRST + timedelta(minutes=1)
        addition_at = _FIRST + timedelta(minutes=2)
        repeated_at = _FIRST + timedelta(minutes=3)
        observed_at = _FIRST + timedelta(minutes=4)
        density = {
            "instrument": "test_hydrometer",
            "value": {"value": 1.050, "unit": "sg"},
            "temperature": {"value": 20, "unit": "C"},
        }
        volume = {"value": {"value": 25, "unit": "l"}}
        with open_document_store(self.path) as store:
            for name, payload, occurred_at in (
                ("start_mash", {}, _FIRST),
                ("start_boil", {}, _FIRST),
                ("measure_start_volume", volume, _FIRST),
                ("measure_start_density", density, paired_at),
                ("measure_end_volume", volume, paired_at),
                ("measure_end_density", density, paired_at),
                ("add_top_up_water", {"volume": _tempered(2, 20)}, addition_at),
            ):
                self._submit_boil_command(store, name, payload, occurred_at=occurred_at)
            addition = self._read_brew()["journal"][-1]
            journal = BrewJournal(store, self.loader, {})
            revision = journal.inspect_commands(self.batch_id).revision
            for name, payload in (
                (
                    "measure_start_density",
                    {**density, "value": {"value": 1.046, "unit": "sg"}},
                ),
                ("measure_end_density", density),
            ):
                added = journal.add_historical(
                    self.batch_id,
                    "boil",
                    name,
                    payload,
                    expected_revision=revision,
                    occurred_at=repeated_at,
                    observed_at=observed_at,
                )
                revision = added.revision
            brew = self._read_brew()
            start_pair = boil_checkpoint(brew, "start")
            assert start_pair.paired
            assert start_pair.volume is not None
            assert start_pair.density is not None
            self.assertEqual(start_pair.volume.to_dict(), _tempered(25, 100))
            self.assertAlmostEqual(start_pair.density.sg, 1.050)
            self.assertFalse(boil_checkpoint(brew, "end").paired)
            added = journal.add_historical(
                self.batch_id,
                "boil",
                "measure_end_volume",
                volume,
                expected_revision=revision,
                occurred_at=repeated_at,
                observed_at=observed_at,
            )
            self.assertTrue(boil_checkpoint(self._read_brew(), "end").paired)
            corrected = journal.correct_entry(
                self.batch_id,
                addition["id"],
                {},
                expected_revision=added.revision,
                occurred_at=_FIRST + timedelta(seconds=30),
                observed_at=observed_at,
            )
            self.assertFalse(boil_checkpoint(self._read_brew(), "start").paired)
            moved_again = journal.correct_entry(
                self.batch_id,
                addition["id"],
                {},
                expected_revision=corrected.revision,
                occurred_at=observed_at,
                observed_at=observed_at,
            )
            self.assertFalse(boil_checkpoint(self._read_brew(), "end").paired)
            journal.delete_entry(
                self.batch_id,
                addition["id"],
                expected_revision=moved_again.revision,
                observed_at=observed_at,
            )
        brew = self._read_brew()
        start_pair = boil_checkpoint(brew, "start")
        assert start_pair.paired
        assert start_pair.volume is not None
        assert start_pair.density is not None
        self.assertEqual(start_pair.volume.to_dict(), _tempered(25, 100))
        self.assertAlmostEqual(start_pair.density.sg, 1.046)
        self.assertTrue(boil_checkpoint(brew, "end").paired)
