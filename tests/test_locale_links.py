"""Regression tests for data-indexed localization keys."""

import json
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

from scripts.catalog_validation.locales import (
    bjcp_locale_keys,
    check_locale_links,
    check_locales,
    process_locale_keys,
)
from scripts.catalog_validation.schemas import DATA, load_validators, read_json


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


class LocaleCatalogTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.package = Path(temporary.name)
        self.directory = self.package / "data" / "locales"
        self.directory.mkdir(parents=True)
        self.validator = load_validators()["locale.json"]
        self.catalogs = {
            "process.json": {"stages": [{"name": "prepare"}]},
            "salts.json": {"salts": [{"name": "test_salt"}]},
            "water_profiles.json": {"profiles": [{"name": "test_profile"}]},
            "bjcp-2021.json": {
                "edition": 2021,
                "categories": [
                    {
                        "code": "1",
                        "styles": [
                            {"code": "1A", "name": "Light Lager"},
                            {"code": "1B", "name": "Lager"},
                        ],
                    }
                ],
            },
        }
        fixture = Path(__file__).parent / "fixtures" / "locale.json"
        self.en = json.loads(fixture.read_text(encoding="utf-8"))
        self.ru = deepcopy(self.en)
        self.ru["bjcp"] = {
            "styles": {
                "2021": {
                    "1a": {"light_lager": {"title": "test"}},
                    "1b": {"lager": {"title": "test"}},
                }
            }
        }
        self.write("ru", self.ru)
        self.write("en", self.en)

    def write(self, language, catalog):
        (self.directory / f"{language}.json").write_text(
            json.dumps(catalog), encoding="utf-8"
        )

    def errors(self, *, allow_partial=False):
        return list(
            check_locales(
                self.catalogs, self.validator, self.package, allow_partial=allow_partial
            )
        )

    def initial_locale(self):
        return {
            "ui": {
                "actions": {"refresh": "Refresh"},
                "states": {"loading": "Loading…", "unavailable": "Unavailable"},
                "card": {"title": "Brewery", "recipe_count": "No recipes"},
            }
        }

    def test_initial_catalogs_may_omit_future_sections(self) -> None:
        for language in ("en", "ru"):
            self.write(language, self.initial_locale())
        self.assertEqual(self.errors(allow_partial=True), [])
        self.assertTrue(self.errors())

    def test_initial_catalog_rejects_empty_document(self) -> None:
        self.write("en", {})
        self.assertIn("'ui' is a required property", self.errors(allow_partial=True)[0])

    def test_initial_catalog_rejects_unknown_message(self) -> None:
        locale = self.initial_locale()
        locale["ui"]["actions"]["refersh"] = "Refresh"
        self.write("en", locale)
        self.assertIn("'refersh'", self.errors(allow_partial=True)[0])

    def test_initial_catalog_requires_used_message(self) -> None:
        locale = self.initial_locale()
        del locale["ui"]["states"]["loading"]
        self.write("en", locale)
        self.assertIn(
            "'loading' is a required property", self.errors(allow_partial=True)[0]
        )

    def test_initial_catalog_checks_present_data_sections(self) -> None:
        locale = self.initial_locale()
        locale["salts"] = {"unknown": {"title": "Unknown"}}
        self.write("en", locale)
        self.assertTrue(
            any(
                "unexpected key 'unknown'" in error
                for error in self.errors(allow_partial=True)
            )
        )

    def test_complete_catalogs(self) -> None:
        self.assertEqual(self.errors(), [])

    def test_missing_field_in_both_languages(self) -> None:
        for language, catalog in (("en", self.en), ("ru", self.ru)):
            del catalog["recipe"]["fields"]["culture_additions"]
            self.write(language, catalog)
        errors = self.errors()
        self.assertEqual(len(errors), 2)
        for language in ("en", "ru"):
            self.assertTrue(
                any(
                    f"{language}.json" in e and "culture_additions" in e for e in errors
                )
            )

    def test_extra_language(self) -> None:
        self.write("de", self.en)
        self.assertEqual(self.errors(), [])
        partial = deepcopy(self.ru)
        del partial["bjcp"]["styles"]["2021"]["1a"]
        self.write("de", partial)
        self.assertEqual(self.errors(), [])
        partial["bjcp"]["styles"]["2021"]["1b"]["unknown"] = {"title": "test"}
        self.write("de", partial)
        self.assertIn("unexpected key 'unknown'", self.errors()[0])
        (self.directory / "de.json").write_text("{", encoding="utf-8")
        self.assertIn("de.json", self.errors()[0])

    def test_missing_required_language(self) -> None:
        (self.directory / "ru.json").unlink()
        self.assertIn("ru.json", self.errors()[0])
