"""Store brewery documents in SQLite."""

import sqlite3
from collections.abc import Iterator, Mapping
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path

from ...serialization import strict_json  # noqa: TID252

_FORMAT_VERSION = 1


class StorageFormatError(ValueError):
    """The database cannot be opened with the supported storage format."""


@dataclass(frozen=True, slots=True)
class StoredDocument:
    """JSON payload and its storage revision."""

    payload: dict[str, object]
    revision: int


class DocumentStore:
    """Access documents on the connection owned by open_document_store."""

    def __init__(self, connection: sqlite3.Connection) -> None:
        self._connection = connection

    def insert(
        self, document_type: str, document_id: str, payload: Mapping[str, object]
    ) -> None:
        """Insert a new document at revision 1."""
        self._connection.execute(
            """
            INSERT INTO documents (document_type, document_id, payload, revision)
            VALUES (?, ?, ?, 1)
            """,
            (document_type, document_id, strict_json.dumps(dict(payload))),
        )

    def read(self, document_type: str, document_id: str) -> StoredDocument | None:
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

        try:
            payload = strict_json.loads(row[0])
        except ValueError as err:
            raise StorageFormatError(f"Invalid stored document JSON: {err}") from err
        if not isinstance(payload, dict):
            raise StorageFormatError("Stored document payload is not a JSON object")
        return StoredDocument(dict(payload), row[1])


@contextmanager
def open_document_store(path: Path) -> Iterator[DocumentStore]:
    """Open or initialize a document store and close it on context exit."""
    with closing(sqlite3.connect(path, autocommit=True)) as connection:
        version = _read_version(connection)
        if version == 0:
            connection.execute("BEGIN IMMEDIATE")
            # Another connection may have initialized the database while we waited.
            version = _read_version(connection)
            if version == 0:
                _initialize(connection)
                version = _FORMAT_VERSION
            connection.execute("COMMIT")

        if version != _FORMAT_VERSION:
            raise StorageFormatError(f"Unsupported storage format version {version}")
        yield DocumentStore(connection)


def _read_version(connection: sqlite3.Connection) -> int:
    (version,) = connection.execute("PRAGMA user_version").fetchone()
    return int(version)


def _initialize(connection: sqlite3.Connection) -> None:
    if connection.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchone():
        raise StorageFormatError("Unversioned database is not empty")

    connection.execute(
        """
        CREATE TABLE documents (
            document_type TEXT NOT NULL,
            document_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision >= 1),
            PRIMARY KEY (document_type, document_id)
        )
        """
    )
    connection.execute(f"PRAGMA user_version = {_FORMAT_VERSION}")
