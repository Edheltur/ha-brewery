"""Read-only validators for the checked-in schemas used by backend tests."""

from copy import deepcopy
from functools import cache

from scripts.catalog_validation.schemas import load_validators


@cache
def stock_validators():
    """Load the stock package lazily. Treat validators and their schemas as read-only."""
    return load_validators()


def stock_example(schema_name):
    """Return a fresh example for a test to modify."""
    return deepcopy(stock_validators()[schema_name].schema["examples"][0])
