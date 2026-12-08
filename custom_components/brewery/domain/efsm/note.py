"""Record a standalone brew note."""

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import datetime

    from custom_components.brewery.models.generated.process import Action

    from . import StageState


def note_fields(payload: Mapping[str, object]) -> Mapping[str, object]:
    """Validate and build a standalone note fact."""
    text = payload.get("text")
    if payload.keys() != {"text"} or not isinstance(text, str) or not text.strip():
        raise ValueError("A note requires text")
    return {"type": "note", "text": text}


class NoteHandler:
    """Build a note from a non-blank text payload."""

    def validate(self, action: Action) -> None:
        """Check the handler is bound to a note action."""
        if action["type"] != "note":
            raise ValueError("Expected a note action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: object,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object]:
        """Offer a free-text input."""
        return {}

    def is_complete(self, action: Action, state: StageState, context: object) -> bool:
        """A note has no stage completion condition."""
        return True

    def execute(
        self,
        action: Action,
        state: StageState,
        context: object,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        """Record the submitted note."""
        return note_fields(payload)
