"""Stable fingerprints for JSON calculation inputs."""

from hashlib import sha256
from json import dumps


def json_fingerprint(value: object) -> str:
    """Hash the existing sorted JSON encoding, including its default spacing."""
    return sha256(dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()
