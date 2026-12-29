"""Home Assistant adapter for manually recorded spunding pressures."""

from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from datetime import datetime
from decimal import Decimal
from typing import TYPE_CHECKING, Literal

from homeassistant.config_entries import ConfigSubentry
from homeassistant.core import Context
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import device_registry as dr
from homeassistant.util import dt as dt_util

from ..documents.carbonation_sessions import (  # noqa: TID252
    AssignmentConflict,
    CarbonationSessions,
    LivePressureRequest,
)
from ..documents.schema_loader import packaged_loader  # noqa: TID252

if TYPE_CHECKING:
    from ..models.generated.batch import CarbonationLivePressure  # noqa: TID252
    from .storage import BreweryStorage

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
# The timestamp also orders state-only writes to free devices.
type PressureFactWriter = Callable[
    [str, Literal["setpoint", "reading"], float, datetime, Context | None],
    Awaitable[datetime | None],
]


LIVE_PRESSURE_REQUEST: ContextVar[LivePressureRequest | None] = ContextVar(
    "brewery_live_pressure_request", default=None
)


class SpundingHistory:
    """Bridge the native HA entities to the batch transaction."""

    def __init__(self, storage: BreweryStorage) -> None:
        self._storage = storage

    async def async_record(
        self,
        source_id: str,
        kind: Literal["setpoint", "reading"],
        pressure: float,
        at: datetime,
        _context: Context | None,
    ) -> datetime:
        """Persist a confirmed change after HA grants entity control."""
        request = LIVE_PRESSURE_REQUEST.get()
        versions = self._storage.assignments
        submitted_version = versions.current(source_id) if request is None else None

        def assignment_unchanged() -> bool:
            return (
                submitted_version is not None
                and versions.current(source_id) == submitted_version
            )

        try:
            return await self._storage.async_run(
                lambda store: CarbonationSessions(
                    store, packaged_loader()
                ).record_pressure(
                    source_id,
                    kind,
                    pressure,
                    at,
                    request=request,
                    clock=dt_util.utcnow,
                    assignment_unchanged=assignment_unchanged
                    if request is None
                    else None,
                )
            )
        except AssignmentConflict as error:
            if request is not None:
                raise
            raise ServiceValidationError(
                translation_domain="brewery",
                translation_key="spunding_assignment_changed",
            ) from error

    async def async_restore(
        self, source_id: str, kind: Literal["setpoint", "reading"], at: datetime
    ) -> CarbonationLivePressure | None:
        """Read a recovery value without recording a measurement."""
        return await self._storage.async_run(
            lambda store: CarbonationSessions(
                store, packaged_loader()
            ).restored_pressure(source_id, kind, at)
        )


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
