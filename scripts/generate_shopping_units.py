"""Generate the frontend shopping conversion factors from the BeerJSON quantities."""

import json
from pathlib import Path
from typing import get_args

from custom_components.brewery.domain.quantities import Mass, Volume
from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
    MassUnitType,
    VolumeUnitType,
)

OUTPUT = (
    Path(__file__).resolve().parents[1]
    / "frontend/shared/formatting/shopping-units.json"
)


def shopping_units() -> list[dict[str, float]]:
    """Return base magnitudes, dropping binary noise from Pint conversions."""
    return [
        {
            unit: float(
                format(Mass({"value": 1, "unit": unit}).magnitude_in("g"), ".15g")
            )
            for unit in get_args(MassUnitType.__value__)
        },
        {
            unit: float(
                format(Volume({"value": 1, "unit": unit}).magnitude_in("ml"), ".15g")
            )
            for unit in get_args(VolumeUnitType.__value__)
        },
    ]


if __name__ == "__main__":
    OUTPUT.write_text(json.dumps(shopping_units(), indent=2) + "\n", encoding="utf-8")
