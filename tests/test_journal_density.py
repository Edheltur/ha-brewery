"""Exercise brew journal density against SQLite."""

import json
from unittest.mock import patch

from journal_support import (
    _FIRST,
    JournalTestCase,
)

from custom_components.brewery.documents.brew_journal import BrewJournal
from custom_components.brewery.domain.density import (
    gravity_sg,
)
from custom_components.brewery.domain.density_pairs import wort_correction_factors
from custom_components.brewery.domain.efsm import (
    ActionAvailability,
)
from custom_components.brewery.domain.storage.sqlite import (
    open_document_store,
)
from scripts.catalog_validation.schemas import SCHEMAS


class JournalDensityTest(JournalTestCase):
    def test_explicit_density_pair_is_atomic_and_recomputed_after_edits(self) -> None:
        hydro = {
            "instrument": "as3_0_25",
            "value": {"value": 12, "unit": "brix"},
            "temperature": {"value": 20, "unit": "C"},
        }
        optical = {
            "instrument": "refractometer_brix_atc_32",
            "value": {"value": 12.6, "unit": "brix"},
            "temperature": {"value": 20, "unit": "C"},
        }
        with open_document_store(self.path) as store:
            self._start_boil_with_volume(store)
            self._submit_boil_command(store, "measure_start_density", hydro)
            source_id = self._read_brew()["journal"][-1]["id"]
            self._submit_boil_command(store, "measure_start_density", optical)
            self.assertEqual(wort_correction_factors(self._read_brew()), ())
            journal = BrewJournal(store, self.loader, {})
            view = journal.inspect_commands(self.batch_id, observed_at=_FIRST)
            offer = next(
                item.command
                for item in view.payload
                if isinstance(item, ActionAvailability)
                and item.name == "measure_start_density"
            )
            assert offer is not None
            profiles = offer.parameters["instruments"]
            self.assertIsNone(offer.parameters["default_density_instrument"])
            sources = offer.parameters["pair_sources"]
            assert isinstance(profiles, list)
            assert isinstance(sources, dict)
            self.assertEqual(
                set(sources[source_id]),
                {
                    profile["name"]
                    for profile in profiles
                    if profile["principle"] == "refractometer"
                },
            )
            before = store.read("batch", self.batch_id)
            for name, payload in (
                ("measure_start_density", hydro),
                ("measure_end_density", optical),
            ):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    self._submit_boil_command(
                        store, name, {**payload, "paired_with": source_id}
                    )
                self.assertEqual(store.read("batch", self.batch_id), before)
            linked = {**optical, "paired_with": source_id}
            self._submit_boil_command(store, "measure_start_density", linked)
            brew = self._read_brew()
            secondary_id = brew["journal"][-1]["id"]
            (group,) = wort_correction_factors(brew)
            self.assertAlmostEqual(group.average, 1.05)
            self.assertEqual(group.applied_wcf, 1.04)
            self.assertEqual(group.count, 1)
            self.assertGreater(group.samples[0].sg_difference, 0)
            before = store.read("batch", self.batch_id)
            assert before is not None
            with self.assertRaises(ValueError):
                self._submit_boil_command(store, "measure_start_density", linked)
            self.assertEqual(store.read("batch", self.batch_id), before)
            zeroed = journal.correct_entry(
                self.batch_id,
                source_id,
                {"value": {"value": 0, "unit": "brix"}},
                expected_revision=before.revision,
                observed_at=_FIRST,
            )
            self.assertEqual(wort_correction_factors(self._read_brew()), ())
            restored = journal.correct_entry(
                self.batch_id,
                source_id,
                {"value": hydro["value"]},
                expected_revision=zeroed.revision,
                observed_at=_FIRST,
            )
            hot = journal.correct_entry(
                self.batch_id,
                secondary_id,
                {"temperature": {"value": 31, "unit": "C"}},
                expected_revision=restored.revision,
                observed_at=_FIRST,
            )
            self.assertEqual(wort_correction_factors(self._read_brew()), ())
            moved = journal.correct_entry(
                self.batch_id,
                secondary_id,
                {"checkpoint": "end"},
                expected_revision=hot.revision,
                observed_at=_FIRST,
            )
            self.assertNotIn("paired_with", self._read_brew()["journal"][-1])
            self._submit_boil_command(store, "measure_start_density", linked)
            journal.delete_entry(
                self.batch_id,
                source_id,
                expected_revision=moved.revision + 1,
                observed_at=_FIRST,
            )
        brew = self._read_brew()
        self.assertNotIn("paired_with", brew["journal"][-1])
        self.assertEqual(wort_correction_factors(brew), ())

    def test_wcf_counts_distinct_samples_in_either_instrument_order(self) -> None:
        with open_document_store(self.path) as store:
            self._start_boil_with_volume(store)
            for reading in (12, 12.6):
                self._submit_boil_command(
                    store,
                    "measure_start_density",
                    {
                        "instrument": "refractometer_brix_atc_32",
                        "value": {"value": reading, "unit": "brix"},
                        "temperature": {"value": 20, "unit": "C"},
                    },
                )
                source_id = self._read_brew()["journal"][-1]["id"]
                self._submit_boil_command(
                    store,
                    "measure_start_density",
                    {
                        "paired_with": source_id,
                        "instrument": "as3_0_25",
                        "value": {"value": 12, "unit": "brix"},
                        "temperature": {"value": 20, "unit": "C"},
                    },
                )
        (group,) = wort_correction_factors(self._read_brew())
        self.assertEqual(group.count, 2)
        self.assertAlmostEqual(group.minimum, 1)
        self.assertAlmostEqual(group.maximum, 1.05)
        self.assertAlmostEqual(group.average, 1.025)

    def test_paired_wcf_recomputes_with_pinned_corrections_after_reopen(self) -> None:
        catalog_data = json.loads(
            (SCHEMAS.parent / "data" / "instruments.json").read_text(encoding="utf-8")
        )
        catalog = self.path.with_name("instruments.json")
        catalog.write_text(json.dumps(catalog_data), encoding="utf-8")
        at_20_c = {"value": 20, "unit": "C"}
        hydro_name = "as3_0_25"
        optical_name = "refractometer_brix_atc_32"
        with patch("custom_components.brewery.documents.instruments._CATALOG", catalog):
            with open_document_store(self.path) as store:
                self._start_boil_with_volume(store)
                self._submit_boil_command(
                    store,
                    "measure_start_density",
                    {
                        "instrument": hydro_name,
                        "value": {"value": 12, "unit": "brix"},
                        "temperature": at_20_c,
                    },
                )
                source_id = self._read_brew()["journal"][-1]["id"]
                self._submit_boil_command(
                    store,
                    "measure_start_density",
                    {
                        "paired_with": source_id,
                        "instrument": optical_name,
                        "value": {"value": 12.6, "unit": "brix"},
                        "temperature": at_20_c,
                    },
                )
                brew = self._read_brew()
                optical_id = brew["journal"][-1]["id"]
                (initial,) = wort_correction_factors(brew)
                self.assertAlmostEqual(initial.average, 1.05)
                journal = BrewJournal(store, self.loader, {})
                revision = journal.inspect_commands(
                    self.batch_id, observed_at=_FIRST
                ).revision
                changed = journal.correct_entry(
                    self.batch_id,
                    optical_id,
                    {"value": {"value": 13.2, "unit": "brix"}},
                    expected_revision=revision,
                    observed_at=_FIRST,
                )
                updated = self._read_brew()
                (group,) = wort_correction_factors(updated)
                self.assertAlmostEqual(group.average, 1.10)
                self.assertEqual(group.samples[0].hydrometer_entry_id, source_id)
                self.assertEqual(group.samples[0].refractometer_entry_id, optical_id)
                pinned = updated["instruments"]

            replacement = next(
                profile
                for profile in catalog_data["profiles"]
                if profile["name"] == optical_name
            )
            replacement["wcf"] = 1.06
            # At 21 °C and 12 °Bx the original table adds 0.06 °P.
            catalog_data["tables"]["gost_6687_2_90"]["offsets"][6] = [0.20] * 5
            catalog.write_text(json.dumps(catalog_data), encoding="utf-8")

            with open_document_store(self.path) as store:
                self.assertEqual(self._read_brew()["instruments"], pinned)
                journal = BrewJournal(store, self.loader, {})
                warmed = journal.correct_entry(
                    self.batch_id,
                    source_id,
                    {"temperature": {"value": 21, "unit": "C"}},
                    expected_revision=changed.revision,
                    observed_at=_FIRST,
                )
                brew = self._read_brew()
                (group,) = wort_correction_factors(brew)
                self.assertEqual(brew["instruments"], pinned)
                self.assertEqual(group.applied_wcf, 1.04)
                self.assertAlmostEqual(group.average, 13.2 / 12.06)
                optical_sg = gravity_sg(13.2 / 1.04, "brix")
                hydro_sg = gravity_sg(12.06, "plato")
                assert optical_sg is not None
                assert hydro_sg is not None
                self.assertAlmostEqual(
                    group.samples[0].sg_difference, optical_sg - hydro_sg
                )
                journal.correct_entry(
                    self.batch_id,
                    source_id,
                    {"instrument": "as2_10_20"},
                    expected_revision=warmed.revision,
                    observed_at=_FIRST,
                )

        brew = self._read_brew()
        source, optical = brew["journal"][-2:]
        self.assertEqual(source["id"], source_id)
        self.assertEqual(source.get("instrument"), "as2_10_20")
        self.assertEqual(optical["id"], optical_id)
        self.assertNotIn("paired_with", optical)
        self.assertEqual(wort_correction_factors(brew), ())
