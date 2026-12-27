import json
from unittest import TestCase

from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.recipe_style import (
    recipe_style_ranges,
    resolve_bjcp_style,
)
from scripts.catalog_validation import check_mead_catalog
from scripts.catalog_validation.schemas import SCHEMAS


class RecipeStyleTest(TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = DocumentLoader()
        cls.catalog = cls.loader.bjcp(
            (SCHEMAS.parent / "data" / "bjcp-2021.json").read_text(encoding="utf-8")
        )
        cls.example = json.loads((SCHEMAS / "recipe.json").read_text(encoding="utf-8"))[
            "examples"
        ][0]

    def _ranges(
        self,
        *,
        code: str = "1A",
        name: str = "American Light Lager",
        guide: str = "BJCP 2021",
        **fields: object,
    ):
        recipe = self.loader.recipe(
            json.dumps(
                {
                    **self.example,
                    "beerjson": {
                        **self.example["beerjson"],
                        "style": {
                            "name": name,
                            "category": "Beer",
                            "category_number": int(code[:-1]),
                            "style_letter": code[-1],
                            "style_guide": guide,
                            "type": "beer",
                        },
                        **fields,
                    },
                }
            )
        )
        beerjson = recipe["beerjson"]
        match, _ = resolve_bjcp_style(self.catalog, beerjson["style"])
        return {
            result.metric: result for result in recipe_style_ranges(beerjson, match)
        }

    def test_native_boundaries_and_targets(self) -> None:
        ranges = self._ranges(
            original_gravity={"value": 1.04, "unit": "sg"},
            final_gravity={"value": 0.997, "unit": "sg"},
            ibu_estimate={"value": {"value": 12, "unit": "IBUs"}},
            alcohol_by_volume={"value": 4.21, "unit": "%"},
        )
        self.assertEqual(
            {key: (r.minimum, r.maximum, r.outside) for key, r in ranges.items()},
            {
                "original_gravity": (1.028, 1.04, False),
                "final_gravity": (0.998, 1.008, True),
                "ibu": (8, 12, False),
                "alcohol_by_volume": (2.8, 4.2, True),
            },
        )

    def test_converted_boundaries(self) -> None:
        for unit, expected in (
            ("plato", 9.993534208),
            ("brix", 9.993534208),
            ("EBC", 5.91),
        ):
            field = (
                "original_gravity" if unit in ("plato", "brix") else "color_estimate"
            )
            metric = "original_gravity" if field == "original_gravity" else "color"
            with self.subTest(unit=unit):
                interval = self._ranges(**{field: {"value": 0, "unit": unit}})[metric]
                self.assertAlmostEqual(interval.maximum, expected, places=5)
                for offset, outside in ((5e-11, False), (0.00001, True)):
                    result = self._ranges(
                        **{field: {"value": interval.maximum + offset, "unit": unit}}
                    )[metric]
                    self.assertIs(result.outside, outside)

    def test_lovibond_target_has_no_bjcp_range(self) -> None:
        ranges = self._ranges(
            color_estimate={"value": 5, "unit": "Lovi"},
            original_gravity={"value": 1.04, "unit": "sg"},
        )
        self.assertNotIn("color", ranges)
        self.assertIn("original_gravity", ranges)

    def test_style_matching_and_color_variants(self) -> None:
        for code, name, guide, expected in (
            ("21B", "Specialty IPA: Black IPA", "BJCP", (25, 40, True)),
            ("21B", "Specialty IPA", "BJCP 2021", None),
            ("25B", "Saison", "BJCP 2021", None),
            ("1A", "American Light Lager", "BJCP 2015", None),
            ("1A", "American Light Lager", "Brewers Association 2021", None),
            ("23F", "Fruit Lambic", "BJCP 2021", (3, 7, False)),
        ):
            with self.subTest(code=code, name=name, guide=guide):
                interval = self._ranges(
                    code=code,
                    name=name,
                    guide=guide,
                    color_estimate={"value": 10, "unit": "SRM"},
                ).get("color")
                self.assertEqual(
                    (interval.minimum, interval.maximum, interval.outside)
                    if interval
                    else None,
                    expected,
                )


class MeadRecipeStyleTest(TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        loader = DocumentLoader()
        cls.mead = loader.bjcp(
            (SCHEMAS.parent / "data" / "bjcp-mead-2026.json").read_text(
                encoding="utf-8"
            )
        )
        cls.beer = loader.bjcp(
            (SCHEMAS.parent / "data" / "bjcp-2021.json").read_text(encoding="utf-8")
        )

    def test_mead_identity(self) -> None:
        for name in ("Dry Mead", "Сухая медовуха"):
            match, code = resolve_bjcp_style(
                self.mead,
                {"name": name, "style_guide": "BJCP Mead 2026"},
                family="mead",
            )
            self.assertEqual(code, "M1A")
            assert match is not None
            self.assertEqual(match["ranges"], {"fg": {"min": 0.99, "max": 1.01}})
        identity = {
            "name": "Custom",
            "style_guide": "BJCP 2026",
            "category_number": 2,
            "style_letter": "A",
        }
        self.assertEqual(
            resolve_bjcp_style(self.mead, identity, family="mead")[1], "M2A"
        )
        self.assertEqual(
            resolve_bjcp_style(self.beer, identity, family="mead"), (None, None)
        )
        self.assertEqual(resolve_bjcp_style(self.mead, identity), (None, None))
        for guide in ("BJCP Mead 2015", "BJCP Mead", "BJCP Beer 2026"):
            self.assertEqual(
                resolve_bjcp_style(
                    self.mead, {**identity, "style_guide": guide}, family="mead"
                ),
                (None, None),
            )
        self.assertEqual(
            resolve_bjcp_style(
                self.mead, {**identity, "style_letter": "Z"}, family="mead"
            ),
            (None, None),
        )

    def test_specialty_codes_are_edition_bound(self) -> None:
        for letter, old_name, new_name in (
            ("B", "Historical Mead", "Bochet"),
            ("C", "Experimental Mead", "Polish Mead"),
        ):
            with self.subTest(letter=letter):
                identity = {"category_number": 4, "style_letter": letter}
                self.assertEqual(
                    resolve_bjcp_style(
                        self.mead,
                        {**identity, "name": old_name, "style_guide": "BJCP Mead 2015"},
                        family="mead",
                    ),
                    (None, None),
                )
                match, code = resolve_bjcp_style(
                    self.mead,
                    {**identity, "name": "", "style_guide": "BJCP Mead 2026"},
                    family="mead",
                )
                assert match is not None
                self.assertEqual((code, match["name"]), (f"M4{letter}", new_name))
                self.assertEqual(match["ranges"], {})
                if letter == "C":
                    self.assertEqual(
                        match["varieties"]["Czwórniak"]["og_without_fruit"], 1.090
                    )

    def test_inverted_strength_interval_fails_catalog_validation(self) -> None:
        inverted = {
            **self.mead,
            "strength_abv": {"hydromel": {"min": 7.5, "max": 3.5}},
        }
        self.assertEqual(
            list(check_mead_catalog(inverted)),
            ["bjcp-mead-2026.json: strength_abv.hydromel: min exceeds max"],
        )
