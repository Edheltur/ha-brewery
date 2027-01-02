"""Load and validate schemas from the brewery source tree."""

import json
import math
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker
from jsonschema.exceptions import SchemaError
from referencing import Registry, Resource
from referencing.exceptions import Unresolvable

ROOT = Path(__file__).resolve().parents[2]
PACKAGE = ROOT / "custom_components" / "brewery"
SCHEMAS = PACKAGE / "schemas"
DATA = PACKAGE / "data"
CATALOG_SCHEMAS = {
    "bjcp-2021.json": "bjcp.json",
    "bjcp-mead-2026.json": "bjcp.json",
    "beer-glassware.json": "beer-glassware.json",
    "water_profiles.json": "water_profiles.json",
    "mead_water_profiles.json": "water_profiles.json",
    "extract_water_profiles.json": "water_profiles.json",
    "salts.json": "salts.json",
    "instruments.json": "instruments.json",
    **{
        f"processes/brewing/{name}.json": "process.json"
        for name in ("all_grain", "boil", "heat", "mix", "soda")
    },
    "processes/carbonation/forced.json": "process.json",
    "processes/carbonation/priming.json": "process.json",
    "processes/carbonation/spunding.json": "process.json",
    "hops.json": "hops.json",
}


def unique_object(pairs):
    """Reject duplicate JSON object keys."""
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def finite_number(token):
    """Reject non-finite JSON constants and overflowing exponents."""
    value = float(token)
    if not math.isfinite(value):
        raise ValueError(f"non-finite number {token}")
    return value


def read_json(path, *, package=PACKAGE):
    """Read a strict JSON document with filename context for errors."""
    try:
        return json.loads(
            path.read_text(encoding="utf-8"),
            object_pairs_hook=unique_object,
            parse_float=finite_number,
            parse_constant=finite_number,
        )
    except (OSError, ValueError) as error:
        raise ValueError(f"{path.relative_to(package)}: {error}") from error


def check_references(node, resolver, location):
    """Resolve schema references against the local registry."""
    if isinstance(node, dict):
        if "$id" in node:
            resolver = resolver.in_subresource(Resource.from_contents(node))
        if "$ref" in node:
            reference = node["$ref"]
            try:
                resolver.lookup(reference)
            except Unresolvable as error:
                raise ValueError(
                    f"{location}.$ref: unresolved reference {reference!r}"
                ) from error
        for key, value in node.items():
            check_references(value, resolver, f"{location}.{key}")
    elif isinstance(node, list):
        for index, value in enumerate(node):
            check_references(value, resolver, f"{location}[{index}]")


def load_validators(package=PACKAGE):
    """Load Draft 2020-12 schemas without a network retrieval callback."""
    schemas_dir = package / "schemas"
    paths = sorted(schemas_dir.glob("*.json"))
    paths.extend(sorted((schemas_dir / "vendor" / "beerjson" / "json").glob("*.json")))
    schemas = {path: read_json(path, package=package) for path in paths}
    registry = Registry()
    ids = set()
    for path, schema in schemas.items():
        try:
            Draft202012Validator.check_schema(schema)
        except SchemaError as error:
            location = f"{path.relative_to(package)}: {error.json_path}"
            raise ValueError(f"{location}: {error.message}") from error
        schema_id = schema.get("$id") if isinstance(schema, dict) else None
        if not schema_id:
            raise ValueError(f"{path.relative_to(package)}: missing schema ID")
        if schema_id in ids:
            raise ValueError(
                f"{path.relative_to(package)}: duplicate schema ID {schema_id}"
            )
        ids.add(schema_id)
        registry = registry.with_resource(schema_id, Resource.from_contents(schema))
    validators = {}
    for path, schema in schemas.items():
        check_references(schema, registry.resolver(), str(path.relative_to(package)))
        validators[path.relative_to(schemas_dir).as_posix()] = Draft202012Validator(
            schema, registry=registry, format_checker=FormatChecker()
        )
    for schema_name in CATALOG_SCHEMAS.values():
        if schema_name not in validators:
            raise ValueError(
                f"{schemas_dir.relative_to(package) / schema_name}: missing catalog schema"
            )
    return validators
