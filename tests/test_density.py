"""Check real instrument profiles and synthetic correction edge cases."""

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
    density_profiles,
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


def _bundled_profiles() -> dict[str, InstrumentProfile]:
    data = Path("custom_components/brewery/data/instruments.json")
    return density_profiles(
        DocumentLoader().instruments(data.read_text(encoding="utf-8")).values()
    )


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
        profile = _bundled_profiles()["refractometer_brix_atc_32"]
        reading = {"unit": "brix", "value": 12.48}
        sg = gravity_sg(12, "plato")
        assert sg is not None
        self.assertAlmostEqual(sg, 1.048, delta=0.0005)
        self.assertEqual(
            normalize_density(reading, None, profile), NormalizedDensity(sg)
        )
        with self.assertRaisesRegex(ValueError, "requires a sample temperature"):
            normalize_density(reading, None, _PROFILE)
        for celsius in (10, 30):
            self.assertEqual(
                normalize_density(reading, {"unit": "C", "value": celsius}, profile),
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
        value, temperature = form["schema"]
        assert "selector" in value
        assert "selector" in temperature
        self.assertEqual(form["data"], {})
        self.assertEqual(value["label_key"], "instruments.synthetic.title")
        selector = value["selector"]
        assert "number" in selector
        self.assertEqual(selector["number"]["unit_of_measurement"], "brix")
        self.assertEqual(
            selector["number"]["unit_label_key"], "units.sugar_mass_fraction"
        )
        self.assertTrue(temperature["required"])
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

    def test_gost_overlap_uses_same_correction_on_all_three_scales(self) -> None:
        profiles = _bundled_profiles()
        for name in ("as2_0_10", "as2_10_20", "as3_0_25"):
            for celsius, fahrenheit, corrected in ((15, 59, 9.76), (25, 77, 10.30)):
                with self.subTest(name=name, celsius=celsius):
                    sg = gravity_sg(corrected, "plato")
                    assert sg is not None
                    reading = {"unit": "brix", "value": 10}
                    profile = profiles[name]
                    self.assertEqual(
                        normalize_density(
                            reading, {"unit": "C", "value": celsius}, profile
                        ),
                        NormalizedDensity(sg),
                    )
                    self.assertEqual(
                        normalize_density(
                            reading, {"unit": "F", "value": fahrenheit}, profile
                        ),
                        NormalizedDensity(sg),
                    )

    def test_gost_uses_inclusive_axes_and_full_scale_at_calibration(self) -> None:
        profile = _bundled_profiles()["as3_0_25"]
        for reading, celsius, corrected in (
            (5, 15, 4.79),
            (25, 25, 25.33),
            (12.5, 15.5, 12.275),
            (0, 20, 0),
        ):
            with self.subTest(reading=reading, celsius=celsius):
                sg = gravity_sg(corrected, "plato")
                assert sg is not None
                result = normalize_density(
                    {"unit": "brix", "value": reading},
                    {"unit": "C", "value": celsius},
                    profile,
                )
                assert isinstance(result, NormalizedDensity)
                self.assertAlmostEqual(result.sg, sg, places=12)
        for reading, celsius, reason in (
            (4.99, 15, DensityUnavailable.TABLE),
            (10, 14.99, DensityUnavailable.TEMPERATURE),
            (10, 25.01, DensityUnavailable.TEMPERATURE),
        ):
            with self.subTest(reading=reading, celsius=celsius):
                self.assertEqual(
                    normalize_density(
                        {"unit": "brix", "value": reading},
                        {"unit": "C", "value": celsius},
                        profile,
                    ),
                    reason,
                )
        with self.assertRaisesRegex(ValueError, "instrument scale"):
            normalize_density(
                {"unit": "brix", "value": 25.01},
                {"unit": "C", "value": 20},
                profile,
            )

    def test_sg_hydrometers_only_normalize_at_the_reference_temperature(self) -> None:
        profiles = _bundled_profiles()
        for name in ("hydrometer_sg_20c", "stevenson_reeves_s1500"):
            with self.subTest(name=name):
                profile = profiles[name]
                self.assertNotIn("accuracy_class", profile)
                reading = {"unit": "sg", "value": 1.060125}
                self.assertEqual(
                    NormalizedDensity(1.060125),
                    normalize_density(
                        reading,
                        {"unit": "C", "value": 20},
                        profile,
                    ),
                )
                self.assertEqual(
                    NormalizedDensity(1.060125),
                    normalize_density(
                        reading,
                        {"unit": "F", "value": 68},
                        profile,
                    ),
                )
                for temperature in (19.9, 20.1):
                    self.assertEqual(
                        DensityUnavailable.TEMPERATURE,
                        normalize_density(
                            reading,
                            {"unit": "C", "value": temperature},
                            profile,
                        ),
                    )

    def test_vinoferm_sample_limit_is_inclusive(self) -> None:
        profile = _bundled_profiles()["hydrometer_sg_20c"]
        reading = {"unit": "sg", "value": 1.06}
        self.assertEqual(
            DensityUnavailable.TEMPERATURE,
            normalize_density(
                reading,
                {"unit": "C", "value": 40},
                profile,
            ),
        )
        self.assertEqual(
            DensityUnavailable.TEMPERATURE,
            normalize_density(
                reading,
                {"unit": "F", "value": 104},
                profile,
            ),
        )
        with self.assertRaisesRegex(ValueError, "instrument limit"):
            normalize_density(reading, {"unit": "C", "value": 40.1}, profile)

    def test_saber_supports_only_brix_with_inclusive_scale_and_atc_boundaries(
        self,
    ) -> None:
        profile = _bundled_profiles()["kegland_kl25072"]
        self.assertEqual(profile["resolution"], 0.2)
        self.assertEqual(profile["wcf"], 1.04)
        self.assertNotIn("accuracy_class", profile)
        form = density_form([profile], selected=profile["name"])
        field = form["schema"][0]
        assert "selector" in field
        selector = field["selector"]
        assert "number" in selector
        self.assertEqual(selector["number"]["unit_of_measurement"], "brix")
        self.assertEqual(selector["number"]["min"], 0)
        self.assertEqual(selector["number"]["max"], 32)

        for reading in (0, 12.48, 32):
            sg = gravity_sg(reading / 1.04, "plato")
            assert sg is not None
            for celsius in (10, 30):
                with self.subTest(reading=reading, celsius=celsius):
                    self.assertEqual(
                        normalize_density(
                            {"unit": "brix", "value": reading},
                            {"unit": "C", "value": celsius},
                            profile,
                        ),
                        NormalizedDensity(sg),
                    )
        for celsius in (9.99, 30.01):
            self.assertEqual(
                normalize_density(
                    {"unit": "brix", "value": 12.48},
                    {"unit": "C", "value": celsius},
                    profile,
                ),
                DensityUnavailable.TEMPERATURE,
            )
        for reading in (-0.01, 32.01):
            with self.assertRaisesRegex(ValueError, "instrument scale"):
                normalize_density(
                    {"unit": "brix", "value": reading},
                    {"unit": "C", "value": 20},
                    profile,
                )
        with self.assertRaisesRegex(ValueError, "instrument scale"):
            normalize_density(
                {"unit": "sg", "value": 1.06},
                {"unit": "C", "value": 20},
                profile,
            )
