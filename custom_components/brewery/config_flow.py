"""Configuration flow for Brewery."""

from typing import Any, override

import probatio
from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    ConfigSubentryFlow,
    SubentryFlowResult,
)
from homeassistant.const import UnitOfPressure
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.selector import (
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    TextSelector,
)
from homeassistant.util import dt as dt_util

from . import DOMAIN
from .adapters.spunding import (
    INITIAL_READING,
    INITIAL_SETPOINT,
    MAX_PRESSURE,
    MEASURED_AT,
    MIN_PRESSURE,
    NAME,
    PRESSURE_LIMIT,
    PRESSURE_STEP,
    SPUNDING,
    pressure_bar,
)


class BreweryConfigFlow(ConfigFlow, domain=DOMAIN):
    """Configure Brewery."""

    @classmethod
    @override
    def async_get_supported_subentry_types(
        cls, config_entry: ConfigEntry
    ) -> dict[str, type[ConfigSubentryFlow]]:
        return {SPUNDING: SpundingConfigFlow}

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Confirm setup."""
        if user_input is not None:
            return self.async_create_entry(title="Brewery", data={})

        return self.async_show_form(step_id="user", data_schema=probatio.Schema({}))


class SpundingConfigFlow(ConfigSubentryFlow):
    """Configure one spunding device inside the Brewery entry."""

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> SubentryFlowResult:
        """Add a device and optionally seed its current values."""
        return self._configure("user", user_input)

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> SubentryFlowResult:
        """Change the configured name and declared maximum."""
        return self._configure("reconfigure", user_input)

    def _configure(
        self, step: str, user_input: dict[str, Any] | None
    ) -> SubentryFlowResult:
        subentry = self._get_reconfigure_subentry() if step == "reconfigure" else None
        fields = [MAX_PRESSURE]
        if subentry is None:
            fields.extend((INITIAL_SETPOINT, INITIAL_READING))

        defaults = {NAME: subentry.title, **subentry.data} if subentry else {}
        errors: dict[str, str] = {}
        if user_input is not None:
            defaults = user_input
            name = user_input[NAME].strip()
            if not name:
                errors[NAME] = "name_required"
            data: dict[str, Any] = dict(subentry.data) if subentry else {}
            for field in fields:
                data.pop(field, None)
                if field in user_input:
                    try:
                        data[field] = pressure_bar(user_input[field])
                    except ServiceValidationError:
                        errors[field] = "invalid_pressure"
            if not errors:
                if subentry is not None:
                    return self.async_update_and_abort(
                        self._get_entry(), subentry, title=name, data=data
                    )
                if INITIAL_READING in data:
                    data[MEASURED_AT] = dt_util.utcnow().isoformat()
                return self.async_create_entry(title=name, data=data)

        schema: dict[probatio.Marker, TextSelector | NumberSelector] = {
            probatio.Required(NAME): TextSelector(),
            **{
                probatio.Optional(field): NumberSelector(
                    NumberSelectorConfig(
                        min=MIN_PRESSURE,
                        max=PRESSURE_LIMIT,
                        step=PRESSURE_STEP,
                        mode=NumberSelectorMode.BOX,
                        unit_of_measurement=UnitOfPressure.BAR,
                        translation_key="spunding_pressure",
                    )
                )
                for field in fields
            },
        }
        return self.async_show_form(
            step_id=step,
            data_schema=self.add_suggested_values_to_schema(
                probatio.Schema(schema), defaults
            ),
            errors=errors,
        )
