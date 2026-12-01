"""Regression tests for data-indexed localization keys."""

import unittest
from copy import deepcopy

from scripts.validate_catalogs import (
    DATA,
    bjcp_locale_keys,
    check_locale_links,
    process_locale_keys,
    read_json,
)


class LocaleLinksTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.catalogs = {
            filename: read_json(DATA / filename)
            for filename in (
                "salts.json",
                "water_profiles.json",
                "process.json",
                "bjcp-2021.json",
            )
        }

    def setUp(self) -> None:
        stages, common, hints = process_locale_keys((self.catalogs["process.json"],))
        self.locale = {
            "salts": {
                entry["name"]: {"title": "test"}
                for entry in self.catalogs["salts.json"]["salts"]
            },
            "water_profiles": {
                entry["name"]: {"title": "test"}
                for entry in self.catalogs["water_profiles.json"]["profiles"]
            },
            "process": {
                "stages": {
                    stage: {
                        "title": "test",
                        "commands": {name: {"title": "test"} for name in commands},
                    }
                    for stage, commands in stages.items()
                },
                "common_commands": {name: {"title": "test"} for name in common},
                "hints": dict.fromkeys(hints, "test"),
            },
        }

    def errors(self, language="en", **kwargs):
        return list(check_locale_links(self.catalogs, self.locale, language, **kwargs))

    def test_complete_live_keys(self) -> None:
        self.assertEqual(self.errors(), [])

    def test_missing_and_unknown_salt(self) -> None:
        del self.locale["salts"]["calcium_carbonate"]
        self.locale["salts"]["unknown"] = {"title": "test"}
        self.assertEqual(
            self.errors(),
            [
                "data/locales/en.json.salts: missing key 'calcium_carbonate'",
                "data/locales/en.json.salts: unexpected key 'unknown'",
            ],
        )

    def test_new_salt_requires_translation(self) -> None:
        catalogs = deepcopy(self.catalogs)
        catalogs["salts.json"]["salts"].append({"name": "new_salt"})
        self.assertEqual(
            list(check_locale_links(catalogs, self.locale, "en")),
            ["data/locales/en.json.salts: missing key 'new_salt'"],
        )

    def test_missing_profile(self) -> None:
        del self.locale["water_profiles"]["balanced_amber"]
        self.assertIn("missing key 'balanced_amber'", self.errors()[0])

    def test_common_command_is_not_local(self) -> None:
        self.locale["process"]["stages"]["preparation"]["commands"]["cancel_brew"] = {
            "title": "test"
        }
        self.assertIn("unexpected key 'cancel_brew'", self.errors()[0])

    def test_missing_local_command(self) -> None:
        del self.locale["process"]["stages"]["preparation"]["commands"]["weigh_grain"]
        self.assertIn("missing key 'weigh_grain'", self.errors()[0])

    def test_missing_hint(self) -> None:
        del self.locale["process"]["hints"]["salt_amount"]
        self.assertIn("missing key 'salt_amount'", self.errors()[0])

    def test_historical_command_is_required(self) -> None:
        history = {
            "stages": [
                {"name": "preparation", "commands": [{"name": "historical_command"}]}
            ]
        }
        self.assertIn(
            "missing key 'historical_command'",
            self.errors(historical_processes=(history,))[0],
        )
        self.locale["process"]["stages"]["preparation"]["commands"][
            "historical_command"
        ] = {"title": "test"}
        self.assertEqual(self.errors(historical_processes=(history,)), [])
        self.assertIn("unexpected key 'historical_command'", self.errors()[0])

    def test_bjcp_language_exception(self) -> None:
        self.assertIn("missing BJCP translations", self.errors("ru")[0])
        styles, _ = bjcp_locale_keys(self.catalogs["bjcp-2021.json"])
        self.locale["bjcp"] = {
            "styles": {
                "2021": {
                    code: {name: {"title": "test"} for name in names}
                    for code, names in styles.items()
                }
            }
        }
        self.assertEqual(self.errors("ru"), [])
        self.assertIn("English originals must not be duplicated", self.errors()[0])
        variants = self.locale["bjcp"]["styles"]["2021"]["21b"]
        name = next(iter(variants))
        del variants[name]
        self.assertIn(f"missing key {name!r}", self.errors("ru")[0])

    def test_bjcp_normalization_collision(self) -> None:
        bjcp = {
            "categories": [
                {
                    "code": "1",
                    "styles": [
                        {"code": "1A", "name": "Test A"},
                        {"code": "1A", "name": "Test-A"},
                    ],
                }
            ]
        }
        with self.assertRaisesRegex(ValueError, "style key collision"):
            bjcp_locale_keys(bjcp)
