"""Record wort transfers and derive their yield and current kettle residual."""

from datetime import datetime
from math import fsum
from typing import TYPE_CHECKING

from custom_components.brewery.domain.quantities import temperature_c
from custom_components.brewery.domain.tempered_volumes import (
    MAX_TEMPERATURE_C,
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
)

if TYPE_CHECKING:
    from collections.abc import Mapping

    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import StartedBrew
    from custom_components.brewery.models.generated.process import Action
    from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
        TemperatureType,
    )


def transferred_volume_l(brew: StartedBrew) -> float:
    """Sum actual transfers in liters at 20 °C."""
    return fsum(
        TemperedVolume(entry["volume"]).liters_at(REFERENCE_TEMPERATURE_C)
        for entry in brew["journal"]
        if entry["stage"] == "transfer" and entry["type"] == "transfer"
    )


def current_residual_l(brew: StartedBrew) -> float | None:
    """Return the end measurement if no transfer occurred after it."""
    latest_time: datetime | None = None
    residual: float | None = None
    for entry in brew["journal"]:
        if entry["stage"] != "transfer":
            continue
        if entry["type"] == "transfer":
            value = None
        elif (
            entry["type"] == "measurement"
            and entry["metric"] == "volume"
            and entry.get("checkpoint") == "end"
        ):
            value = TemperedVolume(entry["value"]).liters_at(REFERENCE_TEMPERATURE_C)
        else:
            continue
        occurred_at = datetime.fromisoformat(entry["occurred_at"].upper())
        if latest_time is None or occurred_at >= latest_time:
            latest_time, residual = occurred_at, value
    return residual


def wort_temperature_default(batch: Batch, *, observed_at: datetime) -> TemperatureType:
    """Use the latest explicit reading in cooling or transfer."""
    brew = batch["brew"]
    latest: TemperatureType = {"value": REFERENCE_TEMPERATURE_C, "unit": "C"}
    if "recipe_id" in brew:
        return latest
    latest_time: datetime | None = None
    for entry in brew["journal"]:
        if entry["stage"] not in {"cooling", "transfer"}:
            continue
        if entry["type"] == "transfer":
            temperature = entry["volume"]["temperature"]
        elif entry["type"] == "measurement" and entry["metric"] == "volume":
            temperature = entry["value"]["temperature"]
        elif entry["type"] == "measurement" and entry["metric"] == "temperature":
            temperature = entry["value"]
        else:
            continue
        occurred_at = datetime.fromisoformat(entry["occurred_at"].upper())
        if (
            occurred_at <= observed_at
            and (latest_time is None or occurred_at >= latest_time)
            and (0 <= temperature_c(temperature) <= MAX_TEMPERATURE_C)
        ):
            latest_time, latest = occurred_at, temperature
    return latest.copy()


class TransferHandler:
    """Record a transfer using the existing journal contract."""

    def validate(self, action: Action) -> None:
        """Check the handler is bound to a transfer action."""
        if action["type"] != "transfer":
            raise ValueError("Expected a transfer action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object]:
        """Offer manual entry of the transferred volume and optional device."""
        return {
            "default_temperature": wort_temperature_default(
                context, observed_at=observed_at
            )
        }

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Check whether at least one transfer was recorded in the stage."""
        brew = context["brew"]
        return "recipe_id" not in brew and any(
            entry["type"] == "transfer" and entry["stage"] == state.stage
            for entry in brew["journal"]
        )

    def execute(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        """Build a transfer entry for validation by the brew journal."""
        if payload.keys() - {"volume", "fermentation_device_id"}:
            raise ValueError("Unexpected transfer payload fields")
        return {"type": "transfer", **payload}
