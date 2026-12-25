"""Catalog composition keeps source identities and derives only valid doses."""

import unittest

from custom_components.brewery.domain.calculations.recipe_composition import (
    recipe_composition,
)


class RecipeCompositionTest(unittest.TestCase):
    def test_normalizes_independent_dimensions_with_source_order(self):
        for factor in (1, 2):
            with self.subTest(factor=factor):
                recipe = {
                    "batch_size": {"value": 30 * factor, "unit": "l"},
                    "ingredients": {
                        "fermentable_additions": [
                            {
                                "type": "grain",
                                "amount": {"value": value * factor, "unit": unit},
                            }
                            for value, unit in [
                                (5.6, "kg"),
                                (560, "g"),
                                (800, "g"),
                                (400, "g"),
                                (640, "g"),
                            ]
                        ]
                        + [
                            {
                                "type": "sugar",
                                "amount": {"value": 560 * factor, "unit": "g"},
                            }
                        ],
                        "hop_additions": [
                            {"amount": {"value": 29.5 * factor, "unit": "g"}}
                        ],
                        "culture_additions": [
                            {"amount": {"value": 23 * factor, "unit": "g"}},
                            {"amount": {"value": 1, "unit": "pkg"}},
                        ],
                        "miscellaneous_additions": [
                            {"amount": {"value": factor, "unit": "tsp"}},
                            {"amount": {"value": 0, "unit": "ml"}},
                            {"amount": {"value": 3 * factor, "unit": "each"}},
                            {"amount": {"value": 3, "unit": "dimensionless"}},
                            {
                                "type": "water agent",
                                "amount": {"value": 3, "unit": "g"},
                            },
                            {},
                        ],
                    },
                }
                composition = recipe_composition(recipe)
                doses = composition.doses
                self.assertEqual(len(doses), 11)
                for dose, expected in zip(doses[:5], [70, 7, 10, 5, 8], strict=True):
                    self.assertAlmostEqual(dose.value, expected)
                    self.assertEqual(dose.unit, "%")
                for dose, expected in zip(
                    doses[5:],
                    [560 / 30, 29.5 / 30, 23 / 30, 4.92892159375 / 30, 0, 0.1],
                    strict=True,
                ):
                    self.assertAlmostEqual(dose.value, expected)
                self.assertEqual([dose.index for dose in doses[-3:]], [0, 1, 2])
                self.assertEqual(
                    [dose.unit for dose in doses[-3:]], ["ml/l", "ml/l", "each/l"]
                )

    def test_invalid_denominators_are_independent(self):
        recipe = {
            "batch_size": {"value": 0, "unit": "l"},
            "ingredients": {
                "fermentable_additions": [
                    {"type": "grain", "amount": {"value": 2, "unit": "kg"}},
                    {"type": "grain", "amount": {"value": 1, "unit": "l"}},
                ],
                "hop_additions": [{"amount": {"value": 0, "unit": "g"}}],
            },
        }
        composition = recipe_composition(recipe)
        self.assertEqual(composition.invalid_grain, {1})
        self.assertTrue(composition.invalid_batch_volume)
        self.assertEqual(composition.doses, [])
        recipe["ingredients"]["fermentable_additions"] = [
            {"type": "grain", "amount": {"value": 0, "unit": "kg"}}
        ]
        self.assertTrue(recipe_composition(recipe).invalid_grain_total)
        recipe["ingredients"]["fermentable_additions"] = []
        self.assertFalse(recipe_composition(recipe).invalid_grain_total)

    def test_quantity_units_use_their_own_dimension(self):
        from custom_components.brewery.domain.quantities import Mass, Volume

        quantities = [
            (Mass, "g", "g/l", ("mg", "g", "kg", "lb", "oz")),
            (
                Volume,
                "ml",
                "ml/l",
                (
                    "l",
                    "ml",
                    "tsp",
                    "tbsp",
                    "floz",
                    "cup",
                    "pt",
                    "qt",
                    "gal",
                    "bbl",
                    "ifloz",
                    "ipt",
                    "iqt",
                    "igal",
                    "ibbl",
                ),
            ),
        ]
        for quantity, base, expected_unit, units in quantities:
            for unit in units:
                with self.subTest(unit=unit):
                    amount = {"value": 2, "unit": unit}
                    recipe = {
                        "batch_size": {"value": 5, "unit": "gal"},
                        "ingredients": {
                            "fermentable_additions": [],
                            "miscellaneous_additions": [{"amount": amount}],
                        },
                    }
                    (dose,) = recipe_composition(recipe).doses
                    self.assertEqual(dose.unit, expected_unit)
                    liters = Volume(recipe["batch_size"]).magnitude_in("l")
                    self.assertAlmostEqual(
                        dose.value, quantity(amount).magnitude_in(base) / liters
                    )

    def test_unknown_and_invalid_doses_do_not_replace_source_values(self):
        recipe = {
            "batch_size": {"value": 500, "unit": "l"},
            "ingredients": {
                "fermentable_additions": [
                    {"type": "grain", "amount": {"value": 2, "unit": "kg"}},
                    {"type": "grain", "amount": {"value": -1, "unit": "g"}},
                ],
                "miscellaneous_additions": [
                    {"amount": {"value": -3, "unit": "unit"}},
                    {"amount": {"value": float("inf"), "unit": "each"}},
                    {"amount": {"value": 2, "unit": "1"}},
                    {"amount": {"value": 1, "unit": "ml"}},
                    {"amount": {"value": 1, "unit": "unit"}},
                ],
            },
        }
        composition = recipe_composition(recipe)
        self.assertEqual(composition.invalid_grain, {1})
        self.assertEqual(
            [(dose.index, dose.unit, dose.value) for dose in composition.doses],
            [(3, "ml/l", 0.002), (4, "each/l", 0.002)],
        )
