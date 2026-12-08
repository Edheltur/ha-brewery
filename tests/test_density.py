"""Check normalization with bundled ATC and synthetic correction tables."""

from pathlib import Path
from unittest import TestCase

from custom_components.brewery.adapters.instruments import (
    density_form,
    density_projection,
)
from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.density import (
    DensityUnavailable,
    NormalizedDensity,
    gravity_sg,
    normalize_density,
)
from custom_components.brewery.models.generated.instruments import InstrumentProfile

_PROFILE: InstrumentProfile = {
    "name": "synthetic",
    "metric": "density",
    "principle": "hydrometer",
    "unit": "brix",
    "reading": {"minimum": 0, "maximum": 25},
    "resolution": 0.1,
    "accuracy_class": "Fixture class",
    "recommended_c": {"minimum": 18, "maximum": 22},
    "correction": {
        "type": "table",
        "reference_c": 20,
        "range_c": {"minimum": 10, "maximum": 27},
        "temperatures_c": [10, 20, 27, 40],
        "readings": [0, 10, 15],
        "offsets": [[-0.4, -0.5, -0.6], [0, 0, 0], [0.2, 0.4, 0.8], [1, 2, 3]],
    },
    "sources": ["https://example.test/fixture"],
}


class DensityTest(TestCase):
    def test_synthetic_table_reports_distinct_unavailable_results(self) -> None:
        for value, celsius, reason in (
            (12, 28, DensityUnavailable.TEMPERATURE),
            (20, 23, DensityUnavailable.TABLE),
            (0, 10, DensityUnavailable.RESULT),
        ):
            with self.subTest(value=value, celsius=celsius):
                self.assertEqual(
                    normalize_density(
                        {"unit": "brix", "value": value},
                        {"unit": "C", "value": celsius},
                        _PROFILE,
                    ),
                    reason,
                )

    def test_synthetic_table_and_reference_temperature(self) -> None:
        reading = {"unit": "brix", "value": 12.5}
        corrected = gravity_sg(12.8, "plato")
        assert corrected is not None
        for temp in ({"unit": "C", "value": 23.5}, {"unit": "F", "value": 74.3}):
            self.assertEqual(
                normalize_density(reading, temp, _PROFILE), NormalizedDensity(corrected)
            )
        edge = gravity_sg(25, "plato")
        assert edge is not None
        self.assertEqual(
            normalize_density(
                {"unit": "brix", "value": 25}, {"unit": "C", "value": 20}, _PROFILE
            ),
            NormalizedDensity(edge),
        )

    def test_atc_boundaries_and_wort_factor(self) -> None:
        data = Path("custom_components/brewery/data/instruments.json")
        for profile in DocumentLoader().instruments(data.read_text())["profiles"]:
            with self.subTest(profile=profile["name"]):
                reading = {"unit": "brix", "value": 12.48}
                sg = gravity_sg(12, "plato")
                assert sg is not None
                self.assertAlmostEqual(sg, 1.048, delta=0.0005)
                for celsius in (10, 30):
                    self.assertEqual(
                        normalize_density(
                            reading, {"unit": "C", "value": celsius}, profile
                        ),
                        NormalizedDensity(sg),
                    )
                self.assertEqual(
                    normalize_density(reading, {"unit": "C", "value": 30.1}, profile),
                    DensityUnavailable.TEMPERATURE,
                )
                with self.assertRaisesRegex(ValueError, "instrument scale"):
                    normalize_density(
                        {"unit": "sg", "value": 1.05},
                        {"unit": "C", "value": 20},
                        profile,
                    )

    def test_form_and_result_project_instrument_contract(self) -> None:
        form = density_form([_PROFILE], selected=_PROFILE["name"])
        instrument, value, temperature = form["schema"]
        self.assertEqual(instrument["name"], "instrument")
        self.assertEqual(form["data"], {"instrument": "synthetic"})
        self.assertEqual(
            form["resets"],
            [{"field": "instrument", "targets": ["value", "temperature"]}],
        )
        assert "alternatives" in value
        assert "alternatives" in temperature
        selector = value["alternatives"][0]["field"]["selector"]
        assert "number" in selector
        self.assertEqual(selector["number"]["unit_of_measurement"], "brix")
        self.assertTrue(temperature["alternatives"][0]["field"]["required"])
        self.assertEqual(
            density_projection(
                {
                    "id": "sample",
                    "stage": "boil",
                    "occurred_at": "2026-12-08T00:00:00Z",
                    "type": "measurement",
                    "metric": "density",
                    "instrument": "synthetic",
                    "value": {"unit": "brix", "value": 12},
                    "temperature": {"unit": "C", "value": 28},
                },
                _PROFILE,
            ),
            {
                "reason_key": "ui.density.temperature_outside_correction",
                "warning_key": "ui.density.outside_recommended_temperature",
            },
        )
