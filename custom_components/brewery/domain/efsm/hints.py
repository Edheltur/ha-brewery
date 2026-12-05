"""Resolve validated process hint bindings against a brew context."""

from collections.abc import Mapping, Sequence
from copy import deepcopy
from typing import TYPE_CHECKING, TypedDict

if TYPE_CHECKING:
    from ...models.generated.brew_context import BrewContext  # noqa: TID252
    from ...models.generated.process import Hint  # noqa: TID252


class ResolvedHint(TypedDict):
    """Message key with the structured arguments for localization."""

    key: str
    args: dict[str, object]


def resolve_pointer(root: Mapping[str, object], pointer: str) -> object:
    """Resolve an object pointer, or return None for an invalid path."""
    if not pointer.startswith("/"):
        return None
    value: object = root
    for part in pointer[1:].split("/"):
        if not isinstance(value, Mapping):
            return None
        name = part.replace("~1", "/").replace("~0", "~")
        value = value.get(name)
    return value


def _message(
    key: str, bindings: Mapping[str, str], root: Mapping[str, object]
) -> ResolvedHint | None:
    args: dict[str, object] = {}
    for argument, pointer in bindings.items():
        value = resolve_pointer(root, pointer)
        if value is None:
            return None
        args[argument] = deepcopy(value)
    return {"key": key, "args": args}


def resolve_hints(hints: Sequence[Hint], context: BrewContext) -> list[ResolvedHint]:
    """Resolve hints for an available action in configuration and row order.

    Bindings are validated against the context schema by the catalog checks.
    """
    messages: list[ResolvedHint] = []
    for hint in hints:
        if hint["type"] == "text":
            message = _message(hint["key"], hint["args"], context)
            if message is not None:
                messages.append(message)
        else:
            rows = resolve_pointer(context, hint["source"])
            if isinstance(rows, list):
                for row in rows:
                    message = _message(hint["item_key"], hint["args"], row)
                    if message is not None:
                        messages.append(message)
    return messages
