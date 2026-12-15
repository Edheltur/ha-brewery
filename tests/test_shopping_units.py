"""Verify the frontend's conversion data against the locked backend quantities."""

import json
import unittest

from scripts.generate_shopping_units import OUTPUT, shopping_units


class ShoppingUnitsTest(unittest.TestCase):
    def test_committed_factors_match_backend(self) -> None:
        self.assertEqual(
            json.loads(OUTPUT.read_text(encoding="utf-8")), shopping_units()
        )
