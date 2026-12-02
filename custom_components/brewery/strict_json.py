"""Read and write JSON at the document boundary."""

import json
import math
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


def _parse_finite_float(token: str) -> float:
    value = float(token)
    if not math.isfinite(value):
        raise ValueError(f"non-finite number {token}")
    return value


def loads(document: str) -> JsonValue:
    """Parse JSON with exact integer literals and finite floats."""
    return cast(
        "JsonValue",
        json.loads(
            document,
            object_pairs_hook=_unique_object,
            parse_float=_parse_finite_float,
            parse_constant=_parse_finite_float,
        ),
    )


def dumps(document: object) -> str:
    """Serialize a normalized JSON value, rejecting non-finite numbers."""
    return json.dumps(document, allow_nan=False)
