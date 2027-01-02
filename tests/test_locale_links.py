"""Regression tests for data-indexed localization keys."""

import json
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

from schema_support import stock_validators

from scripts.catalog_validation.locales import (
    bjcp_locale_keys,
    check_locale_links,
    check_locales,
)
from scripts.catalog_validation.schemas import DATA, read_json


class LocaleLinksTest(unittest.TestCase):
    def setUp(self) -> None:
        self.catalogs = {
            "salts.json": {"salts": [{"name": "test_salt"}]},
            "instruments.json": {"profiles": []},
            "water_profiles.json": {"profiles": [{"name": "test_profile"}]},
            "mead_water_profiles.json": {"profiles": [{"name": "test_mead"}]},
            "extract_water_profiles.json": {"profiles": [{"name": "test_extract"}]},
            "processes/brewing/all_grain.json": {
                "stages": [
                    {
                        "name": "prepare",
                        "commands": [
                            {
                                "name": "weigh",
                                "hints": [{"type": "text", "key": "amount"}],
                            },
                        ],
                    },
                ],
                "common_commands": [{"name": "cancel"}],
            },
            "bjcp-2021.json": {
                "edition": 2021,
                "categories": [
                    {
                        "code": "1",
                        "styles": [
                            {"code": "1A", "name": "Light Lager"},
                            {"code": "1A", "name": "Dark Lager"},
                        ],
                    },
                ],
            },
        }
        self.locale = {
            "salts": {"test_salt": {"title": "test"}},
            "instruments": {},
            "water_profiles": {
                "test_profile": {"title": "test"},
                "test_mead": {"title": "test"},
                "test_extract": {"title": "test"},
            },
            "process": {
                "stages": {
                    "prepare": {
                        "title": "test",
                        "commands": {"weigh": {"title": "test"}},
                    },
                },
                "common_commands": {"cancel": {"title": "test"}},
                "hints": {"amount": "test"},
            },
        }

    def errors(self, language="en", **kwargs):
        return list(check_locale_links(self.catalogs, self.locale, language, **kwargs))

    def test_complete_live_keys(self) -> None:
        self.assertEqual(self.errors(), [])

    def test_extract_profile_requires_translation(self) -> None:
        del self.locale["water_profiles"]["test_extract"]
        self.assertEqual(
            self.errors(),
            ["data/locales/en.json.water_profiles: missing key 'test_extract'"],
        )

    def test_additional_process_requires_its_own_stage_keys(self) -> None:
        self.catalogs["processes/brewing/test.json"] = {
            "stages": [{"name": "alternative"}],
        }
        for language in ("en", "ru"):
            with self.subTest(language=language):
                self.assertTrue(
                    any("alternative" in error for error in self.errors(language))
                )
        self.locale["process"]["stages"]["alternative"] = {
            "title": "Alternative",
            "commands": {},
        }
        self.assertEqual(self.errors(), [])

    def test_missing_and_unknown_salt(self) -> None:
        del self.locale["salts"]["test_salt"]
        self.locale["salts"]["unknown"] = {"title": "test"}
        self.assertEqual(
            self.errors(),
            [
                "data/locales/en.json.salts: missing key 'test_salt'",
                "data/locales/en.json.salts: unexpected key 'unknown'",
            ],
        )

    def test_common_command_is_not_local(self) -> None:
        self.locale["process"]["stages"]["prepare"]["commands"]["cancel"] = {
            "title": "test"
        }
        self.assertIn("unexpected key 'cancel'", self.errors()[0])

    def test_historical_command_is_required(self) -> None:
        history = {
            "stages": [
                {"name": "prepare", "commands": [{"name": "historical_command"}]}
            ]
        }
        self.assertIn(
            "missing key 'historical_command'",
            self.errors(historical_processes=(history,))[0],
        )
        self.locale["process"]["stages"]["prepare"]["commands"][
            "historical_command"
        ] = {"title": "test"}
        self.assertEqual(self.errors(historical_processes=(history,)), [])
        self.assertIn("unexpected key 'historical_command'", self.errors()[0])

    def test_bjcp_language_exception(self) -> None:
        self.assertIn("missing BJCP translations", self.errors("ru")[0])
        self.locale["bjcp"] = {
            "styles": {
                "2021": {
                    "1a": {
                        "light_lager": {"title": "test"},
                        "dark_lager": {"title": "test"},
                    },
                },
            },
        }
        self.assertEqual(self.errors("ru"), [])
        self.assertIn("English originals must not be duplicated", self.errors()[0])
        variants = self.locale["bjcp"]["styles"]["2021"]["1a"]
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
        self.validator = stock_validators()["locale.json"]
        self.catalogs = {
            filename: read_json(DATA / filename)
            for filename in (
                "salts.json",
                "instruments.json",
                "water_profiles.json",
                "mead_water_profiles.json",
                "extract_water_profiles.json",
                *(
                    path.relative_to(DATA).as_posix()
                    for path in sorted((DATA / "processes").glob("*/*.json"))
                ),
                "bjcp-2021.json",
            )
        }
        self.en = read_json(DATA / "locales" / "en.json")
        self.ru = read_json(DATA / "locales" / "ru.json")
        self.write("ru", self.ru)
        self.write("en", self.en)

    def write(self, language, catalog):
        (self.directory / f"{language}.json").write_text(
            json.dumps(catalog), encoding="utf-8"
        )

    def errors(self):
        return list(check_locales(self.catalogs, self.validator, self.package))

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

    def test_nested_carbonation_graph_requires_ru_and_en_command_labels(self):
        additional = "processes/carbonation/additional.json"
        self.catalogs[additional] = {
            "initial_stage": "preparing",
            "stages": [
                {"name": "preparing"},
                {
                    "name": "checking",
                    "commands": [{"name": "extra_check", "to": "completed"}],
                },
                {"name": "completed"},
            ],
        }

        def missing(command):
            return [
                f"data/locales/{language}.json.carbonation: missing key 'process_{command}'"
                for language in ("en", "ru")
            ]

        self.assertEqual(self.errors(), missing("extra_check"))
        del self.catalogs[additional]
        spunding = self.catalogs["processes/carbonation/spunding.json"]
        setup = next(
            stage for stage in spunding["stages"] if stage["name"] == "setting_spunding"
        )
        setup["commands"][0]["name"] = "extra_spunding_setup"
        self.assertEqual(self.errors(), missing("extra_spunding_setup"))

    def test_extra_language(self) -> None:
        self.write("de", self.en)
        self.assertEqual(self.errors(), [])
        partial = deepcopy(self.ru)
        groups = partial["bjcp"]["styles"]["2021"]
        del groups[next(iter(groups))]
        self.write("de", partial)
        self.assertEqual(self.errors(), [])
        groups[next(iter(groups))]["unknown"] = {"title": "test"}
        self.write("de", partial)
        self.assertIn("unexpected key 'unknown'", self.errors()[0])
        (self.directory / "de.json").write_text("{", encoding="utf-8")
        self.assertIn("de.json", self.errors()[0])

    def test_missing_both_catalogs(self) -> None:
        for path in self.directory.iterdir():
            path.unlink()
        self.directory.rmdir()
        errors = self.errors()
        self.assertEqual(len(errors), 2)
        for language in ("en", "ru"):
            self.assertTrue(any(f"{language}.json" in error for error in errors))


class ShippedLocaleTest(unittest.TestCase):
    def test_preparation_template_preserves_recipe_name(self) -> None:
        name = """Портер {A} ' " # <b>&"""
        expectations = {
            "en": {
                "freeze_prechiller_ice": (
                    r"\b(?:freeze|make|prepare)\b",
                    r"\bice\b",
                    r"\bfor\s+(?:the\s+)?pre[-\s]?chiller\b",
                ),
                "collect_ro_water": (
                    r"\b(?:collect|draw|gather|fill up with)\b",
                    r"\b(?:ro|reverse[-\s]osmosis)\s+(?:water|permeate)\b"
                    r"|\b(?:water|permeate)\s+from\s+(?:the\s+)?(?:ro|reverse[-\s]osmosis)\b",
                ),
            },
            "ru": {
                "freeze_prechiller_ice": (
                    r"\b(?:замороз\w+|подготов\w+|заготов\w+|сдела\w+)\b",
                    r"\b(?:л[её]д|льд\w+)\b",
                    r"\bдля\s+предохладителя\b",
                ),
                "collect_ro_water": (
                    r"\b(?:набра\w+|набер\w+|собра\w+|собер\w+|запас\w+)\b",
                    r"\bосмотическ\w+\s+вод\w+\b"
                    r"|\b(?:вод\w+|пермеат\w*)\s+обратного\s+осмоса\b",
                ),
            },
        }
        for language, tasks in expectations.items():
            locale = read_json(DATA / "locales" / f"{language}.json")
            templates = locale["tasks"]["preparation"]
            for kind, markers in tasks.items():
                with self.subTest(language=language, kind=kind):
                    # An unknown field raises KeyError. Count the complete, raw name
                    # so missing, duplicate or escaped/truncated insertions fail.
                    title = templates[kind].format_map({"recipe_name": name})
                    self.assertEqual(title.count(name), 1)
                    wording = title.replace(name, "").casefold()
                    for marker in markers:
                        self.assertRegex(wording, marker)
