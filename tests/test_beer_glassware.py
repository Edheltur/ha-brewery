import json
import re
import unittest

from custom_components.brewery.documents.schema_loader import DocumentLoader
from scripts.catalog_validation.schemas import DATA, read_json


class BeerGlasswareTest(unittest.TestCase):
    def test_requires_exact_canonical_coverage_edition_and_valid_identifiers(self):
        loader = DocumentLoader()
        bjcp = loader.bjcp((DATA / "bjcp-2021.json").read_text(encoding="utf-8"))
        path = DATA / "beer-glassware.json"
        catalog = read_json(path)
        keys = {
            f"{style['code']}:{style['name']}"
            for group in bjcp["categories"]
            for style in group["styles"]
        }
        self.assertEqual(
            loader.beer_glassware(path.read_text(encoding="utf-8"), bjcp),
            catalog["styles"],
        )
        self.assertEqual(catalog["styles"].keys(), keys)

        # A valid recommendation may be reused for any number of styles.
        styles = dict.fromkeys(sorted(keys), "pint")
        self.assertEqual(
            loader.beer_glassware(json.dumps({**catalog, "styles": styles}), bjcp),
            styles,
        )

        key = next(iter(styles))
        unknown = "not a canonical style"
        for invalid, error in (
            ({**catalog, "edition": bjcp["edition"] - 1}, "edition does not match"),
            (
                {**catalog, "styles": {k: v for k, v in styles.items() if k != key}},
                rf"missing \[{re.escape(repr(key))}\], unexpected \[\]",
            ),
            (
                {**catalog, "styles": {**styles, unknown: "pint"}},
                rf"missing \[\], unexpected \[{unknown!r}\]",
            ),
            (
                {**catalog, "styles": {**styles, key: "invalid_glass_id"}},
                "invalid_glass_id",
            ),
        ):
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                loader.beer_glassware(json.dumps(invalid), bjcp)

        # Emit a pair twice before JSON decoding can collapse the duplicate.
        pairs = ", ".join(
            f"{json.dumps(style)}: {json.dumps(glass)}"
            for style, glass in [*styles.items(), (key, "pint")]
        )
        duplicate = f'{{"edition": {catalog["edition"]}, "styles": {{{pairs}}}}}'
        with self.assertRaisesRegex(ValueError, "duplicate JSON key"):
            loader.beer_glassware(duplicate, bjcp)
