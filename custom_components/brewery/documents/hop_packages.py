"""Manage the independently revisioned passports of physical hop packages."""

# Relative imports also work in the release ZIP.
# ruff: noqa: TID252
from datetime import date
from typing import TYPE_CHECKING
from uuid import uuid4

from ..domain.storage.sqlite import (
    RevisionConflictError,
    StorageFormatError,
    StoredDocument,
)
from ..serialization.strict_json import dumps
from .hop_catalog import HopCardKey, hop_card_details
from .hop_plan import snapshot_package
from .schema_loader import DocumentValidationError

if TYPE_CHECKING:
    from ..domain.storage.sqlite import DocumentStore
    from ..models.generated.hop_package import (
        HopPackage,
        HopPackageCardSnapshot,
        HopPackageSelection,
    )
    from ..models.generated.hop_plan import HopPlanPackage
    from .schema_loader import DocumentLoader

_KIND = "hop_package"


class HopPackageNotFoundError(ValueError):
    """The physical package no longer exists."""


class HopCardUnavailableError(ValueError):
    """A newly selected exact catalog key could not be resolved."""


class HopPackages:
    """Read and atomically replace passports using the existing document store."""

    def __init__(self, store: DocumentStore, loader: DocumentLoader) -> None:
        self.store = store
        self.loader = loader

    def _snapshot(
        self, selection: HopPackageSelection
    ) -> HopPackageCardSnapshot | None:
        if selection is None:
            return None
        details = hop_card_details(HopCardKey(**selection))
        if details is None:
            raise HopCardUnavailableError
        return self.loader.hop_package_snapshot(
            {
                "key": selection,
                "card": details.card,
                "source": details.source,
                "ihgc": details.ihgc,
                "storage_conditions": details.storage_conditions,
            }
        )

    def _read(
        self, document: StoredDocument[dict[str, object]]
    ) -> StoredDocument[HopPackage]:
        try:
            package = self.loader.hop_package(dumps(document.payload))
        except DocumentValidationError as error:
            raise StorageFormatError(f"Invalid stored hop package: {error}") from error
        return StoredDocument(package, document.revision)

    def list(self) -> list[StoredDocument[HopPackage]]:
        """List physical packages, including duplicate labels."""
        return [self._read(document) for document in self.store.list_documents(_KIND)]

    def get(self, package_id: str) -> StoredDocument[HopPackage]:
        """Read a passport independently of the current catalog."""
        document = self.store.read(_KIND, package_id)
        if document is None:
            raise HopPackageNotFoundError
        return self._read(document)

    def preview(
        self,
        facts: object,
        *,
        package_id: str | None,
        expected_revision: int | None,
        selection: object,
        preserve_selection: bool,
    ) -> HopPlanPackage:
        """Evaluate the draft as of observation, without persisting it."""
        validated = self.loader.hop_package_facts(facts)
        key = self.loader.hop_package_selection(selection)
        previous = None
        if package_id is not None:
            current = self.store.read(_KIND, package_id)
            if current is None:
                raise HopPackageNotFoundError
            if expected_revision != current.revision:
                raise RevisionConflictError(expected_revision or 0, current)
            previous = self._read(current).payload
        package: HopPackage = {
            "id": package_id if package_id is not None else str(uuid4()),
            "facts": validated,
        }
        historical = previous.get("catalog") if previous else None
        snapshot = (
            historical
            if (previous and preserve_selection)
            or (historical and historical["key"] == key)
            else self._snapshot(key)
        )
        if snapshot is not None:
            package["catalog"] = snapshot
        return snapshot_package(package, date.fromisoformat(validated["observed_on"]))

    def create(
        self, facts: object, selection: object = None
    ) -> StoredDocument[HopPackage]:
        """Register a new physical package."""
        package: HopPackage = {
            "id": str(uuid4()),
            "facts": self.loader.hop_package_facts(facts),
        }
        if (
            snapshot := self._snapshot(self.loader.hop_package_selection(selection))
        ) is not None:
            package["catalog"] = snapshot
        with self.store.transaction():
            self.store.insert(_KIND, package["id"], package, summary={})
        return StoredDocument(package, 1)

    def update(
        self,
        package_id: str,
        expected_revision: int,
        facts: object,
        *,
        selection: object = None,
        preserve_selection: bool = True,
    ) -> StoredDocument[HopPackage]:
        """Replace the facts. An omitted selection preserves the recorded snapshot."""
        updated_facts = self.loader.hop_package_facts(facts)
        key = self.loader.hop_package_selection(selection)
        with self.store.transaction():
            current = self.store.read(_KIND, package_id)
            if current is None or current.revision != expected_revision:
                raise RevisionConflictError(expected_revision, current)
            package = self._read(current).payload
            package["facts"] = updated_facts
            if not preserve_selection:
                snapshot = package.get("catalog")
                if snapshot is None or snapshot["key"] != key:
                    replacement = self._snapshot(key)
                    if replacement is None:
                        package.pop("catalog", None)
                    else:
                        package["catalog"] = replacement
            revision = self.store.replace(
                _KIND,
                package_id,
                package,
                expected_revision=expected_revision,
                summary={},
            )
        return StoredDocument(package, revision)

    def delete(self, package_id: str, expected_revision: int) -> None:
        """Delete only the selected physical package."""
        with self.store.transaction():
            self.store.delete(_KIND, package_id, expected_revision=expected_revision)
