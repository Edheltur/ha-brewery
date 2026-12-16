"""Test the JSON boundary independently of Home Assistant and document schemas."""

import math
import unittest

from custom_components.brewery.serialization.strict_json import dumps, loads


class StrictJsonTests(unittest.TestCase):
    def test_duplicate_keys_are_rejected(self) -> None:
        for document in ('{"key": 1, "key": 2}', r'[{"a": 1, "\u0061": 2}]'):
            with (
                self.subTest(document=document),
                self.assertRaisesRegex(ValueError, "duplicate JSON key"),
            ):
                loads(document)

    def test_non_finite_numbers_are_rejected_on_read(self) -> None:
        for token in ("NaN", "Infinity", "-Infinity", "1e309", "-1e309"):
            with (
                self.subTest(token=token),
                self.assertRaisesRegex(ValueError, "non-finite number"),
            ):
                loads(f'{{"values": [{token}]}}')

    def test_non_finite_numbers_are_rejected_on_write(self) -> None:
        for value in (math.nan, math.inf, -math.inf):
            with self.subTest(value=value), self.assertRaises(ValueError):
                dumps({"values": [value]})

    def test_non_string_keys_are_rejected_on_write(self) -> None:
        for document in ({1: "a", "1": "b"}, {"nested": [{1: "a"}]}):
            with (
                self.subTest(document=document),
                self.assertRaisesRegex(TypeError, "JSON object keys must be strings"),
            ):
                dumps(document)

    def test_round_trip_preserves_integer_and_other_json_types(self) -> None:
        document = loads('[9007199254740993, "9007199254740993", true, null, 0]')

        self.assertIsInstance(document, list)
        self.assertEqual(
            document, [9007199254740993, "9007199254740993", True, None, 0]
        )
        reloaded = loads(dumps(document))
        self.assertIsInstance(reloaded, list)
        self.assertEqual(reloaded, document)
        self.assertIs(reloaded[2], True)
        self.assertIs(type(reloaded[4]), int)

    def test_float_syntax_preserves_exact_integrality(self) -> None:
        for token, expected in (
            ("3", 3),
            ("3.0", 3),
            ("3e0", 3),
            ("3.5", 3.5),
            ("-0.0", 0),
            ("9007199254740993.0", 9007199254740993),
            ("-1.25e-2", -0.0125),
        ):
            with self.subTest(token=token):
                value = loads(token)
                self.assertIs(type(value), type(expected))
                self.assertEqual(value, expected)
                self.assertEqual(loads(dumps(value)), expected)
