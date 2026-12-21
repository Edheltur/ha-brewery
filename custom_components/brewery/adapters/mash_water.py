"""Present mash water observations in the declarative form contract."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from typing import TYPE_CHECKING

from ..domain.quantities import Volume, temperature_c
from ..domain.tempered_volumes import (
    MAX_TEMPERATURE_C,
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
    with_temperature,
)

if TYPE_CHECKING:
    from collections.abc import Mapping

    from ..models.generated.forms import FormDefinition, FormValues
    from ..models.generated.tempered_volume import TemperedVolumeType


def mash_water_form(
    *, suggested_volume: TemperedVolumeType | None = None
) -> FormDefinition:
    """Use a plan suggestion or stored reading to prefill the same form."""
    data: FormValues = {"temperature": REFERENCE_TEMPERATURE_C}
    if suggested_volume is not None:
        data = {
            "volume": Volume(suggested_volume["volume"]).magnitude_in("l"),
            "temperature": temperature_c(suggested_volume["temperature"]),
        }
    return {
        "data": data,
        "rows": [["volume", "temperature"]],
        "schema": [
            {
                "name": "volume",
                "label_key": "brew.journal.fields.volume",
                "required": True,
                "selector": {
                    "number": {
                        "mode": "box",
                        "step": "any",
                        "min": 0,
                        "unit_of_measurement": "l",
                        "unit_label_key": "units.volume.l",
                    }
                },
            },
            {
                "name": "temperature",
                "label_key": "brew.journal.fields.temperature",
                "required": True,
                "selector": {
                    "number": {
                        "mode": "box",
                        "step": "any",
                        "min": 0,
                        "max": MAX_TEMPERATURE_C,
                        "unit_of_measurement": "C",
                        "unit_label_key": "ui.form.celsius",
                    }
                },
            },
        ],
    }


def mash_water_from_form(values: Mapping[str, object]) -> dict[str, TemperedVolumeType]:
    """Build the journal command from explicitly submitted liters and Celsius."""
    volume = values.get("volume")
    temperature = values.get("temperature")
    if (
        isinstance(volume, bool)
        or not isinstance(volume, (int, float))
        or isinstance(temperature, bool)
        or not isinstance(temperature, (int, float))
    ):
        raise ValueError("Expected volume and temperature")
    reading = with_temperature({"value": volume, "unit": "l"}, temperature)
    return {"value": TemperedVolume(reading).to_dict()}
