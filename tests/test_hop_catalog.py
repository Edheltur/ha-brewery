"""Check normalization boundaries and the selected shipped identity records."""

import json
import unittest

from scripts.catalog_validation.schemas import DATA
from scripts.import_hops import measurement, storage


class HopCatalogTests(unittest.TestCase):
    """Exercise distinctions that matter for later calculation and matching."""

    def test_measurement_distinguishes_unknown_zero_and_range(self):
        self.assertEqual(measurement({"min": None, "max": None}), {"kind": "unknown"})
        self.assertEqual(
            measurement({"min": 0, "max": 0}), {"kind": "point", "value": 0}
        )
        self.assertEqual(
            measurement({"min": 1.25, "max": 2}),
            {"kind": "range", "min": 1.25, "max": 2},
        )
        for lower, upper in [(2, 1), (False, 1), (None, 1), (1, 101)]:
            with self.subTest(lower=lower, upper=upper), self.assertRaises(ValueError):
                measurement({"min": lower, "max": upper})

    def test_storage_converts_only_explicit_alpha_retention(self):
        for text in (
            None,
            "Bonne stabilité",
            "Bon (HSI ~0,26)",
            ("Conserve 60 % de ses acides alpha et bêta après 6 mois à 20 °C"),
        ):
            with self.subTest(text=text):
                self.assertEqual(
                    storage(text),
                    {
                        "text": text,
                        "loss_pct": {"kind": "unknown"},
                        "applicability": "unknown",
                    },
                )
        text = "Conserve 70,5 à 85\u00a0% de ses acides alpha après 6 mois à 20\u00a0°C"
        self.assertEqual(
            storage(text),
            {
                "text": text,
                "loss_pct": {"kind": "range", "min": 15, "max": 29.5},
                "applicability": "approximate",
            },
        )
        result = storage("Conserve 0 % de ses acides alpha après 6 mois à 20 °C")
        self.assertEqual(result["loss_pct"], {"kind": "point", "value": 100})
        self.assertEqual(result["applicability"], "outside_model")

    def test_packaged_identity_retains_source_codes_and_regions(self):
        catalog = json.loads((DATA / "hops.json").read_bytes())
        cards = {card["slug"]: card for card in catalog["cards"]}
        self.assertEqual(len(cards), len(catalog["cards"]))
        expected = {
            "northern-brewer",
            "northern-brewer-gr",
            "northern-brewer-uk",
            "northern-brewer-usa",
        }
        self.assertEqual(
            expected,
            {
                slug
                for slug, card in cards.items()
                if card["identity"]["source_code"] == "NBR"
            },
        )
        for slug in expected:
            self.assertTrue(cards[slug]["identity"]["warnings"])
        self.assertNotEqual(
            cards["northern-brewer-uk"]["storage"],
            cards["northern-brewer-usa"]["storage"],
        )
        surge = cards["terrasurge"]["identity"]
        self.assertIsNone(surge["source_code"])
        self.assertEqual(surge["ihgc_2026_code"], "TSU")
        self.assertEqual(surge["aliases"], ["HBC 1325"])
        pahto = cards["pahto"]["identity"]
        self.assertEqual(pahto["source_code"], "682")
        self.assertIsNone(pahto["ihgc_2026_code"])
        self.assertNotIn("terraflux", cards)
