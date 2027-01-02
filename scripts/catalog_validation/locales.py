"""Validate language catalogs against schemas and domain data."""

import re
import unicodedata

from .schemas import read_json

REQUIRED_LOCALE_LANGUAGES = {"en", "ru"}
# Earlier process snapshots can still be opened after upgrading.
LEGACY_COMMANDS = {
    "preparation": {"weigh_grain", "condition_grain", "mill_grain", "start_mashing"},
    "mashing": {"confirm_mash_water", "measure_ph"},
    "cooling": {"measure_temperature", "measure_volume"},
    "boil": {
        "measure_pre_boil_sample",
        "measure_start_density",
        "measure_volume",
        "measure_start_volume",
        "measure_density",
        "measure_end_density",
    },
}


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
    # BREW-0287 supports this pinned stage before BREW-0288 ships its route.
    if "prepare_in_fermenter" in actual_stages and "prepare_in_fermenter" not in stages:
        stages["prepare_in_fermenter"] = {
            "record_fermenter_preparation",
            "record_transfer_yeast",
            "finish_brew",
        }
    yield from check_keys(stages, actual_stages, f"{location}.stages")
    for stage in sorted(stages.keys() & actual_stages.keys()):
        yield from check_keys(
            stages[stage] | LEGACY_COMMANDS.get(stage, set()),
            actual_stages[stage].get("commands", {}),
            f"{location}.stages.{stage}.commands",
        )
    yield from check_keys(
        common, locale["common_commands"], f"{location}.common_commands"
    )
    if "preparation" in stages:
        hints |= {
            "ingredient_amount",
            "total_mass",
            "conditioning_instruction",
            "salt_amount",
        }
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
        ("instruments.json", "profiles", "instruments"),
        ("water_profiles.json", "profiles", "water_profiles"),
    ):
        expected = {entry["name"] for entry in catalogs[filename][collection]}
        if section == "water_profiles":
            expected.update(
                profile["name"]
                for other in ("mead_water_profiles.json", "extract_water_profiles.json")
                for profile in catalogs[other]["profiles"]
            )
        yield from check_keys(expected, locale[section], f"{location}.{section}")
    processes = (
        catalog
        for name, catalog in catalogs.items()
        if name.startswith("processes/")
        and not name.startswith("processes/carbonation/")
    )
    yield from check_process_locale(
        (*processes, *historical_processes),
        locale["process"],
        f"{location}.process",
    )
    for name, process in catalogs.items():
        if not name.startswith("processes/carbonation/"):
            continue
        required = (
            {"adopt_spunding"}
            if name == "processes/carbonation/spunding.json"
            else {"adopt_priming"}
            if name == "processes/carbonation/priming.json"
            else {"adopt_continuous", "adopt_periodic"}
        )
        for stage in process["stages"]:
            # Preparation/start and pressure confirmation are operational keys.
            if stage["name"] == process["initial_stage"]:
                continue
            required.add(stage["name"])
            required.update(
                command["name"]
                for command in stage.get("commands", [])
                if "to" in command
            )
        required.update(
            command["name"]
            for command in process.get("common_commands", [])
            if "to" in command
        )
        for key in sorted(
            {f"process_{key}" for key in required}
            - locale.get("carbonation", {}).keys()
        ):
            yield f"{location}.carbonation: missing key {key!r}"
    yield from check_bjcp_locale(
        catalogs["bjcp-2021.json"], locale.get("bjcp"), language, f"{location}.bjcp"
    )


def check_locales(catalogs, validator, package):
    """Validate own language catalogs independently, before any fallback."""
    directory = package / "data" / "locales"
    required = {
        directory / f"{language}.json" for language in REQUIRED_LOCALE_LANGUAGES
    }
    for path in sorted(required.union(directory.glob("*.json"))):
        try:
            locale = read_json(path, package=package)
        except ValueError as error:
            yield str(error)
            continue
        errors = list(validator.iter_errors(locale))
        if errors:
            for error in errors:
                yield f"{path.relative_to(package)}: {error.json_path}: {error.message}"
        else:
            yield from check_locale_links(catalogs, locale, path.stem)
