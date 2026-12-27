"""Validate corrections against the accepted stage history."""

from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

from custom_components.brewery.domain.tempered_volumes import REFERENCE_TEMPERATURE_C

from . import StageState
from .measurement import BOIL_TEMPERATURE_C
from .non_grain import is_non_grain
from .portions import portion_parameters
from .sparge import SPARGE_TEMPERATURE_C, manual_sparge_parameters
from .transfer import transfer_name, wort_temperature_default

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import StartedBrew
    from custom_components.brewery.models.generated.process import Action
    from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
        TemperatureType,
    )

    from . import ActionHandler


def _aware(moment: datetime) -> datetime:
    if moment.utcoffset() is None:
        raise ValueError("An explicit time zone is required")
    return moment.astimezone(UTC)


def _moment(value: object) -> datetime:
    if not isinstance(value, str):
        raise ValueError("Expected a journal timestamp")
    return _aware(datetime.fromisoformat(value.upper()))


def stage_intervals(
    brew: StartedBrew,
    journal: list[Mapping[str, object]],
    *,
    observed_at: datetime,
) -> dict[str, tuple[datetime, datetime]]:
    """Read stage boundaries from transition acceptance order."""
    stage = brew["process"]["initial_stage"]
    entered_at = _moment(brew["started_at"])
    observed_at = _aware(observed_at)
    intervals: dict[str, tuple[datetime, datetime]] = {}
    for entry in journal:
        if entry["type"] != "transition":
            continue
        occurred_at = _moment(entry["occurred_at"])
        target = entry["to"]
        if (
            entry["stage"] != stage
            or not isinstance(target, str)
            or not entered_at <= occurred_at <= observed_at
        ):
            raise ValueError("Invalid transition chronology")
        intervals[stage] = (entered_at, occurred_at)
        stage, entered_at = target, occurred_at
    if entered_at > observed_at:
        raise ValueError("Observation precedes the brew start")
    intervals[stage] = (entered_at, observed_at)
    return intervals


def historical_stage(
    intervals: Mapping[str, tuple[datetime, datetime]],
    stage: object,
    occurred_at: datetime,
) -> StageState:
    """Resolve a visited stage at an inclusive historical timestamp."""
    if not isinstance(stage, str) or stage not in intervals:
        raise ValueError("The stage has not been visited")
    entered_at, exited_at = intervals[stage]
    if not entered_at <= _aware(occurred_at) <= exited_at:
        raise ValueError("Journal entry is outside its stage")
    return StageState(stage, entered_at)


def validate_timeline(
    brew: StartedBrew,
    journal: list[Mapping[str, object]],
    *,
    observed_at: datetime,
) -> None:
    """Check all records after a correction, keeping their existing stages."""
    intervals = stage_intervals(brew, journal, observed_at=observed_at)
    for entry in journal:
        historical_stage(intervals, entry["stage"], _moment(entry["occurred_at"]))
        if "yeast_occurred_at" in entry:
            historical_stage(
                intervals, entry["stage"], _moment(entry["yeast_occurred_at"])
            )


def boil_addition_durations(
    brew: StartedBrew, *, observed_at: datetime
) -> dict[str, timedelta]:
    """Derive time in the boil for each recipe addition recorded there."""
    intervals = stage_intervals(brew, list(brew["journal"]), observed_at=observed_at)
    if "boil" not in intervals:
        return {}
    _, end = intervals["boil"]
    return {
        entry["id"]: end - _moment(entry["occurred_at"])
        for entry in brew["journal"]
        if entry["stage"] == "boil"
        and entry["type"] == "ingredient_added"
        and entry["ingredient_kind"] != "acid"
    }


def _validate_dose_correction(
    entry: Mapping[str, object],
    changes: Mapping[str, object],
    planned_dose: Mapping[str, object] | None,
) -> None:
    if "amount" not in changes:
        return
    original, replacement = entry.get("amount", planned_dose), changes["amount"]
    if (
        not isinstance(original, Mapping)
        or not isinstance(replacement, Mapping)
        or original.get("unit") != replacement.get("unit")
    ):
        raise ValueError("The correction changes the dose unit")


def _volume_fields(entry: Mapping[str, object]) -> tuple[str, ...]:
    if "yeast_index" in entry:
        return ("measured_volume", "temperature", "yeast_index", "yeast_occurred_at")
    return ("volume",)


def _editable_portion_fields(entry: Mapping[str, object]) -> set[str]:
    fields: set[str] = set()
    kind = entry["type"]
    if "portion_id" in entry or "portion" in entry:
        fields.add("portion_id")
    if kind == "operation_completed" and entry.get("action") == "register_portion":
        fields.add("portion_name")
    return fields


def corrected_entry(
    entry: Mapping[str, object],
    changes: Mapping[str, object],
    *,
    occurred_at: datetime | None,
    planned_dose: Mapping[str, object] | None = None,
) -> dict[str, object]:
    """Apply a patch restricted to editable fields of the stored fact."""
    kind = entry["type"]
    editable = (
        {"text", "name", "amount"} if kind == "gravity_ingredient_added" else {"text"}
    )
    if kind == "measurement":
        editable.add("value")
        if entry["metric"] in {"volume", "density"}:
            editable.add("checkpoint")
        if entry["metric"] == "density":
            editable.update(("instrument", "temperature"))
    elif kind == "sample":
        editable.update(("checkpoint", "hydrometer", "refractometer", "ph"))
    elif kind in {
        "mash_water_added",
        "sparge_water_added",
        "top_up_water_added",
        "transfer",
        "fermenter_preparation",
    }:
        editable.update(_volume_fields(entry))
        editable.update(
            {"name"} if kind in {"transfer", "fermenter_preparation"} else ()
        )
    elif kind == "ingredient_added":
        editable.add("amount")
        editable.update(("actual_hop",) if entry["ingredient_kind"] == "hop" else ())
        _validate_dose_correction(entry, changes, planned_dose)
    elif kind == "boil_conditions":
        editable.update(("power_w", "lid_open"))
    editable.update(_editable_portion_fields(entry))
    if changes.keys() - editable:
        raise ValueError("The correction changes an immutable field")

    updated = _copy_with_yeast_order(entry, changes, occurred_at)
    if kind == "sample":
        _invalidate_wcf_on_profile_change(entry, changes, updated)
    for key, value in changes.items():
        if value is None and key in {
            "text",
            "checkpoint",
            "measured_volume",
            "temperature",
            "yeast_occurred_at",
            "actual_hop",
        }:
            updated.pop(key, None)
        elif kind == "sample" and key in {"hydrometer", "refractometer", "ph"}:
            _patch_sample_reading(updated, key, value)
        else:
            updated[key] = (
                transfer_name(value) if key in {"name", "portion_name"} else value
            )
    if occurred_at is not None:
        if kind == "transition":
            raise ValueError("An accepted transition's timestamp cannot be changed")
        _aware(occurred_at)
        updated["occurred_at"] = occurred_at.isoformat()
    validate_note(updated)
    return updated


def _copy_with_yeast_order(
    entry: Mapping[str, object],
    changes: Mapping[str, object],
    occurred_at: datetime | None,
) -> dict[str, object]:
    updated = dict(entry)
    if {"yeast_index", "yeast_occurred_at"} & changes.keys() or occurred_at is not None:
        updated.pop("yeast_at_recording", None)
        updated.pop("yeast_after_entry_id", None)
    return updated


def _invalidate_wcf_on_profile_change(
    entry: Mapping[str, object],
    changes: Mapping[str, object],
    updated: dict[str, object],
) -> None:
    if "hydrometer" in entry and "refractometer" in entry:
        for key in ("hydrometer", "refractometer"):
            previous, patch = entry[key], changes.get(key)
            if (
                isinstance(previous, Mapping)
                and isinstance(patch, Mapping)
                and (
                    "instrument" in patch
                    and previous["instrument"] != patch["instrument"]
                )
            ):
                updated["wcf_pair_broken"] = True


def _patch_sample_reading(updated: dict[str, object], key: str, value: object) -> None:
    if not isinstance(value, Mapping) or not value:
        raise ValueError("A sample correction cannot remove a reading")
    previous = updated.get(key, {})
    if not isinstance(previous, Mapping):
        raise ValueError("Invalid stored sample reading")
    if key != "hydrometer" and "temperature" in value:
        raise ValueError("This sample reading does not accept a temperature")
    updated[key] = {**previous, **value}


def validate_note(entry: Mapping[str, object]) -> None:
    """Require a non-blank standalone note."""
    if entry["type"] == "note":
        value = entry.get("text")
        if not isinstance(value, str) or not value.strip():
            raise ValueError("A note requires text")


def historical_parameters(
    action: Action,
    state: StageState,
    batch: Batch,
    handler: ActionHandler[Batch, Mapping[str, object], Mapping[str, object]],
    *,
    occurred_at: datetime,
) -> Mapping[str, object] | None:
    """Offer historical fields without live progress gating or suggested doses."""
    match action["type"]:
        case "transfer_yeast" | "transfer_readings":
            return None
        case "portioned_addition":
            return manual_sparge_parameters()
        case "top_up_water":
            brew = batch["brew"]
            return {
                "default_temperature": {"value": REFERENCE_TEMPERATURE_C, "unit": "C"},
                **(
                    portion_parameters(brew)
                    if "recipe_id" not in brew and is_non_grain(brew)
                    else {}
                ),
            }
        case _:
            return handler.offer(action, state, batch, observed_at=occurred_at)


def historical_action_fields(
    action: Action,
    state: StageState,
    batch: Batch,
    payload: Mapping[str, object],
    handler: ActionHandler[Batch, Mapping[str, object], Mapping[str, object]],
    *,
    occurred_at: datetime,
) -> Mapping[str, object]:
    """Build a missing fact using the historical context and actual quantities."""
    kind = action["type"]
    if kind in {"transfer_yeast", "transfer_readings"}:
        raise ValueError("Use the transfer correction for historical yeast")
    brew = batch["brew"]
    if (
        "recipe_id" not in brew
        and is_non_grain(brew)
        and kind
        in {
            "register_portion",
            "confirm_og_basis",
            "clarify_steeping",
            "record_steeping",
            "measurement",
            "top_up_water",
            "gravity_ingredient",
        }
    ):
        offered = historical_parameters(
            action, state, batch, handler, occurred_at=occurred_at
        )
        if offered is None:
            raise ValueError("The operation was unavailable at that time")
        return handler.execute(
            action, state, batch, payload, parameters=offered, occurred_at=occurred_at
        )
    return _legacy_historical_fields(
        action, state, batch, payload, handler, occurred_at=occurred_at
    )


def _legacy_historical_fields(
    action: Action,
    state: StageState,
    batch: Batch,
    payload: Mapping[str, object],
    handler: ActionHandler[Batch, Mapping[str, object], Mapping[str, object]],
    *,
    occurred_at: datetime,
) -> Mapping[str, object]:
    kind = action["type"]
    parameters: Mapping[str, object] = {}
    if kind == "recipe_addition":
        offered = historical_parameters(
            action, state, batch, handler, occurred_at=occurred_at
        )
        if offered is None:
            raise ValueError("No matching recipe addition remains")
        parameters = offered
    elif kind == "measurement":
        measurement: Mapping[str, object] = action["parameters"]
        if (
            measurement["metric"] in {"volume", "mash_water_volume"}
            and state.stage != "lautering"
            and not measurement.get("temperature_input")
        ):
            if payload.keys() != {"value"}:
                raise ValueError("Expected the measured volume")
            temperature: TemperatureType = {
                "value": REFERENCE_TEMPERATURE_C,
                "unit": "C",
            }
            if measurement["metric"] == "volume":
                if state.stage == "boil":
                    temperature = {"value": BOIL_TEMPERATURE_C, "unit": "C"}
                elif state.stage in {"cooling", "transfer"}:
                    temperature = wort_temperature_default(
                        batch, observed_at=occurred_at
                    )
            return {
                "type": "measurement",
                **measurement,
                "value": _tempered_payload(payload["value"], temperature),
            }
    elif (
        kind in {"portioned_addition", "top_up_water", "transfer"}
        and "volume" in payload
    ):
        parameters = {"manual": True} if kind == "portioned_addition" else {}
        temperature = {"value": REFERENCE_TEMPERATURE_C, "unit": "C"}
        if kind == "portioned_addition":
            temperature = {"value": SPARGE_TEMPERATURE_C, "unit": "C"}
        elif kind == "transfer":
            temperature = wort_temperature_default(batch, observed_at=occurred_at)
        payload = {
            **payload,
            "volume": _tempered_payload(payload["volume"], temperature),
        }
    elif kind == "portioned_addition":
        parameters = {"manual": True}
    return handler.execute(
        action, state, batch, payload, parameters=parameters, occurred_at=occurred_at
    )


def _tempered_payload(value: object, temperature: TemperatureType) -> object:
    if isinstance(value, Mapping) and value.keys() == {"value", "unit"}:
        return {"volume": value, "temperature": temperature}
    return value
