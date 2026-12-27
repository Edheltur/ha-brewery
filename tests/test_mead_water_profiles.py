"""Verify the bundled mead profiles against the production weighing model."""

import unittest

from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.mineralization import (
    POTASSIUM_BICARBONATE,
    calculate_mineralization_plan,
)
from custom_components.brewery.domain.calculations.salt_optimization import (
    suggest_mineralization,
)
from custom_components.brewery.domain.quantities import Volume
from scripts.catalog_validation.schemas import DATA

_VOLUME_ZERO = Volume({"value": 0, "unit": "l"})
_OTHER_SALTS = (
    "calcium_sulfate_dihydrate",
    "magnesium_sulfate_heptahydrate",
    "sodium_bicarbonate",
    "sodium_chloride",
    POTASSIUM_BICARBONATE,
)


class MeadWaterProfilesTest(unittest.TestCase):
    def setUp(self) -> None:
        loader = DocumentLoader()
        self.salts = loader.salts((DATA / "salts.json").read_text())
        self.profiles = loader.water_profiles(
            (DATA / "mead_water_profiles.json").read_text()
        )

    def test_matrix_is_reachable_and_charge_balanced_after_weighing(self) -> None:
        equivalents = (20.039, 12.153, 22.990, -35.453, -48.03, -61.016, 39.098)
        for profile in self.profiles["profiles"]:
            targets = profile["ions"]["values"]
            self.assertLess(
                abs(
                    sum(
                        x / e
                        for x, e in zip(targets.values(), equivalents, strict=True)
                    )
                ),
                0.019,
            )
            for form in ("calcium_chloride_dihydrate", "calcium_chloride_anhydrous"):
                for liters in (2, 10, 25):
                    with self.subTest(
                        profile=profile["name"], form=form, liters=liters
                    ):
                        vessel = suggest_mineralization(
                            Volume({"value": liters, "unit": "l"}),
                            _VOLUME_ZERO,
                            targets,
                            (form, *_OTHER_SALTS),
                            self.salts,
                        ).mash
                        assert vessel is not None
                        self.assertLessEqual(
                            max(map(abs, vessel.deviations_mg_l.values())), 0.439
                        )
                        self.assertLess(
                            abs(
                                sum(
                                    x / e
                                    for x, e in zip(
                                        vessel.concentrations_mg_l.values(),
                                        equivalents,
                                        strict=True,
                                    )
                                )
                            ),
                            0.00009,
                        )

    def test_potassium_goal_gates_salt_and_keeps_reserve_in_second_vessel(self) -> None:
        mash = Volume({"value": 2.5, "unit": "l"})
        reserve = Volume({"value": 3.5, "unit": "l"})
        doses = {POTASSIUM_BICARBONATE: 0.05}
        with self.assertRaises(ValueError):
            calculate_mineralization_plan(mash, _VOLUME_ZERO, doses, self.salts)
        legacy = suggest_mineralization(
            mash, _VOLUME_ZERO, {"bicarbonate": 37}, _OTHER_SALTS, self.salts
        )
        self.assertNotIn(POTASSIUM_BICARBONATE, legacy.doses_g_l)
        assert legacy.mash is not None
        self.assertNotIn("potassium", legacy.mash.concentrations_mg_l)
        plan = calculate_mineralization_plan(
            mash,
            _VOLUME_ZERO,
            doses,
            self.salts,
            {"potassium": 0},
            sparge_reserve_volume=reserve,
        )
        assert plan.mash is not None
        assert plan.sparge is not None
        self.assertEqual(plan.mash.masses_g, {POTASSIUM_BICARBONATE: 0.13})
        self.assertEqual(plan.sparge.masses_g, {POTASSIUM_BICARBONATE: 0.18})
        self.assertAlmostEqual(
            plan.mash.deviations_mg_l["potassium"], 390.5 * 0.13 / 2.5
        )
