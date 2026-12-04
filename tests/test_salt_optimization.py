import unittest
from unittest.mock import patch

import numpy as np

from custom_components.brewery.domain.calculations.salt_optimization import (
    SaltOptimizationError,
    suggest_mineralization,
)
from custom_components.brewery.domain.quantities import Volume
from custom_components.brewery.models.generated.salts import SaltCatalog

_CATALOG: SaltCatalog = {
    "salts": [
        {
            "name": "chloride_a",
            "base_salt_name": "calcium_chloride",
            "ions": {"unit": "mg/g", "values": {"calcium": 100, "chloride": 200}},
        },
        {
            "name": "chloride_b",
            "base_salt_name": "calcium_chloride",
            "ions": {"unit": "mg/g", "values": {"calcium": 150, "chloride": 300}},
        },
        {
            "name": "gypsum",
            "base_salt_name": "calcium_sulfate",
            "ions": {"unit": "mg/g", "values": {"calcium": 100, "sulfate": 200}},
        },
        {"name": "chalk", "base_salt_name": "chalk", "ions": None},
    ]
}
_MASH = Volume({"value": 20, "unit": "l"})
_SPARGE = Volume({"value": 9, "unit": "l"})
_DRY = Volume({"value": 0, "unit": "l"})


class SaltOptimizationTest(unittest.TestCase):
    def test_fits_two_independent_salts_to_three_targets(self) -> None:
        plan = suggest_mineralization(
            _MASH,
            _DRY,
            {"calcium": 50, "chloride": 40, "sulfate": 60},
            ("chloride_a", "gypsum"),
            _CATALOG,
        )
        self.assertAlmostEqual(plan.doses_g_l["chloride_a"], 0.2, places=10)
        self.assertAlmostEqual(plan.doses_g_l["gypsum"], 0.3, places=10)

    def test_partial_targets_with_rank_deficient_matrix(self) -> None:
        plan = suggest_mineralization(
            _MASH, _DRY, {"calcium": 50}, ("chloride_a", "gypsum"), _CATALOG
        )
        self.assertTrue(all(dose >= 0 for dose in plan.doses_g_l.values()))
        calcium = 100 * sum(plan.doses_g_l.values())
        self.assertAlmostEqual(((calcium - 50) / 50) ** 2, 0, places=10)

    def test_unreachable_profile_with_explicit_zero(self) -> None:
        plan = suggest_mineralization(
            _MASH, _DRY, {"calcium": 50, "chloride": 0}, ("chloride_a",), _CATALOG
        )
        dose = plan.doses_g_l["chloride_a"]
        # The minimum of (2x - 1)² + (20x)² occurs at x = 1/202.
        self.assertAlmostEqual(dose, 1 / 202, places=10)

    def test_preferred_form_supplies_continuous_dose_and_rounded_profiles(self) -> None:
        plan = suggest_mineralization(
            _MASH, _SPARGE, {"calcium": 12.34}, ("chloride_b", "chloride_a"), _CATALOG
        )
        self.assertEqual(set(plan.doses_g_l), {"chloride_b"})
        self.assertAlmostEqual(plan.doses_g_l["chloride_b"], 12.34 / 150, places=10)
        assert plan.mash is not None
        assert plan.sparge is not None
        self.assertEqual(plan.mash.masses_g, {"chloride_b": 1.65})
        self.assertEqual(plan.sparge.masses_g, {"chloride_b": 0.74})
        self.assertAlmostEqual(plan.mash.concentrations_mg_l["calcium"], 12.375)
        self.assertAlmostEqual(plan.sparge.deviations_mg_l["calcium"], -1 / 150)
        self.assertAlmostEqual(plan.sparge.concentrations_mg_l["chloride"], 74 / 3)

    def test_zero_volume_and_no_usable_forms(self) -> None:
        plan = suggest_mineralization(
            _MASH, _DRY, {"chloride": 50}, ("chalk", "gypsum"), _CATALOG
        )
        assert plan.mash is not None
        self.assertEqual(plan.doses_g_l, {})
        self.assertEqual(plan.mash.masses_g, {})
        self.assertEqual(plan.mash.deviations_mg_l, {"chloride": -50})
        self.assertIsNone(plan.sparge)

    def test_empty_targets_are_unavailable(self) -> None:
        with self.assertRaisesRegex(ValueError, "At least one ion target is required"):
            suggest_mineralization(_MASH, _DRY, {}, ("chloride_a",), _CATALOG)

    def test_rejects_unsuccessful_or_inaccurate_solver_result(self) -> None:
        for status, message in ((-4, "status -4"), (1, "did not minimize")):
            with (
                self.subTest(status=status),
                patch("daqp.solve", return_value=(np.array([0.0]), 0, status, {})),
                self.assertRaisesRegex(SaltOptimizationError, message),
            ):
                suggest_mineralization(
                    _MASH, _DRY, {"calcium": 50}, ("chloride_a",), _CATALOG
                )
