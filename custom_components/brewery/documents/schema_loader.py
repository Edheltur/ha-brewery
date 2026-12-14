"""Validate JSON against the schemas shipped with the integration."""

# Relative imports keep the same module usable from the source tree and release ZIP.
# ruff: noqa: TID252
from collections.abc import Iterator
from copy import deepcopy
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING, cast

from jsonschema import Draft202012Validator, FormatChecker, validators  # type: ignore[import-untyped]
from jsonschema.exceptions import ValidationError  # type: ignore[import-untyped]
from referencing import Registry, Resource
from referencing.exceptions import Unresolvable
from referencing.jsonschema import DRAFT202012

from ..domain.density import density_profiles, index_profiles, validate_reading
from ..domain.density_pairs import linked_samples
from ..domain.efsm.transfer import validate_transfers
from ..domain.samples import validate_sample
from ..serialization import strict_json
from ..serialization.strict_json import JsonValue
from .numbers import IntegralToken, parse_number

if TYPE_CHECKING:
    from referencing._core import Resolver

    from ..models.generated.batch import Batch
    from ..models.generated.bjcp import BjcpCatalog
    from ..models.generated.brew import Brew
    from ..models.generated.instruments import (
        InstrumentCatalog,
        InstrumentProfile,
        PhInstrumentProfile,
    )
    from ..models.generated.process import Process
    from ..models.generated.recipe import Recipe
    from ..models.generated.salts import SaltCatalog
    from ..models.generated.vendor.beerjson.beer import BeerJsonDocument
    from ..models.generated.water_profiles import WaterProfileCatalog

type _Schema = dict[str, JsonValue]
type _Path = tuple[str | int, ...]

_SCHEMAS = Path(__file__).resolve().parents[1] / "schemas"
_FORMATS = FormatChecker(formats=("date-time", "uri"))
_REF = Draft202012Validator.VALIDATORS["$ref"]


@cache
def _name_validator() -> Draft202012Validator:
    schema = strict_json.loads((_SCHEMAS / "name.json").read_text(encoding="utf-8"))
    return Draft202012Validator(schema)


def is_document_name(value: str) -> bool:
    """Check a technical name against the packaged name schema."""
    return bool(_name_validator().is_valid(value))


class DocumentValidationError(ValueError):
    """Report a validation failure with the path to the affected input."""

    def __init__(self, path: str, message: str) -> None:
        self.path = path
        super().__init__(f"{path}: {message}")


def _validate(
    document: object, schema: _Schema, registry: Registry[JsonValue]
) -> Draft202012Validator:
    unresolved: list[ValidationError] = []

    def reference(
        validator: Draft202012Validator, ref: str, instance: JsonValue, schema: _Schema
    ) -> Iterator[ValidationError]:
        try:
            yield from _REF(validator, ref, instance, schema)
        except Unresolvable as error:
            failure = ValidationError(f"unresolved schema reference {error.ref!r}")
            unresolved.append(failure)
            yield failure

    validator_class = validators.extend(Draft202012Validator, {"$ref": reference})
    validator = validator_class(schema, registry=registry, format_checker=_FORMATS)
    try:
        errors = list(validator.iter_errors(document))
    except Unresolvable as error:
        if not unresolved:
            raise DocumentValidationError(
                "$", f"unresolved schema reference {error.ref!r}"
            ) from error
        errors = []
    if unresolved:
        failure = unresolved[0]
    elif errors:
        failure = max(
            (_specific_error(error) for error in errors),
            key=_error_rank,
        )
    else:
        return validator
    path = failure.json_path
    if failure.validator == "required":
        missing = next(
            key
            for key in failure.validator_value
            if failure.message == f"{key!r} is a required property"
        )
        path += f".{missing}"
    raise DocumentValidationError(path, failure.message)


def _error_rank(error: ValidationError) -> tuple[int, bool]:
    return (
        len(error.absolute_path),
        error.validator not in {"additionalProperties", "unevaluatedProperties"},
    )


def _specific_error(error: ValidationError) -> ValidationError:
    if not error.context:
        return error
    branches: dict[int, list[ValidationError]] = {}
    for child in error.context:
        branches.setdefault(child.schema_path[0], []).append(child)
    candidates = list(branches.values())
    for discriminator in ("type", "metric", "ingredient_kind", "ingredient"):
        mismatches = {
            index: child
            for index, branch in enumerate(candidates)
            for child in branch
            if child.validator in {"const", "enum"}
            and list(child.path) == [discriminator]
        }
        if len(mismatches) == len(candidates):
            return mismatches[0] if len(candidates) == 1 else error
        candidates = [
            branch for index, branch in enumerate(candidates) if index not in mismatches
        ]

    def rank_branch(branch: list[ValidationError]) -> tuple[bool, tuple[int, bool]]:
        has_unexpected_properties = any(
            child.validator == "additionalProperties" and not child.path
            for child in branch
        )
        return (
            not has_unexpected_properties,
            max(_error_rank(child) for child in branch),
        )

    branch = max(candidates, key=rank_branch)
    return max(map(_specific_error, branch), key=_error_rank)


def _integer_paths(
    instance: JsonValue,
    schema: JsonValue,
    resolver: Resolver[JsonValue],
    validator: Draft202012Validator,
    path: _Path = (),
) -> Iterator[_Path]:
    # Validation already succeeded. Follow the applicators used by the
    # packaged schemas to locate explicitly integer-typed fields.
    if not isinstance(schema, dict):
        return
    if "$id" in schema:
        resolver = resolver.in_subresource(DRAFT202012.create_resource(schema))
    ref = schema.get("$ref")
    if isinstance(ref, str):
        resolved = resolver.lookup(ref)
        yield from _integer_paths(
            instance, resolved.contents, resolved.resolver, validator, path
        )

    if schema.get("type") == "integer" and (
        isinstance(instance, IntegralToken)
        or (isinstance(instance, float) and instance.is_integer())
    ):
        yield path

    for keyword in ("allOf", "oneOf", "anyOf"):
        branches = schema.get(keyword)
        if isinstance(branches, list):
            for branch in branches:
                if (
                    keyword == "allOf"
                    or next(
                        validator.descend(instance, branch, resolver=resolver), None
                    )
                    is None
                ):
                    yield from _integer_paths(
                        instance, branch, resolver, validator, path
                    )

    condition = schema.get("if")
    if condition is not None:
        matches = (
            next(validator.descend(instance, condition, resolver=resolver), None)
            is None
        )
        yield from _integer_paths(
            instance,
            schema.get("then" if matches else "else"),
            resolver,
            validator,
            path,
        )

    if isinstance(instance, list) and "items" in schema:
        for index, item in enumerate(instance):
            yield from _integer_paths(
                item, schema["items"], resolver, validator, (*path, index)
            )
    if isinstance(instance, dict):
        properties = schema.get("properties")
        if not isinstance(properties, dict):
            properties = {}
        for key, item in instance.items():
            yield from _integer_paths(
                item,
                properties.get(key, schema.get("additionalProperties")),
                resolver,
                validator,
                (*path, key),
            )


def _normalize(
    instance: JsonValue, integers: set[_Path], path: _Path = ()
) -> JsonValue:
    if isinstance(instance, IntegralToken):
        return int(instance) if path in integers else instance.rounded
    if isinstance(instance, float):
        return int(instance) if path in integers else float(instance)
    if isinstance(instance, list):
        return [
            _normalize(item, integers, (*path, i)) for i, item in enumerate(instance)
        ]
    if isinstance(instance, dict):
        return {
            key: _normalize(item, integers, (*path, key))
            for key, item in instance.items()
        }
    return instance


class DocumentLoader:
    """Load typed brewery documents from JSON using a local schema registry."""

    def __init__(self, schema_directory: Path = _SCHEMAS) -> None:
        vendor = schema_directory / "vendor" / "beerjson" / "json"
        self._schemas: dict[str, tuple[str, _Schema]] = {}
        resources: dict[str, Resource[JsonValue]] = {}
        for path in sorted(schema_directory.glob("*.json")) + sorted(
            vendor.glob("*.json")
        ):
            schema = strict_json.loads(path.read_text(encoding="utf-8"))
            schema_id = schema.get("$id") if isinstance(schema, dict) else None
            if not isinstance(schema, dict) or not isinstance(schema_id, str):
                raise ValueError(f"{path}: missing schema ID")
            if schema_id in resources:
                raise ValueError(f"{path}: duplicate schema ID {schema_id!r}")
            # All bundled resources use Draft 2020-12. Its explicit resource
            # specification keeps jsonschema's reference extension on descent.
            schema.pop("$schema", None)
            resources[schema_id] = DRAFT202012.create_resource(schema)
            self._schemas[path.relative_to(schema_directory).as_posix()] = (
                schema_id,
                schema,
            )
        self._registry = Registry[JsonValue]().with_resources(resources.items()).crawl()

    def recipe_payload(self, document: object) -> Recipe:
        """Validate an already decoded recipe payload."""
        return cast("Recipe", self._validate_and_normalize(document, "recipe.json"))

    def batch_payload(self, document: object) -> Batch:
        """Validate an already decoded batch payload."""
        batch = cast("Batch", self._validate_and_normalize(document, "batch.json"))
        self._validate_instrument_snapshots(batch["brew"])
        validate_transfers(batch["brew"])
        return batch

    @staticmethod
    def _validate_instrument_snapshots(brew: Brew) -> None:
        if "recipe_id" not in brew:
            index_profiles(brew["instruments"])
            profiles = density_profiles(brew["instruments"])
            for entry in brew["journal"]:
                if entry["type"] == "measurement" and entry["metric"] == "density":
                    name = entry["instrument"]
                    if name not in profiles:
                        raise ValueError(f"Missing instrument snapshot {name!r}")
                    validate_reading(
                        entry["value"], entry["temperature"], profiles[name]
                    )
                elif entry["type"] == "sample":
                    validate_sample(entry, brew["instruments"])
            linked_samples(brew, profiles)

    def _load(self, document: str, schema_name: str) -> JsonValue:
        return self._validate_and_normalize(
            strict_json.loads(document, parse_float=parse_number), schema_name
        )

    def _validate_and_normalize(self, document: object, schema_name: str) -> JsonValue:
        schema_id, schema = self._schemas[schema_name]
        validator = _validate(document, schema, self._registry)
        instance = cast("JsonValue", document)
        integers = set(
            _integer_paths(
                instance, schema, self._registry.resolver(schema_id), validator
            )
        )
        return _normalize(instance, integers)

    def beerjson(self, document: str) -> BeerJsonDocument:
        """Read a BeerJSON interchange document."""
        return cast(
            "BeerJsonDocument", self._load(document, "vendor/beerjson/json/beer.json")
        )

    def beerjson_payload(self, document: object) -> BeerJsonDocument:
        """Validate a BeerJSON value assembled for interchange."""
        payload = strict_json.prepare_value(document, parse_integral_float=parse_number)
        return cast(
            "BeerJsonDocument",
            self._validate_and_normalize(payload, "vendor/beerjson/json/beer.json"),
        )

    def recipe(self, document: str) -> Recipe:
        """Read a brewery recipe document."""
        return cast("Recipe", self._load(document, "recipe.json"))

    def batch(self, document: str) -> Batch:
        """Read a brewery batch document."""
        batch = cast("Batch", self._load(document, "batch.json"))
        self._validate_instrument_snapshots(batch["brew"])
        validate_transfers(batch["brew"])
        return batch

    def brew(self, document: str) -> Brew:
        """Read a brewery brew document."""
        brew = cast("Brew", self._load(document, "brew.json"))
        self._validate_instrument_snapshots(brew)
        validate_transfers(brew)
        return brew

    def process(self, document: str) -> Process:
        """Read a brewery process document."""
        return cast("Process", self._load(document, "process.json"))

    def instruments(
        self, document: str
    ) -> dict[str, InstrumentProfile | PhInstrumentProfile]:
        """Resolve catalog tables into independently snapshotable profiles."""
        catalog = cast("InstrumentCatalog", self._load(document, "instruments.json"))
        tables = catalog.get("tables", {})
        profiles: list[InstrumentProfile | PhInstrumentProfile] = []
        used_tables: set[str] = set()
        for profile in catalog["profiles"]:
            if profile["metric"] == "ph":
                profiles.append(profile)
                continue
            correction = profile["correction"]
            if isinstance(correction, str):
                if correction not in tables:
                    raise ValueError(f"Unknown correction table {correction!r}")
                used_tables.add(correction)
                correction = deepcopy(tables[correction])
            profiles.append({**profile, "correction": correction})
        unused = tables.keys() - used_tables
        if unused:
            raise ValueError(f"Unused correction tables: {sorted(unused)}")
        return index_profiles(profiles)

    def water_profiles(self, document: str) -> WaterProfileCatalog:
        """Read the water profiles catalog."""
        return cast("WaterProfileCatalog", self._load(document, "water_profiles.json"))

    def bjcp(self, document: str) -> BjcpCatalog:
        """Read the bundled BJCP catalog."""
        return cast("BjcpCatalog", self._load(document, "bjcp.json"))

    def salts(self, document: str) -> SaltCatalog:
        """Read the bundled catalog of salt forms."""
        return cast("SaltCatalog", self._load(document, "salts.json"))
