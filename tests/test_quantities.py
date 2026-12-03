import json
import unittest
from pathlib import Path
from typing import Literal, TypedDict, assert_type

from custom_components.brewery.domain.quantities import Mass, Volume
from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
    MassType,
    MassUnitType,
    VolumeType,
    VolumeUnitType,
)

_MASS_IN_GRAMS: dict[MassUnitType, float] = {
    "mg": 0.001,
    "g": 1,
    "kg": 1000,
    "lb": 453.59237,
    "oz": 28.349523125,
}

_VOLUME_IN_LITERS: dict[VolumeUnitType, float] = {
    "ml": 0.001,
    "l": 1,
    "tsp": 0.00492892159375,
    "tbsp": 0.01478676478125,
    "floz": 0.0295735295625,
    "cup": 0.2365882365,
    "pt": 0.473176473,
    "qt": 0.946352946,
    "gal": 3.785411784,
    "bbl": 117.347765304,
    "ifloz": 0.0284130625,
    "ipt": 0.56826125,
    "iqt": 1.1365225,
    "igal": 4.54609,
    "ibbl": 163.65924,
}


class _MilligramDose(TypedDict):
    value: float
    unit: Literal["mg"]


class QuantitiesTest(unittest.TestCase):
    def test_tables_cover_beerjson_units(self) -> None:
        schema = (
            Path(__file__).resolve().parents[1]
            / "node_modules/@beerjson/beerjson/json/measureable_units.json"
        )
        definitions = json.loads(schema.read_text(encoding="utf-8"))["$defs"]
        self.assertEqual(set(_MASS_IN_GRAMS), set(definitions["MassUnitType"]["enum"]))
        self.assertEqual(
            set(_VOLUME_IN_LITERS), set(definitions["VolumeUnitType"]["enum"])
        )

    def test_convert_all_mass_units(self) -> None:
        for unit, grams in _MASS_IN_GRAMS.items():
            with self.subTest(unit=unit):
                mass = Mass({"value": 1, "unit": unit})
                self.assertAlmostEqual(mass.magnitude_in("g") / grams, 1, places=12)
                self.assertAlmostEqual(mass.to("g").magnitude_in(unit), 1, places=12)

    def test_convert_all_volume_units(self) -> None:
        for unit, liters in _VOLUME_IN_LITERS.items():
            with self.subTest(unit=unit):
                volume = Volume({"value": 1, "unit": unit})
                self.assertAlmostEqual(volume.magnitude_in("l") / liters, 1, places=12)
                self.assertAlmostEqual(volume.to("l").magnitude_in(unit), 1, places=12)

    def test_mass_arithmetic(self) -> None:
        grams = Mass({"value": 500, "unit": "g"})
        kilograms = Mass({"value": 2, "unit": "kg"})
        total = assert_type(grams + kilograms, Mass)
        self.assertEqual(total.to_dict(), {"value": 2500, "unit": "g"})
        self.assertEqual((kilograms + grams).to_dict(), {"value": 2.5, "unit": "kg"})
        self.assertEqual((grams - kilograms).magnitude_in("g"), -1500)
        self.assertEqual(grams * 0, Mass({"value": 0, "unit": "g"}))
        self.assertLess(grams, kilograms)
        self.assertTrue(kilograms >= grams)

    def test_volume_arithmetic(self) -> None:
        liter = Volume({"value": 1, "unit": "l"})
        half = assert_type(liter / 2, Volume)
        self.assertEqual(half.to_dict(), {"value": 0.5, "unit": "l"})
        self.assertEqual(2 * half, liter)
        self.assertEqual(half + Volume({"value": 500, "unit": "ml"}), liter)
        self.assertEqual((liter - half) * 2, liter)

    def test_reject_incompatible_operations(self) -> None:
        mass = Mass({"value": 1, "unit": "g"})
        volume = Volume({"value": 1, "unit": "l"})
        with self.assertRaises(TypeError):
            _ = mass + volume  # type: ignore[operator]
        with self.assertRaises(TypeError):
            _ = volume - mass  # type: ignore[operator]
        with self.assertRaises(TypeError):
            _ = mass < volume  # type: ignore[operator]
        with self.assertRaises(TypeError):
            _ = mass * mass  # type: ignore[operator]
        with self.assertRaises(TypeError):
            _ = volume / volume  # type: ignore[operator]
        with self.assertRaises(ZeroDivisionError):
            _ = volume / 0

    def test_document_interchange(self) -> None:
        dose: _MilligramDose = {"value": 0.12345678912345678, "unit": "mg"}
        mass = Mass(dose)
        mass_document = assert_type(mass.to_dict(), MassType)
        self.assertEqual(mass_document, dose)
        mass_document["unit"] = "kg"
        dose["value"] = 0
        self.assertEqual(mass.to_dict(), {"value": 0.12345678912345678, "unit": "mg"})

        volume_document: VolumeType = {"value": 7, "unit": "ifloz"}
        volume = Volume(volume_document)
        result = assert_type(volume.to_dict(), VolumeType)
        self.assertEqual(result, volume_document)
        self.assertIs(type(result["value"]), int)
        volume_document["unit"] = "l"
        result["value"] = 0
        self.assertEqual(volume.to_dict(), {"value": 7, "unit": "ifloz"})

    def test_reject_invalid_units_and_magnitudes(self) -> None:
        with self.assertRaises(ValueError):
            Mass({"value": 1, "unit": "ml"})  # type: ignore[typeddict-item]
        with self.assertRaises(ValueError):
            Volume({"value": 1, "unit": "l"}).to("kg")  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            Mass({"value": True, "unit": "kg"})
        for value in (float("nan"), float("inf"), -float("inf"), 10**400):
            with self.subTest(value=value), self.assertRaises(ValueError):
                Volume({"value": value, "unit": "l"})
        with self.assertRaises(ValueError):
            _ = Mass({"value": 1e308, "unit": "g"}) * 10
