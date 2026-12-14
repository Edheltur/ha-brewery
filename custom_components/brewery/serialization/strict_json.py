"""Read and write JSON at the document boundary."""

import json
import math
import re
from collections.abc import Callable
from sys import int_info
from typing import cast

type JsonValue = (
    bool | int | float | str | list[JsonValue] | dict[str, JsonValue] | None
)


_SURROGATE = re.compile("[\ud800-\udfff]")


def _json_string(value: str) -> str:
    text = str.__str__(value)
    if _SURROGATE.search(text):
        # JSON decoding combines adjacent high and low surrogate escapes.
        return text.encode("utf-16-le", "surrogatepass").decode(
            "utf-16-le", "surrogatepass"
        )
    return text


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def parse_finite_float(token: str) -> float:
    """Parse a JSON number that fits in a finite float."""
    value = float(token)
    if not math.isfinite(value):
        raise ValueError(f"non-finite number {token}")
    return value


def loads(
    document: str,
    *,
    parse_float: Callable[[str], float | int] = parse_finite_float,
) -> JsonValue:
    """Parse JSON with exact integers and a finite-float parser by default."""
    return cast(
        "JsonValue",
        json.loads(
            document,
            object_pairs_hook=_unique_object,
            parse_float=parse_float,
            parse_constant=parse_finite_float,
        ),
    )


def _require_string_keys(value: object) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise TypeError("JSON object keys must be strings")
            _require_string_keys(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _require_string_keys(item)


def dumps(document: object) -> str:
    """Serialize a normalized JSON value, rejecting non-finite numbers."""
    # Let the encoder detect circular references before walking the document.
    encoded = json.dumps(document, allow_nan=False)
    _require_string_keys(document)
    return encoded


def prepare_value(
    value: object, *, parse_integral_float: Callable[[str], float | int]
) -> JsonValue:
    """Prepare an in-memory value with the same numeric semantics as JSON text."""
    return _prepare_value(value, parse_integral_float, set())


def _prepare_value(
    value: object,
    parse_integral_float: Callable[[str], float | int],
    ancestors: set[int],
) -> JsonValue:
    if isinstance(value, (dict, list, tuple)):
        identity = id(value)
        if identity in ancestors:
            raise ValueError("Circular reference detected")
        ancestors.add(identity)
        try:
            if isinstance(value, dict):
                result: dict[str, JsonValue] = {}
                for key, child in value.items():
                    if not isinstance(key, str):
                        raise TypeError("JSON object keys must be strings")
                    key = _json_string(key)
                    if key in result:
                        raise ValueError(f"duplicate JSON key {key!r}")
                    result[key] = _prepare_value(child, parse_integral_float, ancestors)
                return result
            return [
                _prepare_value(child, parse_integral_float, ancestors)
                for child in value
            ]
        finally:
            ancestors.remove(identity)
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, str):
        return _json_string(value)
    if isinstance(value, int):
        integer = int.__int__(value)
        if integer.bit_length() >= 3 * int_info.str_digits_check_threshold:
            # Exercise the same decimal digit limit as the JSON encoder.
            int.__repr__(integer)
        return integer
    if isinstance(value, float):
        number = float.__float__(value)
        if not math.isfinite(number):
            raise ValueError(
                f"Out of range float values are not JSON compliant: {number}"
            )
        # Scientific notation for a large integral float can denote a different
        # exact integer from its binary value. Use the same token as json.dumps.
        if number.is_integer():
            return parse_integral_float(float.__repr__(number))
        return number
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")
