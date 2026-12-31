import unittest

from custom_components.brewery.domain.calculations.carbonation import (
    NoNonnegativeGaugePressure,
    OutsideEquilibriumRange,
)
from custom_components.brewery.domain.calculations.water_carbonation import (
    water_equilibrium_gauge_bar,
    water_equilibrium_vols,
)


class TestWaterCarbonation(unittest.TestCase):
    def test_nist_table_1_model(self):
        for temperature, mole_fraction, density in (
            (0, 0.001355, 0.99984),
            (5, 0.001136, 0.99997),
            (10, 0.000963, 0.99970),
            (15, 0.000825, 0.99910),
            (20, 0.000713, 0.99821),
            (25, 0.000622, 0.99705),
        ):
            with self.subTest(temperature=temperature):
                # NIST 106 system 62_1, Table 1, Model column at pCO₂=1 atm.
                water_moles_per_liter = density * 1000 / 18.01528
                co2_moles_per_liter = (
                    mole_fraction / (1 - mole_fraction) * water_moles_per_liter
                )
                reference_vols = co2_moles_per_liter * 44.0095 / 1.969
                actual_vols = water_equilibrium_vols(temperature, 0, co2_fraction=1)
                self.assertAlmostEqual(actual_vols, reference_vols, delta=0.15)
                # Compare Henry slopes at the same pressure, up to 3.2 vols.
                self.assertAlmostEqual(
                    3.2 * reference_vols / actual_vols, 3.2, delta=0.15
                )

    def test_water_pressure_and_fraction(self):
        pressure = water_equilibrium_gauge_bar(4, 3, co2_fraction=1)
        self.assertAlmostEqual(pressure, 1.03187, delta=0.00001)
        self.assertAlmostEqual(water_equilibrium_vols(4, pressure, co2_fraction=1), 3)
        self.assertAlmostEqual(
            water_equilibrium_vols(4, pressure, co2_fraction=0.5), 1.5
        )
        self.assertEqual(water_equilibrium_vols(4, pressure, co2_fraction=0), 0)
        self.assertAlmostEqual(
            water_equilibrium_gauge_bar(4, 1.5, co2_fraction=0.5), pressure
        )

    def test_reject_outside_water_domain(self):
        with self.assertRaises(NoNonnegativeGaugePressure):
            water_equilibrium_gauge_bar(4, 1, co2_fraction=1)
        with self.assertRaises(OutsideEquilibriumRange):
            water_equilibrium_gauge_bar(4, 3, co2_fraction=0)
        with self.assertRaises(OutsideEquilibriumRange):
            water_equilibrium_gauge_bar(4, 3, co2_fraction=0.2)
        with self.assertRaises(OutsideEquilibriumRange):
            water_equilibrium_vols(0, 3, co2_fraction=1)
        with self.assertRaises(OutsideEquilibriumRange):
            water_equilibrium_vols(26, 0, co2_fraction=1)

    def test_round_trip_at_water_limit(self):
        pressure = water_equilibrium_gauge_bar(0.5, 3.2, co2_fraction=1)
        self.assertEqual(water_equilibrium_vols(0.5, pressure, co2_fraction=1), 3.2)
        with self.assertRaises(OutsideEquilibriumRange):
            water_equilibrium_vols(0.5, pressure + 1e-10, co2_fraction=1)
        with self.assertRaises(OutsideEquilibriumRange):
            water_equilibrium_gauge_bar(0.5, 3.2 + 1e-10, co2_fraction=1)
        for temperature, gauge, fraction in ((0, 0, 1), (25, 3.5, 0.8), (25, 3.5, 0)):
            with self.subTest(temperature=temperature, gauge=gauge, fraction=fraction):
                result = water_equilibrium_vols(
                    temperature, gauge, co2_fraction=fraction
                )
                self.assertGreaterEqual(result, 0)
                self.assertLessEqual(result, 3.2)
                if fraction > 0:
                    self.assertEqual(
                        water_equilibrium_gauge_bar(
                            temperature, result, co2_fraction=fraction
                        ),
                        gauge,
                    )
        with self.assertRaises(OutsideEquilibriumRange):
            water_equilibrium_vols(25, 3.5 + 1e-10, co2_fraction=0.8)
