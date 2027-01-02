import csv
import math
import unittest
from pathlib import Path
from typing import cast

from custom_components.brewery.domain.calculations.carbonation import (
    NoNonnegativeGaugePressure,
    OutsideEquilibriumRange,
    equilibrium_carbonation_vols,
    equilibrium_gauge_pressure,
)
from custom_components.brewery.domain.quantities import GaugePressure
from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
    CarbonationType,
    PressureType,
    TemperatureType,
)

_REFERENCE = Path(__file__).with_name("fixtures") / "carbonation-asbc.csv"


class TestEquilibriumCarbonation(unittest.TestCase):
    def test_asbc_reference_in_both_directions(self):
        with _REFERENCE.open(encoding="utf-8", newline="") as reference:
            rows = list(csv.DictReader(reference))
        self.assertEqual(len(rows), 180)
        for row in rows:
            temperature = {"value": float(row["temperature_f"]), "unit": "F"}
            pressure = GaugePressure({"value": float(row["gauge_psi"]), "unit": "psi"})
            vols = float(row["vols"])
            with self.subTest(row=row):
                self.assertAlmostEqual(
                    equilibrium_carbonation_vols(temperature, pressure),
                    vols,
                    delta=0.1,
                )
                result = equilibrium_gauge_pressure(
                    temperature, {"value": vols, "unit": "vols"}
                )
                self.assertAlmostEqual(
                    result.magnitude_in("bar"), pressure.magnitude_in("bar"), delta=0.1
                )

    def test_round_trip_including_endpoints_and_equivalent_units(self):
        for celsius in range(26):
            temperature = {"value": celsius, "unit": "C"}
            zero = GaugePressure({"value": 0, "unit": "bar"})
            baseline = equilibrium_carbonation_vols(temperature, zero)
            self.assertEqual(
                equilibrium_gauge_pressure(
                    temperature, {"value": baseline, "unit": "vols"}
                ).magnitude_in("bar"),
                0,
            )
            for vols in (baseline, (baseline + 3.2) / 2, 2.5, 3.2):
                pressure = equilibrium_gauge_pressure(
                    temperature, {"value": vols, "unit": "vols"}
                )
                at_corner = celsius in (0, 25) and vols in (baseline, 3.2)
                units = ("bar", "kPa", "psi") if at_corner else ("bar",)
                for unit in units:
                    with self.subTest(celsius=celsius, vols=vols, unit=unit):
                        estimate = equilibrium_carbonation_vols(
                            temperature, pressure.to(unit)
                        )
                        self.assertAlmostEqual(estimate, vols, delta=1e-8)
                        self.assertAlmostEqual(
                            equilibrium_gauge_pressure(
                                temperature, {"value": estimate, "unit": "vols"}
                            ).magnitude_in("bar"),
                            pressure.magnitude_in("bar"),
                            delta=1e-8,
                        )

    def test_equivalent_pressure_and_temperature_inputs(self):
        expected = equilibrium_carbonation_vols(
            {"value": 20, "unit": "C"}, GaugePressure({"value": 1, "unit": "bar"})
        )
        for pressure in (
            {"value": 100, "unit": "kPa"},
            {"value": 14.503773773, "unit": "psi"},
        ):
            with self.subTest(pressure=pressure):
                self.assertAlmostEqual(
                    equilibrium_carbonation_vols(
                        {"value": 68, "unit": "F"}, GaugePressure(pressure)
                    ),
                    expected,
                    delta=1e-8,
                )

    def test_residual_estimate_and_grams_per_liter(self):
        temperature = {"value": 20, "unit": "C"}
        gauge = GaugePressure({"value": 0, "unit": "bar"})
        residual = equilibrium_carbonation_vols(temperature, gauge)
        self.assertAlmostEqual(residual, 0.842211150, delta=1e-6)
        for vols in (residual, 1.5, 2.5, 3.2):
            from_mass = equilibrium_gauge_pressure(
                temperature, {"value": vols * 1.969, "unit": "g/l"}
            )
            from_vols = equilibrium_gauge_pressure(
                temperature, {"value": vols, "unit": "vols"}
            )
            self.assertAlmostEqual(
                from_mass.magnitude_in("bar"), from_vols.magnitude_in("bar"), delta=1e-8
            )
        with self.assertRaises(NoNonnegativeGaugePressure):
            equilibrium_gauge_pressure(
                temperature, {"value": math.nextafter(residual, 0), "unit": "vols"}
            )

    def test_refuses_to_estimate_outside_supported_range(self):
        temperature = {"value": 25, "unit": "C"}
        # 3.5 bar itself is the pressure ceiling, but it exceeds 3.2 vols here.
        for value in (-0.001, 3.5, 3.501):
            pressure = GaugePressure({"value": value, "unit": "bar"})
            with self.subTest(value=value), self.assertRaises(OutsideEquilibriumRange):
                equilibrium_carbonation_vols(temperature, pressure)
            self.assertEqual(pressure.to_dict(), {"value": value, "unit": "bar"})
        with self.assertRaises(OutsideEquilibriumRange):
            equilibrium_gauge_pressure(
                temperature, {"value": math.nextafter(3.2, math.inf), "unit": "vols"}
            )
        # The ASBC table gives 3.19 vols here; Haffmans would exceed 3.2.
        with self.assertRaises(OutsideEquilibriumRange):
            equilibrium_carbonation_vols(
                {"value": 40, "unit": "F"},
                GaugePressure({"value": 20, "unit": "psi"}),
            )
        for outside in (
            {"value": -0.01, "unit": "C"},
            {"value": 25.01, "unit": "C"},
            {"value": 77.01, "unit": "F"},
        ):
            with self.subTest(outside=outside):
                with self.assertRaises(OutsideEquilibriumRange):
                    equilibrium_gauge_pressure(outside, {"value": 2.5, "unit": "vols"})
                with self.assertRaises(OutsideEquilibriumRange):
                    equilibrium_carbonation_vols(
                        outside, GaugePressure({"value": 1, "unit": "bar"})
                    )

    def test_invalid_magnitudes_and_units_are_rejected(self):
        temperature = {"value": 4, "unit": "C"}
        for value in (float("nan"), float("inf"), -float("inf"), True, "2.5"):
            with self.subTest(value=value):
                with self.assertRaises((TypeError, ValueError)):
                    GaugePressure(cast("PressureType", {"value": value, "unit": "bar"}))
                with self.assertRaises((TypeError, ValueError)):
                    equilibrium_gauge_pressure(
                        temperature,
                        cast("CarbonationType", {"value": value, "unit": "vols"}),
                    )
                with self.assertRaises((TypeError, ValueError)):
                    equilibrium_gauge_pressure(
                        cast("TemperatureType", {"value": value, "unit": "C"}),
                        {"value": 2.5, "unit": "vols"},
                    )
        with self.assertRaises(ValueError):
            GaugePressure(cast("PressureType", {"value": 1, "unit": "Pa"}))
        with self.assertRaises(ValueError):
            equilibrium_gauge_pressure(
                temperature, cast("CarbonationType", {"value": 2.5, "unit": "ppm"})
            )
        with self.assertRaises(ValueError):
            equilibrium_gauge_pressure(
                cast("TemperatureType", {"value": 280, "unit": "K"}),
                {"value": 2.5, "unit": "vols"},
            )
