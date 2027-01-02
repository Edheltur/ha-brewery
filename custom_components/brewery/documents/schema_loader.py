"""Validate JSON against the schemas shipped with the integration."""

# Relative imports keep the same module usable from the source tree and release ZIP.
# ruff: noqa: TID252
from collections.abc import Iterator
from copy import deepcopy
from functools import cached_property
from pathlib import Path
from threading import Lock
from typing import TYPE_CHECKING, cast

from jsonschema import Draft202012Validator, FormatChecker, validators  # type: ignore[import-untyped]
from jsonschema.exceptions import ValidationError  # type: ignore[import-untyped]
from referencing import Registry, Resource
from referencing.exceptions import Unresolvable
from referencing.jsonschema import DRAFT202012

from ..domain.density import density_profiles, index_profiles, validate_reading
from ..domain.density_pairs import linked_samples
from ..domain.efsm.addition_timing import validate_extract_additions
from ..domain.efsm.transfer import validate_transfers
from ..domain.samples import validate_sample
from ..serialization import strict_json
from ..serialization.numbers import FractionalToken
from ..serialization.strict_json import JsonValue
from .carbonation_process import validate_history
from .hop_plan import validate_hop_plan_links
from .hop_projection import validate_hop_correction

if TYPE_CHECKING:
    from ..models.generated.batch import Batch
    from ..models.generated.beer_glassware import BeerGlass, BeerGlassware
    from ..models.generated.bjcp import BjcpCatalog
    from ..models.generated.brew import Brew
    from ..models.generated.hop_package import (
        HopPackage,
        HopPackageCardSnapshot,
        HopPackageFacts,
        HopPackageSelection,
    )
    from ..models.generated.hop_plan import HopPlanAddition
    from ..models.generated.hops import Hops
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

_SCHEMAS = Path(__file__).resolve().parents[1] / "schemas"
_FORMATS = FormatChecker(formats=("date", "date-time", "uri"))
_REF = Draft202012Validator.VALIDATORS["$ref"]


_packaged_loader: DocumentLoader | None = None
_packaged_lock = Lock()


def packaged_loader() -> DocumentLoader:
    """Return the shared packaged schemas. Call from synchronous worker code."""
    global _packaged_loader
    with _packaged_lock:
        if _packaged_loader is None:
            _packaged_loader = DocumentLoader()
        return _packaged_loader


def is_document_name(value: str) -> bool:
    """Check a technical name against the packaged name schema."""
    return packaged_loader().is_document_name(value)


class DocumentValidationError(ValueError):
    """Report a validation failure with the path to the affected input."""

    def __init__(self, path: str, message: str) -> None:
        self.path = path
        super().__init__(f"{path}: {message}")


def _validate(document: object, schema: _Schema, registry: Registry[JsonValue]) -> None:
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
        return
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


def _plain_numbers(instance: JsonValue) -> JsonValue:
    # The loader owns this tree. Remove the validation marker before returning it.
    if isinstance(instance, FractionalToken):
        return float(instance)
    if isinstance(instance, list):
        for index, item in enumerate(instance):
            instance[index] = _plain_numbers(item)
    elif isinstance(instance, dict):
        for key, item in instance.items():
            instance[key] = _plain_numbers(item)
    return instance


class DocumentLoader:
    """Load typed brewery documents from JSON using a local schema registry."""

    def __init__(self, schema_directory: Path = _SCHEMAS) -> None:
        vendor = schema_directory / "vendor" / "beerjson" / "json"
        self._schemas: dict[str, _Schema] = {}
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
            self._schemas[path.relative_to(schema_directory).as_posix()] = schema
        self._registry = Registry[JsonValue]().with_resources(resources.items()).crawl()

    def recipe_payload(self, document: object) -> Recipe:
        """Validate an already decoded recipe payload."""
        return cast(
            "Recipe",
            self._validate_and_normalize(
                strict_json.prepare_value(document), "recipe.json"
            ),
        )

    def batch_payload(self, document: object) -> Batch:
        """Validate an already decoded batch payload."""
        return self._batch(strict_json.prepare_value(document))

    def _batch(self, document: JsonValue) -> Batch:
        batch = cast("Batch", self._validate_and_normalize(document, "batch.json"))
        self._validate_instrument_snapshots(batch["brew"])
        validate_transfers(batch["brew"])
        validate_extract_additions(batch["brew"])
        if "hop_plan" in batch:
            validate_hop_plan_links(batch["hop_plan"])
        validate_hop_correction(batch)
        for session in batch.get("carbonations", ()):
            validate_history(session)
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
        return self._validate_and_normalize(strict_json.loads(document), schema_name)

    def _validate_and_normalize(
        self, document: JsonValue, schema_name: str
    ) -> JsonValue:
        _validate(document, self._schemas[schema_name], self._registry)
        return _plain_numbers(document)

    def beerjson(self, document: str) -> BeerJsonDocument:
        """Read a BeerJSON interchange document."""
        return cast(
            "BeerJsonDocument", self._load(document, "vendor/beerjson/json/beer.json")
        )

    def beerjson_payload(self, document: object) -> BeerJsonDocument:
        """Validate a BeerJSON value assembled for interchange."""
        payload = strict_json.prepare_value(document)
        return cast(
            "BeerJsonDocument",
            self._validate_and_normalize(payload, "vendor/beerjson/json/beer.json"),
        )

    def recipe(self, document: str) -> Recipe:
        """Read a brewery recipe document."""
        return cast("Recipe", self._load(document, "recipe.json"))

    def batch(self, document: str) -> Batch:
        """Read a brewery batch document."""
        return self._batch(strict_json.loads(document))

    def brew(self, document: str) -> Brew:
        """Read a brewery brew document."""
        brew = cast("Brew", self._load(document, "brew.json"))
        self._validate_instrument_snapshots(brew)
        validate_transfers(brew)
        validate_extract_additions(brew)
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

    def hops(self, document: str) -> Hops:
        """Read the bundled hop catalog."""
        return cast("Hops", self._load(document, "hops.json"))

    def hop_package(self, document: str) -> HopPackage:
        """Read a persisted passport without consulting the current catalog."""
        return cast("HopPackage", self._load(document, "hop-package.json"))

    def hop_package_facts(self, document: object) -> HopPackageFacts:
        """Validate facts independently of catalog and calculation availability."""
        return cast(
            "HopPackageFacts", self._hop_package_input(document, "HopPackageFacts")
        )

    def hop_package_snapshot(self, document: object) -> HopPackageCardSnapshot:
        """Check a newly assembled snapshot against the persisted contract."""
        return cast(
            "HopPackageCardSnapshot",
            self._hop_package_input(document, "HopPackageCardSnapshot"),
        )

    def hop_package_selection(self, document: object) -> HopPackageSelection:
        """Validate the exact card key or a request to clear the selection."""
        return cast(
            "HopPackageSelection",
            self._hop_package_input(document, "HopPackageSelection"),
        )

    def manual_hop_additions(self, document: object) -> list[HopPlanAddition]:
        """Validate draft rows before using them to read passport snapshots."""
        return cast(
            "list[HopPlanAddition]",
            self._schema_input(document, "websocket.json", "ManualHopAdditions"),
        )

    def _hop_package_input(self, document: object, definition: str) -> JsonValue:
        return self._schema_input(document, "hop-package.json", definition)

    def _schema_input(
        self, document: object, filename: str, definition: str
    ) -> JsonValue:
        try:
            payload = strict_json.prepare_value(document)
        except (TypeError, ValueError) as error:
            raise DocumentValidationError("$", str(error)) from error
        schema = self._schemas[filename]
        _validate(
            payload, {"$ref": f"{schema['$id']}#/$defs/{definition}"}, self._registry
        )
        return _plain_numbers(payload)

    @cached_property
    def _name_validator(self) -> Draft202012Validator:
        return Draft202012Validator(self._schemas["name.json"])

    def is_document_name(self, value: str) -> bool:
        """Validate a technical name using the loaded schema."""
        return bool(self._name_validator.is_valid(value))

    def recipe_summary_validator(self) -> Draft202012Validator:
        """Validate compact recipe projections against the original amount contracts."""
        return Draft202012Validator(
            self._schemas["recipe-summary.json"], registry=self._registry
        )

    def beer_glassware(self, document: str, bjcp: BjcpCatalog) -> dict[str, BeerGlass]:
        """Read a complete recommendation for each canonical style identity."""
        catalog = cast("BeerGlassware", self._load(document, "beer-glassware.json"))
        entries = [
            f"{style['code']}:{style['name']}"
            for group in bjcp["categories"]
            for style in group["styles"]
        ]
        styles = catalog["styles"]
        keys = set(entries)
        if len(keys) != len(entries):
            raise ValueError("Duplicate canonical BJCP style identity")
        if catalog["edition"] != bjcp["edition"]:
            raise ValueError("Glassware edition does not match the BJCP catalog")
        if styles.keys() != keys:
            raise ValueError(
                f"Glassware coverage: missing {sorted(keys - styles.keys())}, "
                f"unexpected {sorted(styles.keys() - keys)}"
            )
        return styles

    def salts(self, document: str) -> SaltCatalog:
        """Read the bundled catalog of salt forms."""
        return cast("SaltCatalog", self._load(document, "salts.json"))
