"""Read and write JSON at the document boundary."""

import json
import math
from collections.abc import Callable
from typing import cast

type JsonValue = (
    bool | int | float | str | list[JsonValue] | dict[str, JsonValue] | None
)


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
