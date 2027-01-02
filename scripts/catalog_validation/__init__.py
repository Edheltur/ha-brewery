"""Validate brewery schemas, examples, and bundled catalogs."""

import sys
from pathlib import Path

from custom_components.brewery.documents.schema_loader import DocumentLoader

from .locales import check_locales
from .process import check_process_bindings, check_process_links
from .schemas import CATALOG_SCHEMAS, PACKAGE, load_validators, read_json


def check_mead_catalog(mead):
    """Check Mead 2026 identities and comparable parameters."""
    if (mead.get("family"), mead["edition"]) != ("mead", 2026):
        yield "bjcp-mead-2026.json: expected mead edition 2026"
    for strength, bounds in mead.get("strength_abv", {}).items():
        if bounds["min"] > bounds["max"]:
            yield f"bjcp-mead-2026.json: strength_abv.{strength}: min exceeds max"
    mead_codes = set()
    for category in mead["categories"]:
        if not category.get("name_ru", "").strip():
            yield f"bjcp-mead-2026.json: missing RU name for {category['code']}"
        for style in category["styles"]:
            code = style["code"]
            if code in mead_codes:
                yield f"bjcp-mead-2026.json: duplicate style {code}"
            mead_codes.add(code)
            if not style.get("name_ru", "").strip():
                yield f"bjcp-mead-2026.json: missing RU name for {code}"
            if style["ranges"].keys() - {"og", "fg", "abv"}:
                yield f"bjcp-mead-2026.json: unexpected metric for {code}"
            intervals = list(style["ranges"].values())
            for variety in style.get("varieties", {}).values():
                intervals.extend((variety["fg"], variety["abv"]))
            for interval in intervals:
                bounds = [interval] if "min" in interval else interval.values()
                if any(bound["min"] > bound["max"] for bound in bounds):
                    yield f"bjcp-mead-2026.json: min exceeds max for {code}"


def check_extract_profiles(profiles):
    """Require six explicit targets and no style bindings for extract profiles."""
    expected_ions = {
        "calcium",
        "magnesium",
        "sodium",
        "chloride",
        "sulfate",
        "bicarbonate",
    }
    for index, profile in enumerate(profiles):
        location = f"extract_water_profiles.json: profiles[{index}]"
        if profile["kind"] != "functional" or profile["bjcp_styles"]:
            yield f"{location}: expected a functional profile without BJCP styles"
        if (
            profile["ions"]["unit"] != "mg/l"
            or profile["ions"]["values"].keys() != expected_ions
        ):
            yield f"{location}: expected six explicit targets in mg/l without potassium"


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

    yield from check_mead_catalog(catalogs["bjcp-mead-2026.json"])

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

    extract_filename = "extract_water_profiles.json"
    extract_profiles = catalogs[extract_filename]["profiles"]
    yield from check_extract_profiles(extract_profiles)

    for filename, key, entries in (
        ("water_profiles.json", "profiles", profiles["profiles"]),
        (
            "mead_water_profiles.json",
            "profiles",
            catalogs["mead_water_profiles.json"]["profiles"],
        ),
        (extract_filename, "profiles", extract_profiles),
        ("salts.json", "salts", salts["salts"]),
    ):
        names = set()
        for index, entry in enumerate(entries):
            name = entry["name"]
            if name in names:
                yield f"{filename}: {key}[{index}].name: duplicate name {name!r}"
            names.add(name)


def main(package: Path = PACKAGE) -> int:
    """Return a nonzero exit status if any validation fails."""
    try:
        validators = load_validators(package)
        schemas = CATALOG_SCHEMAS | {
            path.relative_to(package / "data").as_posix(): "process.json"
            for path in sorted((package / "data" / "processes").glob("*/*.json"))
        }
        catalogs = {
            filename: read_json(package / "data" / filename, package=package)
            for filename in schemas
        }
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1

    errors = [
        f"{filename}: {error.json_path}: {error.message}"
        for filename, schema in schemas.items()
        for error in validators[schema].iter_errors(catalogs[filename])
    ]
    if not errors:
        try:
            loader = DocumentLoader(package / "schemas")
            loader.instruments(
                (package / "data" / "instruments.json").read_text(encoding="utf-8")
            )
        except ValueError as error:
            errors.append(f"instruments.json: {error}")
        try:
            loader.beer_glassware(
                (package / "data" / "beer-glassware.json").read_text(encoding="utf-8"),
                loader.bjcp(
                    (package / "data" / "bjcp-2021.json").read_text(encoding="utf-8")
                ),
            )
        except ValueError as error:
            errors.append(f"beer-glassware.json: {error}")
        errors.extend(check_catalog_links(catalogs))
        for filename, schema in schemas.items():
            if schema != "process.json":
                continue
            if not filename.startswith(
                ("processes/brewing/", "processes/carbonation/")
            ):
                errors.append(f"{filename}: unknown process family")
                continue
            process = catalogs[filename]
            errors.extend(
                f"{filename}: {error}"
                for error in (
                    *check_process_links(process),
                    *check_process_bindings(
                        process,
                        validators["brew_context.json"].schema,
                        carbonation=(
                            Path(filename).stem
                            if filename.startswith("processes/carbonation/")
                            else None
                        ),
                    ),
                )
            )
    if not errors:
        locale_schema = validators["locale.json"].schema
        units = locale_schema["properties"]["units"]["properties"]
        beerjson = validators["vendor/beerjson/json/measureable_units.json"].schema
        for kind, definition in (
            ("mass", "MassUnitType"),
            ("volume", "VolumeUnitType"),
        ):
            expected = set(beerjson["$defs"][definition]["enum"])
            if expected != set(units[kind]["properties"]) or expected != set(
                units[kind]["required"]
            ):
                errors.append(f"locale.json: {kind} units differ from BeerJSON")
        errors.extend(check_locales(catalogs, validators["locale.json"], package))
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
