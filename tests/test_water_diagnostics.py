"""Check which diagnostic metrics the measured ions support."""

from unittest import TestCase

from custom_components.brewery.domain.calculations.water_diagnostics import (
    water_diagnostics,
)


class WaterDiagnosticsTest(TestCase):
    def test_complete_profile_with_zero_chloride_and_negative_alkalinity(self) -> None:
        metrics = water_diagnostics(
            {
                "calcium": 140.28,
                "magnesium": 17.01,
                "sodium": 5,
                "chloride": 0,
                "sulfate": 110,
                "bicarbonate": 61,
            }
        )
        self.assertEqual(set(metrics), {"total", "alkalinity", "chloride_sulfate"})
        self.assertAlmostEqual(metrics["total"], 333.29)
        self.assertAlmostEqual(metrics["alkalinity"], -60)
        self.assertEqual(metrics["chloride_sulfate"], 110)

    def test_partial_profile_preserves_only_computable_metrics(self) -> None:
        self.assertEqual(
            water_diagnostics({"chloride": 40, "sulfate": 0}),
            {"ratio": 0, "chloride_sulfate": 40},
        )
        self.assertEqual(water_diagnostics({"chloride": 40}), {})
        self.assertEqual(water_diagnostics({"sulfate": 110}), {})
        self.assertEqual(
            water_diagnostics({"calcium": 0, "magnesium": 0, "bicarbonate": 61}),
            {"alkalinity": 50},
        )
        self.assertEqual(water_diagnostics({"calcium": 20, "bicarbonate": 61}), {})
