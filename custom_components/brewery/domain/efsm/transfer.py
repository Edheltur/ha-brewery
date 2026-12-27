"""Record wort transfers and derive their yield and current kettle residual."""

from datetime import datetime
from math import fsum
from typing import TYPE_CHECKING

from custom_components.brewery.domain.efsm.journal import current_end_volume_l
from custom_components.brewery.domain.quantities import temperature_c
from custom_components.brewery.domain.tempered_volumes import (
    MAX_TEMPERATURE_C,
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
)

from .portions import portion_labels, require_portion, uses_portion_ids

if TYPE_CHECKING:
    from collections.abc import Mapping

    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import (
        Brew,
        FermenterPreparation,
        StartedBrew,
        Transfer,
    )
    from custom_components.brewery.models.generated.process import Action
    from custom_components.brewery.models.generated.tempered_volume import (
        TemperedVolumeType,
    )
    from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
        TemperatureType,
    )


def transfer_name(value: object) -> str:
    """Normalize a user-supplied transfer name."""
    if not isinstance(value, str) or not (name := value.strip()):
        raise ValueError("A transfer name is required")
    return name


type FermentationAnchor = Transfer | FermenterPreparation


def transfer_pair(entry: FermentationAnchor) -> TemperedVolumeType | None:
    """Return a complete pair without filling in missing readings."""
    if entry["type"] == "transfer" and "volume" in entry:
        return entry["volume"]
    if "measured_volume" in entry and "temperature" in entry:
        return {"volume": entry["measured_volume"], "temperature": entry["temperature"]}
    return None


def transfers(brew: StartedBrew) -> list[Transfer]:
    """Read the recorded physical transfers in journal order."""
    return [
        entry
        for entry in brew["journal"]
        if entry["type"] == "transfer" and entry["stage"] == "transfer"
    ]


def fermentation_anchors(brew: StartedBrew) -> list[FermentationAnchor]:
    """Project physical transfers and direct preparation from the accepted journal."""
    return [
        entry
        for entry in brew["journal"]
        if (entry["type"] == "transfer" and entry["stage"] == "transfer")
        or entry["type"] == "fermenter_preparation"
    ]


def _stage_anchors(brew: StartedBrew, stage: str) -> list[FermentationAnchor]:
    return [entry for entry in fermentation_anchors(brew) if entry["stage"] == stage]


def validate_transfers(brew: Brew) -> None:
    """Check journal transfer fields against the pinned process and recipe."""
    if "recipe_id" in brew:
        return
    accepts_optional_readings = any(
        stage["name"] == "transfer"
        and any(
            command.get("type") == "wort_transfer"
            for command in stage.get("commands", [])
        )
        for stage in brew["process"]["stages"]
    )
    choices = yeast_names(brew)
    preparation = next(
        (
            stage
            for stage in brew["process"]["stages"]
            if stage["name"] == "prepare_in_fermenter"
        ),
        None,
    )
    if preparation is not None and (
        brew["recipe"]["beerjson"]["type"] not in {"extract", "mead"}
        or not any(
            command.get("type") == "fermenter_preparation"
            for command in preparation.get("commands", [])
        )
    ):
        raise ValueError("Invalid pinned fermenter preparation stage")
    for entry in fermentation_anchors(brew):
        if entry["type"] == "fermenter_preparation" and preparation is None:
            raise ValueError("Fermenter preparation is absent from the pinned process")
        if (
            entry["type"] == "transfer"
            and ("yeast_index" in entry) != accepts_optional_readings
        ):
            raise ValueError("Transfer fields do not match the pinned process")
        index = entry.get("yeast_index")
        if index is not None and not 0 <= index < len(choices):
            raise ValueError("Unknown pinned yeast position")


def transferred_volume_l(brew: StartedBrew) -> float | None:
    """Sum transfers at 20 °C only when every transfer has a complete pair."""
    pairs = [transfer_pair(entry) for entry in transfers(brew)]
    if not pairs or None in pairs:
        return None
    try:
        return fsum(
            TemperedVolume(pair).liters_at(REFERENCE_TEMPERATURE_C)
            for pair in pairs
            if pair is not None
        )
    except ValueError, OverflowError:
        return None


def yeast_names(brew: StartedBrew) -> list[str]:
    """Get yeast choices in pinned recipe order."""
    return [
        culture["name"]
        for culture in brew["recipe"]["beerjson"]["ingredients"].get(
            "culture_additions", []
        )
    ]


def yeast_fields(
    brew: StartedBrew, index: object, occurred_at: datetime
) -> dict[str, object]:
    """Record a pinned yeast reference and its own factual time."""
    if index is None:
        return {"yeast_index": None}
    if type(index) is not int or not 0 <= index < len(yeast_names(brew)):
        raise ValueError("Expected a yeast position from the pinned recipe")
    return {"yeast_index": index, "yeast_occurred_at": occurred_at.isoformat()}


def current_residual_l(brew: StartedBrew) -> float | None:
    """Return the end measurement if no transfer occurred after it."""
    return current_end_volume_l(brew, "transfer", invalidated_by="transfer")


def wort_temperature_default(batch: Batch, *, observed_at: datetime) -> TemperatureType:
    """Use the latest explicit reading in cooling or transfer."""
    brew = batch["brew"]
    latest: TemperatureType = {"value": REFERENCE_TEMPERATURE_C, "unit": "C"}
    if "recipe_id" in brew:
        return latest
    latest_time: datetime | None = None
    for entry in brew["journal"]:
        if entry["stage"] not in {"cooling", "transfer"} or entry.get("automatic"):
            continue
        if entry["type"] == "transfer":
            temperature = (
                entry["volume"]["temperature"]
                if "volume" in entry
                else entry.get("temperature")
            )
        elif entry["type"] == "measurement" and entry["metric"] == "volume":
            temperature = entry["value"]["temperature"]
        elif entry["type"] == "measurement" and entry["metric"] == "temperature":
            temperature = entry["value"]
        else:
            continue
        occurred_at = datetime.fromisoformat(entry["occurred_at"].upper())
        if (
            temperature is not None
            and occurred_at <= observed_at
            and (latest_time is None or occurred_at >= latest_time)
            and (0 <= temperature_c(temperature) <= MAX_TEMPERATURE_C)
        ):
            latest_time, latest = occurred_at, temperature
    return latest.copy()


def _available_portions(brew: StartedBrew) -> dict[str, object]:
    if not uses_portion_ids(brew):
        return {}
    anchored = {entry.get("portion_id") for entry in fermentation_anchors(brew)}
    return {
        "portion_required": True,
        "portion_options": {
            key: label
            for key, label in portion_labels(brew).items()
            if key not in anchored
        },
    }


class TransferHandler:
    """Record a transfer using the existing journal contract."""

    def validate(self, action: Action) -> None:
        """Check the handler is bound to a transfer action."""
        if action["type"] not in {
            "transfer",
            "wort_transfer",
            "fermenter_preparation",
            "transfer_yeast",
            "transfer_readings",
        }:
            raise ValueError("Expected a transfer action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object] | None:
        """Offer readings or yeast choices for the pinned process."""
        kind = action["type"]
        brew = context["brew"]
        if kind == "transfer_readings" or "recipe_id" in brew:
            return None
        if kind == "transfer":
            return {
                "default_temperature": wort_temperature_default(
                    context, observed_at=observed_at
                )
            }
        choices = yeast_names(brew)
        scope = _available_portions(brew)
        if kind == "fermenter_preparation":
            return {"yeast_choices": choices, **scope}
        if kind == "transfer_yeast":
            entries = [entry["id"] for entry in _stage_anchors(brew, state.stage)]
            return (
                {"yeast_choices": choices, "transfer_ids": entries} if entries else None
            )
        return {
            "yeast_choices": choices,
            **scope,
            "default_temperature": wort_temperature_default(
                context, observed_at=observed_at
            ),
        }

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Check whether at least one transfer was recorded in the stage."""
        brew = context["brew"]
        if "recipe_id" in brew:
            return False
        if action["type"] == "transfer":
            return any(
                entry["type"] == "transfer" and entry["stage"] == state.stage
                for entry in brew["journal"]
            )
        entries = _stage_anchors(brew, state.stage)
        if action["type"] == "transfer_yeast":
            return bool(entries) and all(
                entry.get("yeast_index") is not None for entry in entries
            )
        if action["type"] == "transfer_readings":
            return all(transfer_pair(entry) is not None for entry in entries)
        if action["type"] == "fermenter_preparation":
            return bool(entries) and all(
                entry.get("yeast_index") is not None for entry in entries
            )
        return bool(entries)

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
        kind = action["type"]
        brew = context["brew"]
        if "recipe_id" in brew:
            raise ValueError("Expected a started brew")
        if kind in {"wort_transfer", "fermenter_preparation"}:
            if (
                kind == "fermenter_preparation"
                and state.stage != "prepare_in_fermenter"
            ):
                raise ValueError("Expected the fermenter preparation stage")
            if payload.keys() - {
                "name",
                "measured_volume",
                "temperature",
                "yeast_index",
                "portion_id",
            }:
                raise ValueError("Unexpected transfer payload fields")
            entered = yeast_fields(brew, payload.get("yeast_index"), occurred_at)
            name = transfer_name(payload.get("name"))
            scope = _available_portions(brew)
            portion = {}
            if scope:
                portion["portion_id"] = require_portion(
                    payload.get("portion_id"), scope["portion_options"]
                )
            elif "portion_id" in payload:
                raise ValueError("This process does not use portion references")
            return {
                **payload,
                "type": "transfer" if kind == "wort_transfer" else kind,
                **entered,
                "name": name,
                **portion,
            }
        if kind == "transfer_yeast":
            if payload.keys() != {"entry_id", "yeast_index"}:
                raise ValueError("Expected a transfer and a yeast choice")
            if not any(
                entry["id"] == payload["entry_id"]
                and "yeast_index" in entry
                and (entry["yeast_index"] is None) != (payload["yeast_index"] is None)
                for entry in _stage_anchors(brew, state.stage)
            ):
                raise ValueError("The yeast confirmation is unavailable")
            return {
                "type": "transfer_yeast",
                "entry_id": payload["entry_id"],
                **yeast_fields(brew, payload["yeast_index"], occurred_at),
            }
        if kind != "transfer" or payload.keys() - {"volume", "fermentation_device_id"}:
            raise ValueError("Unexpected transfer payload fields")
        return {"type": "transfer", **payload}


def pitch_index(brew: StartedBrew, anchor: FermentationAnchor, pitch: datetime) -> int:
    """Recover the exclusive journal boundary for a pitch at the same instant."""
    if (
        anchor.get("yeast_at_recording")
        and datetime.fromisoformat(anchor["occurred_at"]) == pitch
    ):
        return next(
            index
            for index, entry in enumerate(brew["journal"])
            if entry["id"] == anchor["id"]
        )
    return next(
        (
            index + 1
            for index, entry in enumerate(brew["journal"])
            if entry["id"] == anchor.get("yeast_after_entry_id")
        ),
        0,
    )
