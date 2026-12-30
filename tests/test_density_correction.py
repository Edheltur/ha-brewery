"""Numerical reference cases for the 20 °C wort balance."""

import unittest
from math import nextafter

from custom_components.brewery.domain.density import extract_from_sg
from custom_components.brewery.domain.density_correction import (
    boil_down_volume,
    close_to_target,
    density_correction,
)
from custom_components.brewery.domain.tempered_volumes import WATER_DENSITY_AT_20_C


class DensityCorrectionTest(unittest.TestCase):
    def test_reference_balance(self):
        for volume, source, target, fraction, dose, final in (
            (20, 1.05012, 1.050, 0, 0.0482902103513, 20.048276390811),
            (20, 1.05013, 1.050, 0, 0.0523144478345, 20.052299474128),
            (2, 1.090, 1.089, 0, 0.0226785344232, 2.022661647772),
            (20, 1.090, 1.120, 0.82, 2.619637274241, 21.807394869491),
        ):
            with self.subTest(source=source, target=target):
                result = density_correction(
                    volume, source, target, extract_fraction=fraction
                )
                assert result is not None
                actual_dose = (
                    result.added_kg
                    if fraction
                    else result.added_kg / WATER_DENSITY_AT_20_C
                )
                self.assertAlmostEqual(actual_dose, dose, delta=1e-9)
                self.assertAlmostEqual(result.final_volume_l, final, delta=1e-9)

    def test_supported_gravity_endpoints_and_nonfinite_inputs(self):
        for source, target, fraction in ((1.150, 1.010, 0), (1.010, 1.150, 0.82)):
            self.assertIsNotNone(
                density_correction(20, source, target, extract_fraction=fraction)
            )
        for volume, source, target in (
            (20, 1.15, nextafter(1.010, 0)),
            (20, nextafter(1.150, 2), 1.010),
            (float("inf"), 1.15, 1.01),
            (20, float("nan"), 1.01),
            (0, 1.15, 1.01),
            (20, 1.05, 1.05),
            (20, 1.04, 1.05),
        ):
            self.assertIsNone(
                density_correction(volume, source, target, extract_fraction=0)
            )

    def test_exact_close_boundary_in_both_directions(self):
        for source, target in ((1.090, 1.089), (1.089, 1.090), (1.050, 1.051)):
            self.assertTrue(close_to_target(source, target))
        for source, target in (
            (1.09, nextafter(1.089, 0)),
            (1.089, nextafter(1.09, 2)),
        ):
            self.assertFalse(close_to_target(source, target))

    def test_raise_requires_known_extractability_above_target_concentration(self):
        target_fraction = extract_from_sg(1.12) / 100
        for fraction in (float("nan"), 1.01, target_fraction, target_fraction - 0.001):
            self.assertIsNone(
                density_correction(20, 1.09, 1.12, extract_fraction=fraction)
            )
        result = density_correction(
            20, 1.09, 1.12, extract_fraction=target_fraction + 0.001
        )
        assert result is not None
        self.assertAlmostEqual(result.added_kg, 1412.990525416736, delta=1e-9)

    def test_boil_down_preserves_extract_mass(self):
        for sg, target in ((1.010, 1.150), (1.055, 1.072)):
            with self.subTest(sg=sg, target=target):
                result = boil_down_volume(32.6, sg, target)
                assert result is not None
                self.assertLess(result, 32.6)
                self.assertAlmostEqual(
                    result * target * extract_from_sg(target),
                    32.6 * sg * extract_from_sg(sg),
                )

    def test_boil_down_rejects_bad_inputs(self):
        for volume, sg, target in (
            (32.6, nextafter(1.010, 0), 1.072),
            (32.6, 1.055, nextafter(1.150, 2)),
            (32.6, 1.072, 1.072),
            (32.6, 1.08, 1.072),
            (0, 1.055, 1.072),
            (float("nan"), 1.055, 1.072),
            (float("inf"), 1.055, 1.072),
        ):
            with self.subTest(volume=volume, sg=sg, target=target):
                self.assertIsNone(boil_down_volume(volume, sg, target))
