"""Store brewery documents in SQLite."""

import sqlite3
from collections.abc import Callable, Iterator, Mapping
from contextlib import AbstractContextManager, ExitStack, closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory

from ...serialization import strict_json  # noqa: TID252

type _Migration = Callable[[sqlite3.Connection, DocumentValidator | None], None]
type SummaryChanges = Mapping[tuple[str, str], tuple[str | None, str | None]]
type PrepareSummaryCommit = Callable[
    [DocumentStore, SummaryChanges], Callable[[], None] | None
]
type ObserveBatchCommit = Callable[
    [Mapping[str, tuple[str | None, str | None]]], AbstractContextManager[None]
]
type DocumentValidator = Callable[[str, str], str | None]


class StorageFormatError(ValueError):
    """The database cannot be opened with the supported storage format."""


@dataclass(frozen=True, slots=True)
class StoredDocument[Payload]:
    """JSON payload and its storage revision."""

    payload: Payload
    revision: int


class RevisionConflictError(ValueError):
    """The document no longer matches the revision expected by the command."""

    def __init__(
        self, expected_revision: int, current: StoredDocument[dict[str, object]] | None
    ) -> None:
        self.current = current
        actual = current.revision if current is not None else "missing"
        super().__init__(
            f"Expected document revision {expected_revision}, got {actual}"
        )


class DocumentStore:
    """Access documents on the connection owned by open_document_store."""

    def __init__(
        self,
        connection: sqlite3.Connection,
        prepare_summary_commit: PrepareSummaryCommit | None = None,
        observe_batch_commit: ObserveBatchCommit | None = None,
    ) -> None:
        self._connection = connection
        self._observe_batch_commit = observe_batch_commit
        self._batch_changes: dict[str, tuple[str | None, str | None]] = {}
        self._prepare_summary_commit = prepare_summary_commit
        self._summary_changes: dict[tuple[str, str], tuple[str | None, str | None]] = {}
        self._read_revisions: dict[tuple[str, str], int] | None = None

    @contextmanager
    def transaction(self) -> Iterator[None]:
        """Run one command, including its reads, within a write transaction."""
        publish = None
        with ExitStack() as commit_observers, _write_transaction(self._connection):
            self._read_revisions = {}
            try:
                yield
                if self._summary_changes and self._prepare_summary_commit is not None:
                    publish = self._prepare_summary_commit(self, self._summary_changes)
                if self._batch_changes and self._observe_batch_commit is not None:
                    commit_observers.enter_context(
                        self._observe_batch_commit(self._batch_changes)
                    )
            finally:
                self._read_revisions = None
                self._summary_changes.clear()
                self._batch_changes.clear()
        if publish is not None:
            publish()

    def _record_batch(
        self, document_type: str, document_id: str, payload: str | None
    ) -> None:
        if document_type != "batch" or self._observe_batch_commit is None:
            return
        if document_id in self._batch_changes:
            previous = self._batch_changes[document_id][0]
        else:
            row = self._connection.execute(
                "SELECT payload FROM documents WHERE document_type = ? AND document_id = ?",
                (document_type, document_id),
            ).fetchone()
            previous = row[0] if row is not None else None
        self._batch_changes[document_id] = previous, payload

    def _record_summary(
        self, document_type: str, document_id: str, summary: str | None
    ) -> None:
        if self._prepare_summary_commit is None or self._read_revisions is None:
            return
        key = (document_type, document_id)
        if key in self._summary_changes:
            previous = self._summary_changes[key][0]
        else:
            row = self._connection.execute(
                "SELECT summary FROM documents WHERE document_type = ? AND document_id = ?",
                key,
            ).fetchone()
            previous = row[0] if row is not None else None
        if previous == summary:
            self._summary_changes.pop(key, None)
        else:
            self._summary_changes[key] = previous, summary

    @contextmanager
    def read_transaction(self) -> Iterator[None]:
        """Read a consistent snapshot without reserving the writer."""
        with _transaction(self._connection, "BEGIN"):
            yield

    def _require_revision(
        self, document_type: str, document_id: str, expected_revision: int
    ) -> dict[tuple[str, str], int]:
        revisions = self._read_revisions
        if revisions is None:
            raise RuntimeError("Changing a document requires a write transaction")
        if revisions.get((document_type, document_id)) != expected_revision:
            current = self.read(document_type, document_id)
            if current is None or current.revision != expected_revision:
                raise RevisionConflictError(expected_revision, current)
        return revisions

    def update(
        self,
        document_type: str,
        document_id: str,
        payload: Mapping[str, object],
        *,
        expected_revision: int,
        summary: Mapping[str, object],
    ) -> StoredDocument[dict[str, object]]:
        """Stage a replacement and return a detached snapshot of the stored JSON."""
        revisions = self._require_revision(
            document_type, document_id, expected_revision
        )
        encoded = strict_json.dumps(dict(payload))
        document = _decode_document(encoded, expected_revision + 1)
        self._write_replacement(
            document_type, document_id, encoded, summary, document.revision
        )
        revisions[(document_type, document_id)] = document.revision
        return document

    def replace(
        self,
        document_type: str,
        document_id: str,
        payload: Mapping[str, object],
        *,
        expected_revision: int,
        summary: Mapping[str, object],
    ) -> int:
        """Stage a replacement and return its revision."""
        revisions = self._require_revision(
            document_type, document_id, expected_revision
        )
        encoded = strict_json.dumps(dict(payload))
        revision = expected_revision + 1
        self._write_replacement(document_type, document_id, encoded, summary, revision)
        revisions[(document_type, document_id)] = revision
        return revision

    def _write_replacement(
        self,
        document_type: str,
        document_id: str,
        encoded: str,
        summary: Mapping[str, object],
        revision: int,
    ) -> None:
        encoded_summary = strict_json.dumps(dict(summary))
        self._record_summary(document_type, document_id, encoded_summary)
        self._record_batch(document_type, document_id, encoded)
        self._connection.execute(
            """
            UPDATE documents SET payload = ?, summary = ?, revision = ?
            WHERE document_type = ? AND document_id = ?
            """,
            (
                encoded,
                encoded_summary,
                revision,
                document_type,
                document_id,
            ),
        )

    def delete(
        self, document_type: str, document_id: str, *, expected_revision: int
    ) -> None:
        """Delete a document at the expected revision in the command transaction."""
        revisions = self._require_revision(
            document_type, document_id, expected_revision
        )
        self._record_summary(document_type, document_id, None)
        self._record_batch(document_type, document_id, None)
        self._connection.execute(
            "DELETE FROM documents WHERE document_type = ? AND document_id = ?",
            (document_type, document_id),
        )
        revisions.pop((document_type, document_id), None)

    def insert(
        self,
        document_type: str,
        document_id: str,
        payload: Mapping[str, object],
        *,
        summary: Mapping[str, object],
    ) -> None:
        """Insert a new document at revision 1."""
        encoded = strict_json.dumps(dict(payload))
        encoded_summary = strict_json.dumps(dict(summary))
        self._record_summary(document_type, document_id, encoded_summary)
        self._record_batch(document_type, document_id, encoded)
        self._connection.execute(
            """
            INSERT INTO documents (document_type, document_id, payload, summary, revision)
            VALUES (?, ?, ?, ?, 1)
            """,
            (
                document_type,
                document_id,
                encoded,
                encoded_summary,
            ),
        )

    def read(
        self,
        document_type: str,
        document_id: str,
    ) -> StoredDocument[dict[str, object]] | None:
        """Read a document by type and ID, returning None when absent."""
        row = self._connection.execute(
            """
            SELECT payload, revision FROM documents
            WHERE document_type = ? AND document_id = ?
            """,
            (document_type, document_id),
        ).fetchone()
        if row is None:
            return None

        document = _decode_document(row[0], row[1])
        if self._read_revisions is not None:
            self._read_revisions[(document_type, document_id)] = document.revision
        return document

    def list_documents(
        self,
        document_type: str,
    ) -> list[StoredDocument[dict[str, object]]]:
        """Read the documents of one type ordered by document ID."""
        rows = self._connection.execute(
            """
            SELECT payload, revision, document_id FROM documents
            WHERE document_type = ? ORDER BY document_id
            """,
            (document_type,),
        )
        documents = []
        revisions: dict[tuple[str, str], int] = {}
        for payload, revision, document_id in rows:
            documents.append(_decode_document(payload, revision))
            if self._read_revisions is not None:
                revisions[(document_type, document_id)] = revision
        if self._read_revisions is not None:
            self._read_revisions.update(revisions)
        return documents

    def list_summaries(self, document_type: str) -> Iterator[tuple[str, int, object]]:
        """Read only summary and metadata in document ID order."""
        rows = self._connection.execute(
            """
            SELECT document_id, revision, summary FROM documents
            WHERE document_type = ? ORDER BY document_id
            """,
            (document_type,),
        ).fetchall()
        for document_id, revision, encoded in rows:
            try:
                if not isinstance(encoded, str):
                    raise ValueError("Missing or non-text summary")
                summary = strict_json.loads(encoded)
            except ValueError as err:
                raise StorageFormatError(
                    f"Invalid {document_type} summary for {document_id!r}: {err}"
                ) from err
            yield document_id, revision, summary


def _decode_document(
    encoded: str,
    revision: int,
) -> StoredDocument[dict[str, object]]:
    try:
        payload = strict_json.loads(encoded)
    except ValueError as err:
        raise StorageFormatError(f"Invalid stored document JSON: {err}") from err
    if not isinstance(payload, dict):
        raise StorageFormatError("Stored document payload is not a JSON object")
    return StoredDocument(dict(payload), revision)


@contextmanager
def open_document_store(
    path: Path,
    *,
    validate_document: DocumentValidator | None = None,
    prepare_summary_commit: PrepareSummaryCommit | None = None,
    observe_batch_commit: ObserveBatchCommit | None = None,
) -> Iterator[DocumentStore]:
    """Open or migrate a document store before allowing access to it."""
    with closing(sqlite3.connect(path, autocommit=True)) as connection:
        _migrate(connection, path, validate_document)
        yield DocumentStore(connection, prepare_summary_commit, observe_batch_commit)


def _migrate(
    connection: sqlite3.Connection,
    path: Path,
    validate_document: DocumentValidator | None,
) -> None:
    target = max(_MIGRATIONS)
    version = _read_version(connection)
    if version == target:
        return
    _check_version(version)

    with _write_transaction(connection):
        # A concurrent opener may have upgraded the database while we waited.
        version = _read_version(connection)
        if version == target:
            return
        _check_version(version)

        steps = range(max(version + 1, _FIRST_SUPPORTED_VERSION), target + 1)
        for step in steps:
            if step not in _MIGRATIONS:
                raise StorageFormatError(f"Missing storage migration to version {step}")

        if version > 0:
            _backup_before_migration(path, version)

        for step in steps:
            _MIGRATIONS[step](connection, validate_document)

        for document_type, payload in connection.execute(
            "SELECT document_type, payload FROM documents"
        ):
            if validate_document is None:
                raise StorageFormatError(
                    "Document validation is required for migration"
                )
            validate_document(document_type, payload)

        connection.execute(f"PRAGMA user_version = {target}")


def _check_version(version: int) -> None:
    if version == 0:
        return
    if 0 < version < _FIRST_SUPPORTED_VERSION:
        raise StorageFormatError(
            f"Incompatible storage format version {version}; "
            f"start with an empty database in format {_FIRST_SUPPORTED_VERSION} or newer"
        )
    if version not in _MIGRATIONS:
        raise StorageFormatError(f"Unsupported storage format version {version}")


def _backup_before_migration(path: Path, version: int) -> None:
    backup = path.with_name(f"{path.name}.v{version}.bak")
    # BEGIN IMMEDIATE blocks writers. A separate reader can back up the
    # committed snapshot without waiting on the migration's own write lock.
    with TemporaryDirectory(dir=path.parent) as directory:
        temporary = Path(directory) / backup.name
        with (
            closing(
                sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
            ) as source,
            closing(sqlite3.connect(temporary)) as destination,
        ):
            source.backup(destination)
        temporary.replace(backup)


@contextmanager
def _write_transaction(connection: sqlite3.Connection) -> Iterator[None]:
    with _transaction(connection, "BEGIN IMMEDIATE"):
        yield


@contextmanager
def _transaction(connection: sqlite3.Connection, begin: str) -> Iterator[None]:
    connection.execute(begin)
    try:
        yield
        connection.execute("COMMIT")
    except BaseException:
        if connection.in_transaction:
            connection.execute("ROLLBACK")
        raise


def _read_version(connection: sqlite3.Connection) -> int:
    (version,) = connection.execute("PRAGMA user_version").fetchone()
    return int(version)


def _initialize(
    connection: sqlite3.Connection, _validate_document: DocumentValidator | None
) -> None:
    if connection.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchone():
        raise StorageFormatError("Unversioned database is not empty")

    connection.execute(
        """
        CREATE TABLE documents (
            document_type TEXT NOT NULL,
            document_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            summary TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision >= 1),
            PRIMARY KEY (document_type, document_id)
        )
        """
    )


def _refresh_recipe_summaries(
    connection: sqlite3.Connection, validate_document: DocumentValidator | None
) -> None:
    rows = connection.execute(
        "SELECT document_id, payload FROM documents WHERE document_type = 'recipe'"
    ).fetchall()
    for document_id, payload in rows:
        if validate_document is None:
            raise StorageFormatError("Document validation is required for migration")
        summary = validate_document("recipe", payload)
        if summary is None:
            raise StorageFormatError("Recipe summary is required for migration")
        connection.execute(
            "UPDATE documents SET summary = ? WHERE document_type = 'recipe' AND document_id = ?",
            (summary, document_id),
        )


def _enable_carbonation_processes(
    _connection: sqlite3.Connection, _validate_document: DocumentValidator | None
) -> None:
    """The new optional session fields require no changes to existing rows."""


_FIRST_SUPPORTED_VERSION = 11

_MIGRATIONS: dict[int, _Migration] = {
    _FIRST_SUPPORTED_VERSION: _initialize,
    12: _refresh_recipe_summaries,
    13: _enable_carbonation_processes,
}
