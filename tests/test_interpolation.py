"""Check the shared interpolation used for physical correction tables."""

import unittest

from custom_components.brewery.domain.interpolation import bilinear, linear


class InterpolationTest(unittest.TestCase):
    def test_linear_uses_local_interval(self) -> None:
        for point, expected in ((2, 4), (5, 10), (6.5, 16), (8, 22)):
            with self.subTest(point=point):
                self.assertEqual(linear((2, 5, 8), (4, 10, 22), point), expected)

    def test_bilinear_interpolates_both_axes(self) -> None:
        x = (1, 3, 10)
        y = (2, 6, 9)
        rows = ((0, 4, 8), (10, 18, 30), (20, 40, 50))
        self.assertEqual(bilinear(x, y, rows, 2, 4), 8)
        self.assertEqual(bilinear(x, y, rows, 10, 9), 50)

    def test_bilinear_with_single_node_axis(self) -> None:
        self.assertEqual(bilinear((1,), (2, 6), ((0, 6),), 1, 4), 3)
        self.assertEqual(bilinear((1, 3), (2,), ((0,), (6,)), 2, 2), 3)

    def test_linear_rejects_invalid_input(self) -> None:
        for axis, values, point in (
            ((), (), 1),
            ((1, 1), (2, 3), 1),
            ((1, float("inf")), (2, 3), 1),
            ((1, 3), (2,), 1),
            ((1, 3), (2, float("nan")), 1),
            ((1, 3), (2, 3), float("nan")),
            ((1, 3), (2, 3), 0),
            ((1, 3), (2, 3), 4),
        ):
            with (
                self.subTest(axis=axis, values=values, point=point),
                self.assertRaises(ValueError),
            ):
                linear(axis, values, point)

    def test_bilinear_rejects_invalid_grid(self) -> None:
        with self.assertRaisesRegex(ValueError, "grid node"):
            bilinear((1, 2), (1, 2), ((0, 1), (2,)), 1, 1)
