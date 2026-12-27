"""Resolve stable portion references from the existing journal."""

from collections.abc import Mapping
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.brew import StartedBrew


def uses_portion_ids(brew: StartedBrew) -> bool:
    """Keep earlier pinned plans on their original operation contracts."""
    return any(
        command["name"] == "register_portion"
        for command in brew["process"].get("common_commands", [])
    )


def portion_labels(brew: StartedBrew) -> dict[str, str]:
    """Build distinct selector labels, even when two portions share a name."""
    return {
        entry["id"]: f"{entry['portion_name']} · #{index}"
        for index, entry in enumerate(
            (
                entry
                for entry in brew["journal"]
                if entry["type"] == "operation_completed"
                and entry["action"] == "register_portion"
                and "portion_name" in entry
            ),
            1,
        )
    }


def portion_parameters(brew: StartedBrew) -> dict[str, object]:
    """Offer the portion selector for a scoped operation."""
    return {"portion_required": True, "portion_options": portion_labels(brew)}


def require_portion(value: object, options: object) -> str:
    """Reject identifiers outside the current journal and action scope."""
    if (
        not isinstance(value, str)
        or not isinstance(options, Mapping)
        or value not in options
    ):
        raise ValueError("Select a portion from this brew")
    return value
