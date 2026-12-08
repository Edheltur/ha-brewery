"""Present the boil conditions pair in the shared declarative form."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from typing import TYPE_CHECKING

from ..domain.efsm.boil_conditions import boil_conditions

if TYPE_CHECKING:
    from collections.abc import Mapping

    from ..domain.efsm.boil_conditions import BoilConditions
    from ..models.generated.forms import FormDefinition, FormValues


def boil_conditions_form(
    defaults: Mapping[str, object] | None = None,
) -> FormDefinition:
    """Build the same fields for a new observation or an existing journal fact."""
    data: FormValues = {}
    if defaults:
        conditions = boil_conditions(
            {key: defaults[key] for key in ("power_w", "lid_open") if key in defaults}
        )
        data = {
            "power_w": conditions["power_w"],
            "lid_open": "open" if conditions["lid_open"] else "closed",
        }
    return {
        "data": data,
        "schema": [
            {
                "name": "power_w",
                "label_key": "brew.journal.fields.power_w",
                "required": True,
                "selector": {
                    "number": {
                        "mode": "box",
                        "min": 0,
                        "step": "any",
                        "unit_of_measurement": "W",
                        "unit_label_key": "units.power.W",
                    }
                },
            },
            {
                "name": "lid_open",
                "label_key": "brew.journal.fields.lid_open",
                "required": True,
                "selector": {
                    "select": {
                        "options": [
                            {
                                "value": position,
                                "label_key": f"brew.journal.fields.lid_position_{position}",
                            }
                            for position in ("open", "closed")
                        ]
                    }
                },
            },
        ],
    }


def boil_conditions_from_form(values: Mapping[str, object]) -> BoilConditions:
    """Convert the explicit lid choice and validate the resulting command."""
    position = values.get("lid_open")
    if position not in ("open", "closed"):
        raise ValueError("Expected an explicit lid position")
    return boil_conditions(
        {"power_w": values.get("power_w"), "lid_open": position == "open"}
    )
