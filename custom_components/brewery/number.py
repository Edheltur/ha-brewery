"""Manual spunding setpoint."""

from asyncio import Lock
from typing import override

from homeassistant.components.number import NumberMode, RestoreNumber
from homeassistant.config_entries import ConfigEntry, ConfigSubentry
from homeassistant.const import UnitOfPressure
from homeassistant.core import Context, HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util import dt as dt_util

from .adapters.spunding import (
    INITIAL_SETPOINT,
    MIN_PRESSURE,
    PRESSURE_LIMIT,
    PRESSURE_STEP,
    SPUNDING,
    PressureFactWriter,
    SpundingHistory,
    device_info,
    pressure_attributes,
    pressure_bar,
)
from .adapters.storage import BreweryStorage


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry[BreweryStorage],
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add one setpoint per configured spunding device."""
    history = SpundingHistory(entry.runtime_data)
    for subentry in entry.get_subentries_of_type(SPUNDING):
        async_add_entities(
            [SpundingSetpoint(subentry, history=history)],
            config_subentry_id=subentry.subentry_id,
        )


class SpundingSetpoint(RestoreNumber):
    """Report the manually entered valve setting."""

    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_translation_key = "spunding_setpoint"
    _attr_mode = NumberMode.BOX
    _attr_native_unit_of_measurement = UnitOfPressure.BAR
    _attr_native_min_value = MIN_PRESSURE
    _attr_native_max_value = PRESSURE_LIMIT
    _attr_native_step = PRESSURE_STEP

    def __init__(
        self,
        subentry: ConfigSubentry,
        write_fact: PressureFactWriter | None = None,
        *,
        history: SpundingHistory | None = None,
    ) -> None:
        self._subentry = subentry
        self._write_fact = (
            history.async_record if history and write_fact is None else write_fact
        )
        self._history = history
        self._write_lock = Lock()
        self._attr_device_info = device_info(subentry)
        self._attr_unique_id = f"{subentry.subentry_id}_setpoint"
        self._attr_native_value = subentry.data.get(INITIAL_SETPOINT)

    @override
    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        if (previous := await self.async_get_last_number_data()) is not None:
            self._attr_native_value = previous.native_value
        if (
            self._history is not None
            and (
                confirmed := await self._history.async_restore(
                    self._subentry.subentry_id, "setpoint", dt_util.utcnow()
                )
            )
            is not None
        ):
            self._attr_native_value = confirmed["pressure_bar"]

    @property
    @override
    def extra_state_attributes(self) -> dict[str, float | bool]:
        return pressure_attributes(self._subentry, self.native_value)

    @override
    async def async_set_native_value(self, value: float) -> None:
        pressure = pressure_bar(value)
        context = self._context
        async with self._write_lock:
            if self._write_fact is not None:
                await self._write_fact(
                    self._subentry.subentry_id,
                    "setpoint",
                    pressure,
                    dt_util.utcnow(),
                    context,
                )
            self._attr_native_value = pressure
            # Another call may have set the entity context while its write waited.
            self.async_set_context(context if context is not None else Context())
            self.async_write_ha_state()
