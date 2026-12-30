"""Last manual spunding gauge reading."""

from asyncio import Lock, Task
from typing import Any, override

from homeassistant.components.sensor import (
    RestoreSensor,
    SensorDeviceClass,
    SensorEntity,
)
from homeassistant.config_entries import ConfigEntry, ConfigSubentry
from homeassistant.const import UnitOfPressure
from homeassistant.core import Context, HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util import dt as dt_util

from .adapters.hop_catalog import SIGNAL as HOP_CATALOG_SIGNAL
from .adapters.spunding import (
    INITIAL_READING,
    MEASURED_AT,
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
    """Add one gauge reading per configured spunding device."""
    async_add_entities([HopPackageCount(entry)])
    history = SpundingHistory(entry.runtime_data)
    for subentry in entry.get_subentries_of_type(SPUNDING):
        async_add_entities(
            [SpundingReading(subentry, history=history)],
            config_subentry_id=subentry.subentry_id,
        )


class HopPackageCount(SensorEntity):
    """Count complete, validated hop passports in the current storage."""

    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_translation_key = "hop_packages_count"
    entity_id = "sensor.brewery_hop_packages_count"
    _attr_available = False

    def __init__(self, entry: ConfigEntry[BreweryStorage]) -> None:
        self._attr_unique_id = f"{entry.entry_id}_hop_packages_count"
        self._storage = entry.runtime_data
        self._task: Task[None] | None = None

    @override
    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self.async_on_remove(
            async_dispatcher_connect(self.hass, HOP_CATALOG_SIGNAL, self._refresh)
        )
        self.async_on_remove(self._cancel_refresh)
        await self._read_count()

    @callback
    def _cancel_refresh(self) -> None:
        if self._task is not None:
            self._task.cancel()

    @callback
    def _refresh(self) -> None:
        self._cancel_refresh()
        self._task = self.hass.async_create_task(
            self._update_count(), eager_start=False
        )

    async def _read_count(self) -> None:
        snapshot = await self._storage.hop_catalog.snapshot()
        rows = snapshot.packages
        self._attr_available = rows is not None
        self._attr_native_value = None if rows is None else len(rows)

    async def _update_count(self) -> None:
        previous = self.native_value, self.available
        await self._read_count()
        if previous != (self.native_value, self.available):
            self.async_write_ha_state()


class SpundingReading(RestoreSensor):
    """Report the last explicitly entered reading and its timestamp."""

    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_translation_key = "spunding_reading"
    _attr_device_class = SensorDeviceClass.PRESSURE
    _attr_native_unit_of_measurement = UnitOfPressure.BAR
    _attr_suggested_unit_of_measurement = UnitOfPressure.BAR
    _attr_suggested_display_precision = 2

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
        self._attr_unique_id = f"{subentry.subentry_id}_reading"
        self._pressure: float | None = subentry.data.get(INITIAL_READING)
        self._measured_at: str | None = subentry.data.get(MEASURED_AT)

    @property
    @override
    def native_value(self) -> float | None:
        return self._pressure

    @override
    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        if (previous := await self.async_get_last_sensor_data()) is not None:
            value = previous.native_value
            self._pressure = float(value) if isinstance(value, (int, float)) else None
            if (state := await self.async_get_last_state()) is not None:
                self._measured_at = state.attributes.get(MEASURED_AT)
        if (
            self._history is not None
            and (
                confirmed := await self._history.async_restore(
                    self._subentry.subentry_id, "reading", dt_util.utcnow()
                )
            )
            is not None
        ):
            self._pressure = confirmed["pressure_bar"]
            self._measured_at = confirmed["at"]

    @property
    @override
    def extra_state_attributes(self) -> dict[str, Any]:
        attributes: dict[str, Any] = pressure_attributes(self._subentry, self._pressure)
        if self._measured_at is not None:
            attributes[MEASURED_AT] = self._measured_at
        return attributes

    async def async_record_pressure(self, pressure: float) -> None:
        """Record a new manual reading at the current server time."""
        pressure = pressure_bar(pressure)
        context = self._context
        async with self._write_lock:
            measured_at = dt_util.utcnow()
            if self._write_fact is not None:
                committed_at = await self._write_fact(
                    self._subentry.subentry_id,
                    "reading",
                    pressure,
                    measured_at,
                    context,
                )
                if committed_at is not None:
                    measured_at = committed_at
            self._pressure = pressure
            self._measured_at = measured_at.isoformat()
            # Another call may have set the entity context while its write waited.
            self.async_set_context(context if context is not None else Context())
            self.async_write_ha_state()
