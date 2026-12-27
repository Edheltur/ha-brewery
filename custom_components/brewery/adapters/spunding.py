"""Home Assistant adapter for manually recorded spunding pressures."""

from collections.abc import Awaitable, Callable
from datetime import datetime
from decimal import Decimal
from typing import Literal

from homeassistant.config_entries import ConfigSubentry
from homeassistant.core import Context
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import device_registry as dr

SPUNDING = "spunding"
NAME = "name"
MAX_PRESSURE = "max_pressure"
INITIAL_SETPOINT = "initial_setpoint"
INITIAL_READING = "initial_reading"
MEASURED_AT = "measured_at"
RECORD_PRESSURE = "record_spunding_pressure"
PRESSURE = "pressure"
MIN_PRESSURE = 0.0
PRESSURE_LIMIT = 10.0
PRESSURE_STEP = 0.01

# BREW-0220 resolves the active assignment and commits its fact before returning.
# The writer returns without committing a fact for a free device.
type PressureFactWriter = Callable[
    [str, Literal["setpoint", "reading"], float, datetime, Context | None],
    Awaitable[None],
]


def pressure_bar(value: float) -> float:
    """Validate a native gauge pressure."""
    if (
        isinstance(value, bool)
        or not MIN_PRESSURE <= value <= PRESSURE_LIMIT
        or Decimal(str(value)) % Decimal(str(PRESSURE_STEP))
    ):
        raise ServiceValidationError(
            translation_domain="brewery", translation_key="invalid_spunding_pressure"
        )
    return float(value)


def device_info(subentry: ConfigSubentry) -> dr.DeviceInfo:
    """Use the subentry identity for both entity platforms."""
    return dr.DeviceInfo(
        identifiers={("brewery", subentry.subentry_id)}, name=subentry.title
    )


def pressure_attributes(
    subentry: ConfigSubentry, pressure: float | None
) -> dict[str, float | bool]:
    """Expose the optional declared limit and whether this value exceeds it."""
    if (maximum := subentry.data.get(MAX_PRESSURE)) is None:
        return {}
    return {
        "declared_maximum_bar": maximum,
        "above_declared_maximum": pressure is not None and pressure > maximum,
    }
