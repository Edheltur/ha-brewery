import json
import unittest
from pathlib import Path
from typing import ClassVar
from unittest.mock import patch

import numpy as np
from scipy.optimize import nnls

from custom_components.brewery.domain.calculations.salt_optimization import (
    SaltOptimizationError,
    _fit_salt_doses,
    suggest_mineralization,
)
from custom_components.brewery.domain.quantities import Volume
from custom_components.brewery.models.generated.ions import Ions
from custom_components.brewery.models.generated.salts import SaltCatalog

_CHLORIDE = "calcium_chloride_dihydrate"
_GYPSUM = "calcium_sulfate_dihydrate"
_CHALK = "calcium_carbonate"
_FORMS = (_GYPSUM, _CHLORIDE, "calcium_chloride_anhydrous")


class SaltOptimizationTest(unittest.TestCase):
    catalog: ClassVar[SaltCatalog]

    @classmethod
    def setUpClass(cls) -> None:
        path = Path("custom_components/brewery/data/salts.json")
        cls.catalog = json.loads(path.read_text(encoding="utf-8"))

    def test_continuous_objective_matches_scipy_nnls(self) -> None:
        cases: tuple[tuple[str, Ions], ...] = (
            (
                "full with unsupported ions",
                {
                    "calcium": 50,
                    "magnesium": 10,
                    "sodium": 20,
                    "chloride": 45,
                    "sulfate": 70,
                    "bicarbonate": 15,
                },
            ),
            ("partial and rank deficient", {"calcium": 50}),
            (
                "conflicting explicit zero",
                {"calcium": 50, "chloride": 100, "sulfate": 0},
            ),
            ("all zero", {"calcium": 0, "chloride": 0, "sulfate": 0}),
            ("below weight floor", {"calcium": 3, "chloride": 1}),
        )
        contributions: dict[str, Ions] = {
            _CHLORIDE: {"calcium": 272.6, "chloride": 482.3},
            _GYPSUM: {"calcium": 232.8, "sulfate": 557.9},
        }
        for scenario, targets in cases:
            with self.subTest(scenario=scenario):
                doses = _fit_salt_doses(targets, _FORMS, self.catalog)
                self.assertLessEqual(doses.keys(), contributions.keys())
                target = np.array(list(targets.values()))
                scale = np.maximum(target, 10)
                matrix = (
                    np.array(
                        [
                            [values.get(ion, 0) for values in contributions.values()]
                            for ion in targets
                        ]
                    )
                    / scale[:, None]
                )
                normalized_target = target / scale
                _, reference_residual = nnls(matrix, normalized_target)
                vector = np.array([doses.get(name, 0) for name in contributions])
                self.assertTrue(np.all(np.isfinite(vector) & (vector >= 0)))
                residual = matrix @ vector - normalized_target
                self.assertAlmostEqual(
                    float(residual @ residual), reference_residual**2, places=9
                )

    def test_each_profile_uses_its_own_rounded_masses(self) -> None:
        mash, sparge = suggest_mineralization(
            Volume({"value": 20, "unit": "l"}),
            Volume({"value": 9, "unit": "l"}),
            {"calcium": 20},
            (_CHLORIDE,),
            self.catalog,
        )
        assert mash is not None
        assert sparge is not None
        self.assertEqual(mash.masses_g, {_CHLORIDE: 1.47})
        self.assertEqual(sparge.masses_g, {_CHLORIDE: 0.66})
        self.assertAlmostEqual(mash.concentrations_mg_l["calcium"], 20.0361)
        self.assertAlmostEqual(sparge.deviations_mg_l["calcium"], -0.0093333333)
        self.assertAlmostEqual(sparge.concentrations_mg_l["chloride"], 35.3686666667)

    def test_zero_volume_and_no_usable_forms(self) -> None:
        mash, sparge = suggest_mineralization(
            Volume({"value": 20, "unit": "l"}),
            Volume({"value": 0, "unit": "l"}),
            {"calcium": 50},
            (_CHALK, "sodium_chloride"),
            self.catalog,
        )
        assert mash is not None
        self.assertEqual(mash.masses_g, {})
        self.assertEqual(mash.deviations_mg_l, {"calcium": -50})
        self.assertIsNone(sparge)

    def test_empty_targets_are_unavailable(self) -> None:
        with self.assertRaisesRegex(ValueError, "At least one ion target is required"):
            _fit_salt_doses({}, _FORMS, self.catalog)

    def test_rejects_unsuccessful_or_inaccurate_solver_result(self) -> None:
        for status, message in ((-4, "status -4"), (1, "did not minimize")):
            with (
                self.subTest(status=status),
                patch("daqp.solve", return_value=(np.array([0.0]), 0, status, {})),
                self.assertRaisesRegex(SaltOptimizationError, message),
            ):
                _fit_salt_doses({"calcium": 50}, (_CHLORIDE,), self.catalog)
