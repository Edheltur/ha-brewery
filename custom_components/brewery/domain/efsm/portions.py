"""Resolve stable portion references from the existing journal."""

from collections import Counter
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
    entry_counts = Counter(entry["id"] for entry in brew["journal"])
    anchor_counts = Counter(
        entry.get("portion_id")
        for entry in brew["journal"]
        if entry["type"] in {"transfer", "fermenter_preparation"}
    )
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
        if entry_counts[entry["id"]] == 1 and anchor_counts[entry["id"]] <= 1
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


def is_kettle_residual(entry: Mapping[str, object]) -> bool:
    """Identify the transfer checkpoint that belongs to the source kettle."""
    return (
        entry.get("type") == "measurement"
        and entry.get("metric") == "volume"
        and entry.get("stage") == "transfer"
        and entry.get("checkpoint") == "end"
    )
