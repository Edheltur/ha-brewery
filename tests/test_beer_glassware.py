import json
import unittest

from custom_components.brewery.documents.schema_loader import DocumentLoader
from scripts.catalog_validation.schemas import DATA


class BeerGlasswareTest(unittest.TestCase):
    def test_requires_exact_canonical_coverage_edition_and_valid_identifiers(self):
        loader = DocumentLoader()
        bjcp = loader.bjcp((DATA / "bjcp-2021.json").read_text(encoding="utf-8"))
        text = (DATA / "beer-glassware.json").read_text(encoding="utf-8")
        index = loader.beer_glassware(text, bjcp)
        self.assertEqual(len(set(index.values())), 9)
        self.assertEqual(index["18A:Blonde Ale"], "tulip")
        self.assertEqual(index["21A:American IPA"], "tulip")
        self.assertEqual(index["20C:Imperial Stout"], "snifter")
        for invalid, error in (
            ({"edition": 2015, "styles": index}, "edition"),
            (
                {
                    "edition": 2021,
                    "styles": {k: v for k, v in index.items() if k != "18A:Blonde Ale"},
                },
                "missing",
            ),
            (
                {"edition": 2021, "styles": {**index, "not a style": "pint"}},
                "unexpected",
            ),
            ({"edition": 2021, "styles": {**index, "18A:Blonde Ale": "mug"}}, "mug"),
        ):
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                loader.beer_glassware(json.dumps(invalid), bjcp)
        duplicate = text.replace(
            '"styles": {', '"styles": {"18A:Blonde Ale": "pint",', 1
        )
        with self.assertRaisesRegex(ValueError, "duplicate JSON key"):
            loader.beer_glassware(duplicate, bjcp)
