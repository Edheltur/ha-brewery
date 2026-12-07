"""Check normalization and the input bounds of tempered volumes."""

from copy import deepcopy
from unittest import TestCase

from custom_components.brewery.domain.tempered_volumes import (
    TemperedVolume,
    recalculate_volume_l,
)
from custom_components.brewery.models.generated.tempered_volume import (
    TemperedVolumeType,
)
from scripts.catalog_validation.schemas import load_validators


class TemperedVolumesTest(TestCase):
    def test_normalization_and_interpolation(self) -> None:
        self.assertEqual(recalculate_volume_l(2.12547, 20), 2.12547)
        self.assertAlmostEqual(recalculate_volume_l(30, 100), 28.8, places=1)
        self.assertAlmostEqual(recalculate_volume_l(2, 80), 1.947, places=3)
        at_20 = recalculate_volume_l(2.12547, 62.5)
        self.assertAlmostEqual(at_20, 2.12547 * (0.98220 + 0.98167) / (2 * 0.99823))
        self.assertAlmostEqual(recalculate_volume_l(at_20, 20, 62.5), 2.12547)

    def test_unit_conversion_at_temperature_bounds(self) -> None:
        for fahrenheit, celsius in ((32, 0), (68, 20), (215.6, 102)):
            with self.subTest(fahrenheit=fahrenheit):
                volume = TemperedVolume(
                    {
                        "volume": {"value": 2134.56789, "unit": "ml"},
                        "temperature": {"value": fahrenheit, "unit": "F"},
                    }
                )
                self.assertAlmostEqual(
                    volume.liters_at(20), recalculate_volume_l(2.13456789, celsius)
                )

    def test_document_preserves_original_readings_in_independent_dicts(self) -> None:
        source: TemperedVolumeType = {
            "volume": {"value": 1250.125, "unit": "ml"},
            "temperature": {"value": 176, "unit": "F"},
        }
        original = deepcopy(source)
        value = TemperedVolume(source)
        exported = value.to_dict()
        self.assertEqual(exported, original)
        exported["volume"]["value"] = 100
        exported["temperature"]["unit"] = "C"
        self.assertEqual(source, original)
        source["volume"]["unit"] = "l"
        source["temperature"]["value"] = 0
        self.assertEqual(value.to_dict(), original)

    def test_rejects_invalid_input_even_for_zero(self) -> None:
        for value, temperature in (
            (-1, 20),
            (float("inf"), 20),
            (0, -0.01),
            (0, 102.01),
            (0, float("nan")),
        ):
            with (
                self.subTest(value=value, temperature=temperature),
                self.assertRaises(ValueError),
            ):
                recalculate_volume_l(value, temperature)

    def test_schema_requires_both_quantities_and_checks_bounds_by_unit(self) -> None:
        validator = load_validators()["tempered_volume.json"]
        volume = {"value": 0, "unit": "ml"}
        self.assertFalse(validator.is_valid({"volume": volume}))
        for unit, value, valid in (
            ("C", 0, True),
            ("C", 102, True),
            ("C", 102.01, False),
            ("F", 32, True),
            ("F", 215.6, True),
            ("F", 31.99, False),
            ("F", 215.61, False),
        ):
            with self.subTest(unit=unit, value=value):
                self.assertEqual(
                    validator.is_valid(
                        {
                            "volume": volume,
                            "temperature": {"unit": unit, "value": value},
                        }
                    ),
                    valid,
                )
