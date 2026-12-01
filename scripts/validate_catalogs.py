"""Validate brewery schemas, examples, and bundled catalogs."""

import json
import math
import os
import re
import sys
import unicodedata
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker
from jsonschema.exceptions import SchemaError
from referencing import Registry, Resource
from referencing.exceptions import Unresolvable

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path(
    os.environ.get("BREWERY_PACKAGE_DIR", ROOT / "dist" / "brewery")
).resolve()
SCHEMAS = PACKAGE / "schemas"
DATA = PACKAGE / "data"
CATALOG_SCHEMAS = {
    "bjcp-2021.json": "bjcp.json",
    "water_profiles.json": "water_profiles.json",
    "salts.json": "salts.json",
    "process.json": "process.json",
}
REQUIRED_LOCALE_LANGUAGES = {"en", "ru"}
# Enable when the first own language catalogs are introduced.
LOCALES_REQUIRED = False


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


def read_json(path):
    """Read a strict JSON document with filename context for errors."""
    try:
        return json.loads(
            path.read_text(encoding="utf-8"),
            object_pairs_hook=unique_object,
            parse_float=finite_number,
            parse_constant=finite_number,
        )
    except (OSError, ValueError) as error:
        raise ValueError(f"{path.relative_to(PACKAGE)}: {error}") from error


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


def load_validators():
    """Load Draft 2020-12 schemas without a network retrieval callback."""
    paths = sorted(SCHEMAS.glob("*.json"))
    paths.extend(sorted((SCHEMAS / "vendor" / "beerjson").glob("*.json")))
    schemas = {path: read_json(path) for path in paths}
    registry = Registry()
    ids = set()
    for path, schema in schemas.items():
        try:
            Draft202012Validator.check_schema(schema)
        except SchemaError as error:
            location = f"{path.relative_to(PACKAGE)}: {error.json_path}"
            raise ValueError(f"{location}: {error.message}") from error
        schema_id = schema.get("$id") if isinstance(schema, dict) else None
        if not schema_id:
            raise ValueError(f"{path.relative_to(PACKAGE)}: missing schema ID")
        if schema_id in ids:
            raise ValueError(
                f"{path.relative_to(PACKAGE)}: duplicate schema ID {schema_id}"
            )
        ids.add(schema_id)
        registry = registry.with_resource(schema_id, Resource.from_contents(schema))
    validators = {}
    for path, schema in schemas.items():
        check_references(schema, registry.resolver(), str(path.relative_to(PACKAGE)))
        validators[path.relative_to(SCHEMAS).as_posix()] = Draft202012Validator(
            schema, registry=registry, format_checker=FormatChecker()
        )
    for schema_name in CATALOG_SCHEMAS.values():
        if schema_name not in validators:
            raise ValueError(
                f"{SCHEMAS.relative_to(PACKAGE) / schema_name}: missing catalog schema"
            )
    return validators


def check_catalog_links(catalogs):
    """Check catalog rules spanning multiple entries or documents."""
    bjcp = catalogs["bjcp-2021.json"]
    profiles = catalogs["water_profiles.json"]
    salts = catalogs["salts.json"]
    styles = set()
    codes = set()
    for category_index, category in enumerate(bjcp["categories"]):
        for style_index, style in enumerate(category["styles"]):
            location = (
                f"bjcp-2021.json: categories[{category_index}].styles[{style_index}]"
            )
            identity = style["code"], style["name"]
            if identity in styles:
                yield f"{location}: duplicate BJCP style {identity!r}"
            styles.add(identity)
            codes.add(style["code"])
            for metric, entry in style["ranges"].items():
                intervals = {"": entry} if "min" in entry else entry
                for variant, bounds in intervals.items():
                    suffix = f".{variant}" if variant else ""
                    if bounds["min"] > bounds["max"]:
                        yield f"{location}.ranges.{metric}{suffix}: min exceeds max"

    if profiles["bjcp_edition"] != bjcp["edition"]:
        yield (
            "water_profiles.json: bjcp_edition "
            f"{profiles['bjcp_edition']} does not match catalog edition {bjcp['edition']}"
        )
    for index, profile in enumerate(profiles["profiles"]):
        for code_index, code in enumerate(profile["bjcp_styles"]):
            if code not in codes:
                yield (
                    f"water_profiles.json: profiles[{index}].bjcp_styles[{code_index}]: "
                    f"unknown code {code!r} in BJCP {bjcp['edition']}"
                )

    for filename, key, entries in (
        ("water_profiles.json", "profiles", profiles["profiles"]),
        ("salts.json", "salts", salts["salts"]),
    ):
        names = set()
        for index, entry in enumerate(entries):
            name = entry["name"]
            if name in names:
                yield f"{filename}: {key}[{index}].name: duplicate name {name!r}"
            names.add(name)


def reachable(initial, edges):
    """Return all nodes reachable from the initial node."""
    visited = set()
    pending = [initial]
    while pending:
        node = pending.pop()
        if node not in visited:
            visited.add(node)
            pending.extend(edges.get(node, ()))
    return visited


def stage_commands(process, stage):
    """Include process-wide commands on stages with a local transition."""
    local = stage.get("commands", [])
    if any("to" in command for command in local):
        return local + process.get("common_commands", [])
    return local


def check_stage_commands(stage, names, commands):
    """Check command references and prerequisite cycles within one stage."""
    location = f"process.json: {stage['name']}"
    actions = [command for command in commands if "type" in command]
    transitions = [command for command in commands if "to" in command]
    action_names = {action["name"]: action for action in actions}
    command_names = [command["name"] for command in commands]
    if len(set(command_names)) != len(command_names):
        yield f"{location}: duplicate command name"
    if actions and not transitions:
        yield f"{location}: terminal stage has actions"
    dependencies = {}
    for action in actions:
        name = action["name"]
        required = action.get("prerequisites", [])
        dependencies[name] = required
        for dependency in required:
            target = action_names.get(dependency)
            if target is None or target["type"] != "confirm_operation":
                yield f"{location}.{name}: invalid prerequisite {dependency!r}"
        timing = action.get("timing")
        if (
            timing
            and timing["relative_to"] == "stage_end"
            and "planned_duration" not in stage
        ):
            yield f"{location}.{name}: stage_end timing requires planned_duration"
    for name, required in dependencies.items():
        if any(name in reachable(dependency, dependencies) for dependency in required):
            yield f"{location}.{name}: cyclic prerequisites"
    for transition in transitions:
        if transition["to"] not in names:
            yield f"{location}: unknown target {transition['to']!r}"


def check_process_links(process):
    """Check names, references, reachability and terminal paths."""
    stages = process["stages"]
    names = {stage["name"] for stage in stages}
    if len(names) != len(stages):
        yield "process.json: duplicate stage name"
        return
    initial = process["initial_stage"]
    if initial not in names:
        yield f"process.json: unknown initial stage {initial!r}"
        return
    edges = {
        stage["name"]: [c["to"] for c in stage_commands(process, stage) if "to" in c]
        for stage in stages
    }
    terminals = {name for name, targets in edges.items() if not targets}
    if initial in terminals:
        yield "process.json: initial stage is terminal"
    for stage in stages:
        yield from check_stage_commands(stage, names, stage_commands(process, stage))
    for name in sorted(names - reachable(initial, edges)):
        yield f"process.json: unreachable stage {name!r}"
    if "completed" not in terminals:
        yield "process.json: completed must be a terminal stage"
    for name in sorted(names - terminals):
        if "completed" not in reachable(name, edges):
            yield f"process.json: no path to completed from {name!r}"


def context_field(schema, pointer):
    """Resolve a field pointer against the context contract, not sample data."""
    if not pointer.startswith("/"):
        return None
    for part in pointer[1:].split("/"):
        name = part.replace("~1", "/").replace("~0", "~")
        schema = schema.get("properties", {}).get(name)
        if schema is None:
            return None
        # Quantities and other referenced values are atomic for hint binding.
        if "$ref" in schema:
            schema = {
                key: value for key, value in schema.items() if key != "properties"
            }
    return schema


def check_hint(hint, context, location):
    """Check list sources and scalar or quantity arguments."""
    root = context
    if hint["type"] == "list":
        source = hint["source"]
        field = context_field(context, source) or {}
        if field.get("type") != "array" or field["items"].get("type") != "object":
            yield f"{location}: list source {source!r} is not an array of objects"
            return
        root = field["items"]
    for argument, pointer in hint["args"].items():
        field = context_field(root, pointer)
        if field is None or field.get("type") in ("array", "object"):
            yield f"{location}.args.{argument}: invalid value reference {pointer!r}"


def check_process_bindings(process, context):
    """Check applicability and hint bindings using the BrewContext schema."""
    for stage in process["stages"]:
        for action in stage_commands(process, stage):
            location = f"process.json: {stage['name']}.{action['name']}"
            if "applicable_when" in action:
                pointer = action["applicable_when"]
                field = context_field(context, pointer) or {}
                if field.get("type") != "boolean":
                    yield (
                        f"{location}.applicable_when: "
                        f"reference {pointer!r} is not boolean"
                    )
            for index, hint in enumerate(action.get("hints", [])):
                yield from check_hint(hint, context, f"{location}.hints[{index}]")


def check_keys(expected, actual, location, *, allow_missing=False):
    """Report unknown and missing keys against their authoritative source."""
    expected = set(expected)
    actual = set(actual)
    if not allow_missing:
        for key in sorted(expected - actual):
            yield f"{location}: missing key {key!r}"
    for key in sorted(actual - expected):
        yield f"{location}: unexpected key {key!r}"


def process_locale_keys(processes):
    """Collect live and supported historical stage, command and hint names."""
    stages = {}
    common = set()
    hints = set()
    for process in processes:
        for stage in process["stages"]:
            commands = stages.setdefault(stage["name"], set())
            commands.update(command["name"] for command in stage.get("commands", []))
        common.update(command["name"] for command in process.get("common_commands", []))
        commands = [
            command
            for stage in process["stages"]
            for command in stage.get("commands", [])
        ] + process.get("common_commands", [])
        for command in commands:
            for hint in command.get("hints", []):
                hints.add(hint["item_key"] if hint["type"] == "list" else hint["key"])
    return stages, common, hints


def check_process_locale(processes, locale, location):
    """Check local commands separately from shared commands and hints."""
    stages, common, hints = process_locale_keys(processes)
    actual_stages = locale["stages"]
    yield from check_keys(stages, actual_stages, f"{location}.stages")
    for stage in sorted(stages.keys() & actual_stages.keys()):
        yield from check_keys(
            stages[stage],
            actual_stages[stage].get("commands", {}),
            f"{location}.stages.{stage}.commands",
        )
    yield from check_keys(
        common, locale["common_commands"], f"{location}.common_commands"
    )
    yield from check_keys(hints, locale["hints"], f"{location}.hints")


def bjcp_locale_name(value):
    """Map original BJCP names and codes to technical key segments."""
    normalized = unicodedata.normalize("NFKD", value)
    stripped = "".join(
        char for char in normalized if not unicodedata.category(char).startswith("M")
    )
    return re.sub(r"[^a-z0-9]+", "_", stripped.lower()).strip("_")


def bjcp_locale_keys(bjcp):
    """Index styles by code and original name, rejecting normalization collisions."""
    styles = {}
    categories = set()
    for category in bjcp["categories"]:
        code = bjcp_locale_name(category["code"])
        if not code or code in categories:
            raise ValueError(f"BJCP category key collision: {category['code']!r}")
        categories.add(code)
        for style in category["styles"]:
            code = bjcp_locale_name(style["code"])
            name = bjcp_locale_name(style["name"])
            names = styles.setdefault(code, set())
            if not code or not name or name in names:
                raise ValueError(
                    f"BJCP style key collision: {style['code']!r}, {style['name']!r}"
                )
            names.add(name)
    return styles, categories


def check_bjcp_locale(bjcp, locale, language, location):
    """Require RU style names; EN uses the original source catalog."""
    try:
        styles, categories = bjcp_locale_keys(bjcp)
    except ValueError as error:
        yield f"{location}: {error}"
        return
    if language == "en":
        if locale is not None:
            yield f"{location}: English originals must not be duplicated"
        return
    if locale is None:
        if language == "ru":
            yield f"{location}: missing BJCP translations"
        return
    edition = str(bjcp["edition"])
    actual_styles = locale["styles"]
    yield from check_keys({edition}, actual_styles, f"{location}.styles")
    if edition in actual_styles:
        groups = actual_styles[edition]
        yield from check_keys(
            styles,
            groups,
            f"{location}.styles.{edition}",
            allow_missing=language != "ru",
        )
        for code in sorted(styles.keys() & groups.keys()):
            yield from check_keys(
                styles[code],
                groups[code],
                f"{location}.styles.{edition}.{code}",
                allow_missing=language != "ru",
            )
    if "categories" in locale:
        actual_categories = locale["categories"]
        yield from check_keys({edition}, actual_categories, f"{location}.categories")
        if edition in actual_categories:
            yield from check_keys(
                categories,
                actual_categories[edition],
                f"{location}.categories.{edition}",
                allow_missing=True,
            )


def check_locale_links(catalogs, locale, language, *, historical_processes=()):
    """Check data-indexed keys after structural locale validation."""
    location = f"data/locales/{language}.json"
    for filename, collection, section in (
        ("salts.json", "salts", "salts"),
        ("water_profiles.json", "profiles", "water_profiles"),
    ):
        expected = {entry["name"] for entry in catalogs[filename][collection]}
        yield from check_keys(expected, locale[section], f"{location}.{section}")
    yield from check_process_locale(
        (catalogs["process.json"], *historical_processes),
        locale["process"],
        f"{location}.process",
    )
    yield from check_bjcp_locale(
        catalogs["bjcp-2021.json"], locale.get("bjcp"), language, f"{location}.bjcp"
    )


def check_locales(catalogs, validator):
    """Validate own language catalogs independently, before any fallback."""
    directory = DATA / "locales"
    if not LOCALES_REQUIRED and not directory.exists():
        return
    required = {
        directory / f"{language}.json" for language in REQUIRED_LOCALE_LANGUAGES
    }
    for path in sorted(required.union(directory.glob("*.json"))):
        try:
            locale = read_json(path)
        except ValueError as error:
            yield str(error)
            continue
        errors = list(validator.iter_errors(locale))
        if errors:
            for error in errors:
                yield f"{path.relative_to(PACKAGE)}: {error.json_path}: {error.message}"
        else:
            yield from check_locale_links(catalogs, locale, path.stem)


def main() -> int:
    """Return a nonzero exit status if any validation fails."""
    try:
        validators = load_validators()
        catalogs = {
            filename: read_json(DATA / filename) for filename in CATALOG_SCHEMAS
        }
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1

    errors = [
        f"{filename}: {error.json_path}: {error.message}"
        for filename, schema in CATALOG_SCHEMAS.items()
        for error in validators[schema].iter_errors(catalogs[filename])
    ]
    if not errors:
        errors.extend(check_catalog_links(catalogs))
        errors.extend(check_process_links(catalogs["process.json"]))
        errors.extend(
            check_process_bindings(
                catalogs["process.json"], validators["brew_context.json"].schema
            )
        )
    if not errors:
        errors.extend(check_locales(catalogs, validators["locale.json"]))
    errors.extend(
        f"{filename}: examples[{index}] {error.json_path}: {error.message}"
        for filename, validator in validators.items()
        for index, example in enumerate(validator.schema.get("examples", []))
        for error in validator.iter_errors(example)
    )
    if not errors:
        for example in validators["brew.json"].schema.get("examples", []):
            if "process" in example:
                errors.extend(
                    check_process_bindings(
                        example["process"], validators["brew_context.json"].schema
                    )
                )
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1

    print(
        f"Validated {len(catalogs)} catalogs, schema examples, and local schema references."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
