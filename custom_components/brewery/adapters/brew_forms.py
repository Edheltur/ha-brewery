"""Forms and input mapping for actions and journal edits."""

# ruff: noqa: TID252
from collections.abc import Mapping
from datetime import datetime
from math import isfinite
from typing import TYPE_CHECKING, cast, get_args

from ..domain.efsm.portions import is_kettle_residual
from ..domain.quantities import temperature_c
from ..models.generated.vendor.beerjson.measureable_units import VolumeUnitType
from .boil_conditions import boil_conditions_form, boil_conditions_from_form
from .instruments import density_form, sample_form, sample_payload
from .mash_water import mash_water_form, mash_water_from_form

if TYPE_CHECKING:
    from zoneinfo import ZoneInfo

    from ..domain.efsm import AvailableAction
    from ..models.generated.forms import (
        FormDefinition,
        FormField,
        FormOption,
        FormSelector,
        Number,
    )
    from ..models.generated.instruments import InstrumentProfile, PhInstrumentProfile
    from ..models.generated.tempered_volume import TemperedVolumeType
    from ..models.generated.vendor.beerjson.measureable_units import TemperatureType

_VOLUME_UNITS = get_args(VolumeUnitType.__value__)
_ACIDS = {"citric_acid": "mg", "lactic_acid_80_percent": "ml"}
_INDEX = "recipe_addition_index"
_VOLUME_FACTS = {
    "mash_water_added",
    "sparge_water_added",
    "top_up_water_added",
    "transfer",
    "fermenter_preparation",
}


def field(name: str, selector: FormSelector, *, required: bool = True) -> FormField:
    """Build a field using the shared journal terminology."""
    return {
        "name": name,
        "label_key": f"brew.journal.fields.{name}",
        "required": required,
        "selector": selector,
    }


def _anchor_name_field(kind: str, *, required: bool = True) -> FormField:
    control = field("name", {"text": {}}, required=required)
    if kind == "fermenter_preparation":
        control["label_key"] = "brew.journal.fields.fermenter_name"
    return control


def _select(name: str, options: Mapping[str, str]) -> FormField:
    return field(
        name,
        {
            "select": {
                "options": [
                    {"value": value, "label_key": label}
                    for value, label in options.items()
                ]
            }
        },
    )


def _number(name: str, unit: str = "", label: str = "") -> FormField:
    number: Number = {"mode": "box", "step": "any"}
    if unit:
        number["unit_of_measurement"] = unit
    if label:
        number["unit_label_key"] = label
    return field(name, {"number": number})


def _quantity(
    form: FormDefinition,
    name: str,
    original: object,
    unit: str,
    labels: str,
    units: tuple[str, ...] = (),
    *,
    label_key: str | None = None,
) -> None:
    control = _number(name) if units else _number(name, unit, f"{labels}.{unit}")
    if label_key:
        control["label_key"] = label_key
    form["schema"].append(control)
    if units:
        form["schema"].append(
            _select(f"{name}_unit", {u: f"{labels}.{u}" for u in units})
        )
        form["data"][f"{name}_unit"] = unit
    if isinstance(original, Mapping):
        form["data"][name] = original["value"]
        if units:
            form["data"][f"{name}_unit"] = original["unit"]


def _volume_temperature_rows(form: FormDefinition, name: str, *, edit: bool) -> None:
    if edit:
        form["rows"] = [[name, f"{name}_unit"], ["temperature", "temperature_unit"]]
    else:
        form["rows"] = [[name, "temperature"]]


def _volume(
    form: FormDefinition,
    name: str,
    original: object = None,
    *,
    temperature: object = None,
    edit: bool = False,
) -> None:
    pair = original if isinstance(original, Mapping) else {}
    _quantity(
        form,
        name,
        pair.get("volume"),
        "l",
        "units.volume",
        _VOLUME_UNITS if edit else (),
        label_key="brew.journal.fields.volume",
    )
    if edit or temperature is not None:
        reading = pair.get("temperature", temperature)
        if not edit and reading is not None:
            reading = {
                "value": temperature_c(cast("TemperatureType", reading)),
                "unit": "C",
            }
        _quantity(
            form,
            "temperature",
            reading,
            "C",
            "units.temperature",
            ("C", "F") if edit else (),
        )
        _volume_temperature_rows(form, name, edit=edit)


def _yeast_selector(choices: list[str], *, allow_unpitched: bool) -> FormField:
    options: list[FormOption] = [
        {
            "value": str(index),
            "label": name,
            "label_key": "brew.journal.fields.yeast_index",
        }
        for index, name in enumerate(choices)
    ]
    if allow_unpitched:
        options.insert(
            0, {"value": "none", "label_key": "brew.journal.fields.yeast_unpitched"}
        )
    return field(
        "yeast_index", {"select": {"options": options}}, required=not allow_unpitched
    )


def _transfer_readings(
    form: FormDefinition, entry: Mapping[str, object], *, edit: bool = False
) -> None:
    temperature = entry.get("temperature")
    if not edit and temperature is not None:
        temperature = {
            "value": temperature_c(cast("TemperatureType", temperature)),
            "unit": "C",
        }
    _quantity(
        form,
        "volume",
        entry.get("measured_volume"),
        "l",
        "units.volume",
        _VOLUME_UNITS if edit else (),
    )
    _quantity(
        form,
        "temperature",
        temperature,
        "C",
        "units.temperature",
        ("C", "F") if edit else (),
    )
    for control in form["schema"]:
        if "selector" in control and control["name"] in {"volume", "temperature"}:
            control["required"] = False
    _volume_temperature_rows(form, "volume", edit=edit)


def _yeast_index(value: object, choices: list[str]) -> int | None:
    if value is None or value == "none":
        return None
    if not isinstance(value, str) or value not in map(str, range(len(choices))):
        raise ValueError("Expected a pinned yeast position")
    return int(value)


def _optional_transfer_readings(values: Mapping[str, object]) -> dict[str, object]:
    return {
        key: _reading(values, name, values.get(f"{name}_unit", unit))
        if values.get(name) is not None and values[name] != ""
        else None
        for key, name, unit in (
            ("measured_volume", "volume", "l"),
            ("temperature", "temperature", "C"),
        )
    }


def _dose(acid: str) -> FormField:
    unit = _ACIDS[acid]
    group = "mass" if unit == "mg" else "volume"
    return _number("amount", unit, f"units.{group}.{unit}")


def _wort_observation(form: FormDefinition, params: Mapping[str, object]) -> None:
    form["schema"].append(
        {
            **_number("value", "l", "units.volume.l"),
            "label_key": "brew.journal.fields.volume",
            "required": False,
        }
    )
    default = cast("TemperatureType | None", params.get("default_temperature"))
    _quantity(
        form,
        "temperature",
        {"value": temperature_c(default), "unit": "C"} if default is not None else None,
        "C",
        "units.temperature",
    )
    _volume_temperature_rows(form, "value", edit=False)


def _measurement_form(params: Mapping[str, object], stage: str) -> FormDefinition:
    form: FormDefinition = {"schema": [], "data": {}}
    metric = params["metric"]
    if metric == "sample":
        return sample_form(
            cast(
                "list[InstrumentProfile | PhInstrumentProfile]",
                params["instruments"],
            )
        )
    if metric == "density":
        return density_form(
            cast("list[InstrumentProfile]", params["instruments"]),
            selected=cast("str | None", params["default_density_instrument"]),
        )
    if metric == "mash_water_volume":
        return mash_water_form(
            suggested_volume=cast(
                "TemperedVolumeType | None", params.get("suggested_volume")
            )
        )
    if metric == "volume":
        _volume(
            form,
            "value",
            params.get("suggested_volume"),
            temperature=params.get("default_temperature"),
        )
        if (
            stage == "lautering" or params.get("temperature_input")
        ) and "rows" not in form:
            _quantity(form, "temperature", None, "C", "units.temperature")
            _volume_temperature_rows(form, "value", edit=False)
    elif metric == "wort_observation":
        _wort_observation(form, params)
    elif metric == "temperature":
        _quantity(form, "value", None, "C", "units.temperature")
    else:
        form["schema"].append(_number("value"))
    return form


def _portion_field(options: object) -> FormField:
    labels = cast("Mapping[str, str]", options)
    return {
        **field(
            "portion_id",
            {
                "select": {
                    "options": [
                        {
                            "value": identity,
                            "label": label,
                            "label_key": "brew.journal.fields.portion",
                        }
                        for identity, label in labels.items()
                    ]
                }
            },
        ),
        "label_key": "brew.journal.fields.portion",
    }


def _water_action_fields(form: FormDefinition, action: AvailableAction) -> None:
    params = action.parameters
    if action.action_type != "portioned_addition" or params.get("manual"):
        _volume(
            form,
            "volume",
            params.get("recommended_top_up_volume"),
            temperature=params["default_temperature"],
        )
    if action.action_type == "top_up_water" and params.get("portion_required"):
        form["schema"].append(field("from_reserve", {"boolean": {}}, required=False))
    if action.action_type == "transfer":
        form["schema"].append(
            field("fermentation_device_id", {"text": {}}, required=False)
        )


def action_form(action: AvailableAction, stage: str) -> FormDefinition:  # noqa: C901
    """Describe inputs using parameters supplied by the executor."""
    params = action.parameters
    form: FormDefinition = {"schema": [], "data": {}}
    match action.action_type:
        case "measurement":
            form = _measurement_form(params, stage)
        case "wort_transfer" | "fermenter_preparation":
            form["schema"].append(_anchor_name_field(action.action_type))
            _transfer_readings(form, {"temperature": params.get("default_temperature")})
            form["schema"].append(
                _yeast_selector(
                    cast("list[str]", params["yeast_choices"]), allow_unpitched=True
                )
            )
            form["data"]["yeast_index"] = "none"
        case "transfer_yeast":
            form["schema"].append(
                _yeast_selector(
                    cast("list[str]", params["yeast_choices"]), allow_unpitched=False
                )
            )
        case "gravity_ingredient":
            ingredient = field("name", {"text": {}})
            ingredient["label_key"] = "brew.journal.fields.ingredient"
            if stage == "boil":
                ingredient["helper_key"] = "brew.messages.add_extract_help"
            form["schema"].extend((ingredient, _number("amount", "g")))
        case "portioned_addition" | "transfer" | "top_up_water":
            _water_action_fields(form, action)
        case "recipe_addition":
            form["schema"].append(
                _select(
                    _INDEX,
                    {
                        str(i): "brew.journal.fields.recipe_addition_index"
                        for i in cast(
                            "tuple[int, ...]", params["recipe_addition_indices"]
                        )
                    },
                )
            )
        case "acid_addition":
            form["schema"].extend(
                (
                    _select(
                        "ingredient",
                        {acid: f"brew.acids.{acid}.title" for acid in _ACIDS},
                    ),
                    {
                        "name": "amount",
                        "depends_on": "ingredient",
                        "alternatives": [
                            {"value": acid, "field": _dose(acid)} for acid in _ACIDS
                        ],
                    },
                )
            )
            form["resets"] = [{"field": "ingredient", "targets": ["amount"]}]
        case "boil_conditions":
            return boil_conditions_form(params)
        case "register_portion":
            form["schema"].append(field("portion_name", {"text": {}}))
        case "confirm_og_basis":
            form["schema"].append(field("comparable", {"boolean": {}}))
            form["data"]["comparable"] = False
        case "clarify_steeping" | "record_steeping":
            positions = cast("Mapping[str, str]", params["grain_positions"])
            choice = field(
                "ingredient_index",
                {
                    "select": {
                        "options": [
                            {
                                "value": index,
                                "label": name,
                                "label_key": "brew.journal.fields.ingredient_index",
                            }
                            for index, name in positions.items()
                        ]
                    }
                },
            )
            form["schema"].append(choice)
            if action.action_type == "clarify_steeping":
                form["schema"].extend(
                    (
                        field("suitable", {"boolean": {}}),
                        {**_number("temperature_c", "°C"), "required": False},
                        {**_number("duration_seconds", "s"), "required": False},
                    )
                )
        case "note":
            form["schema"].append(field("text", {"text": {"multiline": True}}))
    if params.get("portion_required"):
        control = _portion_field(params.get("portion_options"))
        if action.action_type == "top_up_water":
            control["required"] = False
        form["schema"].insert(0, control)
    return form


def add_time(form: FormDefinition, moment: datetime, zone: ZoneInfo) -> None:
    """Use HA local wall time for the shared datetime selector."""
    form["schema"].insert(0, field("occurred_at", {"datetime": {}}))
    form["data"]["occurred_at"] = (
        moment.astimezone(zone).replace(tzinfo=None).isoformat(timespec="seconds")
    )


def _edit_transfer_form(
    form: FormDefinition,
    entry: Mapping[str, object],
    yeast_choices: list[str],
    zone: ZoneInfo,
) -> None:
    _transfer_readings(form, entry, edit=True)
    form["schema"].append(_yeast_selector(yeast_choices, allow_unpitched=True))
    index = entry["yeast_index"]
    form["data"]["yeast_index"] = "none" if index is None else str(index)
    form["schema"].append(field("yeast_occurred_at", {"datetime": {}}, required=False))
    if isinstance(moment := entry.get("yeast_occurred_at"), str):
        form["data"]["yeast_occurred_at"] = (
            datetime.fromisoformat(moment)
            .astimezone(zone)
            .replace(tzinfo=None)
            .isoformat(timespec="seconds")
        )


def _volume_edit_control(
    form: FormDefinition,
    entry: Mapping[str, object],
    yeast_choices: list[str] | None,
    zone: ZoneInfo,
) -> None:
    if entry["type"] in {"transfer", "fermenter_preparation"}:
        form["schema"].append(
            _anchor_name_field(entry["type"], required="name" in entry)
        )
        if "name" in entry:
            form["data"]["name"] = cast("str", entry["name"])
    if "yeast_index" in entry:
        _edit_transfer_form(form, entry, yeast_choices or [], zone)
    else:
        _volume(form, "volume", entry["volume"], edit=True)


def _edit_density_form(
    entry: Mapping[str, object], profiles: Mapping[str, InstrumentProfile]
) -> FormDefinition:
    """Keep the original temperature unit in a historical density reading."""
    form = density_form(profiles.values(), selected=cast("str", entry["instrument"]))
    temperature = form["schema"].pop() if form["schema"] else None
    if "resets" in form:
        form["resets"][0]["targets"].append("temperature_unit")
    form["data"]["value"] = cast("Mapping[str, float]", entry["value"])["value"]
    _quantity(
        form,
        "temperature",
        entry["temperature"],
        "C",
        "units.temperature",
        ("C", "F"),
    )
    reading = _number("temperature")
    if temperature and "alternatives" in temperature:
        for alternative in temperature["alternatives"]:
            label_key = alternative["field"]["label_key"]
            alternative["field"] = {**reading, "label_key": label_key}
        form["schema"][-2] = temperature
    elif temperature and "label_key" in temperature:
        reading["label_key"] = temperature["label_key"]
        form["schema"][-2] = reading
    return form


def _edit_portion_fields(
    form: FormDefinition,
    entry: Mapping[str, object],
    portions: Mapping[str, str] | None,
) -> None:
    if "portion_name" in entry:
        form["schema"].append(field("portion_name", {"text": {}}))
        form["data"]["portion_name"] = cast("str", entry["portion_name"])
    if (
        portions
        and not is_kettle_residual(entry)
        and ("portion_id" in entry or "portion" in entry)
    ):
        form["schema"].insert(0, _portion_field(portions))
        if entry.get("portion_id") in portions:
            form["data"]["portion_id"] = cast("str", entry["portion_id"])


def _compatible_checkpoints(
    entry: Mapping[str, object],
    checkpoints: tuple[str | None, ...],
    portions: Mapping[str, str] | None,
) -> tuple[str | None, ...]:
    if (
        portions is not None
        and entry.get("stage") == "transfer"
        and entry.get("metric") == "volume"
    ):
        return tuple(
            point
            for point in checkpoints
            if (point == "end") == is_kettle_residual(entry)
        )
    return checkpoints


def edit_form(
    entry: Mapping[str, object],
    profiles: Mapping[str, InstrumentProfile],
    checkpoints: tuple[str | None, ...],
    zone: ZoneInfo,
    sample_profiles: tuple[InstrumentProfile | PhInstrumentProfile, ...] = (),
    *,
    dose: Mapping[str, object] | None = None,
    yeast_choices: list[str] | None = None,
    portions: Mapping[str, str] | None = None,
) -> FormDefinition:
    """Describe editable fields using the original reading and units."""
    kind = entry["type"]
    form: FormDefinition = {"schema": [], "data": {}}
    if kind == "sample":
        form = sample_form(sample_profiles, entry)
    elif kind == "boil_conditions":
        form = boil_conditions_form(entry)
    elif kind in _VOLUME_FACTS:
        _volume_edit_control(form, entry, yeast_choices, zone)
    elif kind == "gravity_ingredient_added":
        form["schema"].extend(
            (
                {
                    **field("name", {"text": {}}),
                    "label_key": "brew.journal.fields.ingredient",
                },
                _number("amount", "g"),
            )
        )
        form["data"].update(
            name=cast("str", entry["name"]),
            amount=cast("Mapping[str, float]", entry["amount"])["value"],
        )
    elif kind == "ingredient_added" and entry["ingredient_kind"] == "acid":
        form["schema"].append(_dose(cast("str", entry["ingredient"])))
        form["data"]["amount"] = cast("Mapping[str, float]", entry["amount"])["value"]
    elif kind == "ingredient_added" and dose is not None:
        form["schema"].append(
            {**_number("amount", str(dose["unit"])), "required": "amount" in entry}
        )
        if "amount" in entry:
            form["data"]["amount"] = cast("float", dose["value"])
    elif kind == "measurement":
        metric = entry["metric"]
        if metric in {"volume", "mash_water_volume"}:
            _volume(form, "value", entry["value"], edit=True)
        elif metric == "density":
            form = _edit_density_form(entry, profiles)
        elif metric == "temperature":
            _quantity(
                form, "value", entry["value"], "C", "units.temperature", ("C", "F")
            )
        else:
            _quantity(form, "value", entry["value"], "pH", "units.acidity")
    _edit_portion_fields(form, entry, portions)
    checkpoints = _compatible_checkpoints(entry, checkpoints, portions)
    if len(checkpoints) > 1:
        form["schema"].append(
            _select(
                "checkpoint",
                {
                    point
                    or "intermediate": f"brew.checkpoints.{point or 'intermediate'}.title"
                    for point in checkpoints
                },
            )
        )
        form["data"]["checkpoint"] = cast(
            "str", entry.get("checkpoint", "intermediate")
        )
    form["schema"].append(
        field("text", {"text": {"multiline": True}}, required=kind == "note")
    )
    if "text" in entry:
        form["data"]["text"] = cast("str", entry["text"])
    if kind != "transition":
        add_time(
            form,
            datetime.fromisoformat(cast("str", entry["occurred_at"]).upper()),
            zone,
        )
    return form


def _reading(
    values: Mapping[str, object], name: str, unit: object
) -> dict[str, object]:
    value = values.get(name)
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not isfinite(value)
    ):
        raise ValueError(f"Expected a finite {name}")
    return {"value": value, "unit": unit}


def _tempered(values: Mapping[str, object], name: str) -> dict[str, object]:
    return {
        "volume": _reading(values, name, values.get(f"{name}_unit", "l")),
        "temperature": _reading(
            values, "temperature", values.get("temperature_unit", "C")
        ),
    }


def _density(
    values: Mapping[str, object], profiles: Mapping[str, InstrumentProfile]
) -> dict[str, object]:
    instrument = values.get(
        "instrument", next(iter(profiles)) if len(profiles) == 1 else None
    )
    if not isinstance(instrument, str) or instrument not in profiles:
        raise ValueError("Expected an available instrument")
    return {
        "instrument": instrument,
        "value": _reading(values, "value", profiles[instrument]["unit"]),
        "temperature": _reading(
            values, "temperature", values.get("temperature_unit", "C")
        ),
    }


def _measurement_payload(
    params: Mapping[str, object], stage: str, values: Mapping[str, object]
) -> dict[str, object]:
    match params["metric"]:
        case "sample":
            return sample_payload(
                values,
                cast(
                    "list[InstrumentProfile | PhInstrumentProfile]",
                    params["instruments"],
                ),
            )
        case "wort_observation":
            result: dict[str, object] = {
                "temperature": _reading(values, "temperature", "C")
            }
            if values.get("value") not in (None, ""):
                result["volume"] = _reading(values, "value", "l")
            return result
        case "volume" if stage == "boil" and not params.get("temperature_input"):
            return {"value": _reading(values, "value", "l")}
        case "mash_water_volume":
            return dict(mash_water_from_form(values))
        case "volume":
            return {"value": _tempered(values, "value")}
        case "density":
            return _density(
                values,
                {
                    p["name"]: p
                    for p in cast("list[InstrumentProfile]", params["instruments"])
                },
            )
        case "temperature":
            return {"value": _reading(values, "value", "C")}
        case _:
            return {"value": _reading(values, "value", "pH")}


def _transfer_action_payload(
    action: AvailableAction, values: Mapping[str, object]
) -> dict[str, object]:
    parameters = action.parameters
    index = _yeast_index(
        values.get("yeast_index"), cast("list[str]", parameters["yeast_choices"])
    )
    if action.action_type in {"wort_transfer", "fermenter_preparation"}:
        return {
            **{
                key: value
                for key, value in _optional_transfer_readings(values).items()
                if value is not None
            },
            "yeast_index": index,
            "name": values.get("name"),
        }
    if "yeast_index" not in values or values.get("entry_id") not in cast(
        "list[str]", parameters["transfer_ids"]
    ):
        raise ValueError("Expected a transfer and yeast choice")
    return {"entry_id": values["entry_id"], "yeast_index": index}


def action_payload(
    action: AvailableAction, stage: str, values: Mapping[str, object]
) -> dict[str, object]:
    """Convert component values to a domain command."""
    params = action.parameters
    fields = {control["name"] for control in action_form(action, stage)["schema"]}
    if params.get("metric") == "density":
        fields.add("instrument")
    if action.action_type == "transfer_yeast":
        fields.add("entry_id")
    if values.keys() - fields:
        raise ValueError("Unexpected action fields")
    if action.action_type == "measurement":
        payload = _measurement_payload(
            params,
            stage,
            {key: value for key, value in values.items() if key != "portion_id"},
        )
    else:
        payload = _operation_payload(action, values)
    if params.get("portion_required"):
        payload["portion_id"] = values.get("portion_id")
    return payload


def _operation_payload(
    action: AvailableAction, values: Mapping[str, object]
) -> dict[str, object]:
    params = action.parameters
    match action.action_type:
        case "wort_transfer" | "fermenter_preparation" | "transfer_yeast":
            return _transfer_action_payload(action, values)
        case "gravity_ingredient":
            return {
                "name": values.get("name"),
                "amount": _reading(values, "amount", "g"),
            }
        case "portioned_addition" | "top_up_water" | "transfer":
            if action.action_type == "portioned_addition" and not params.get("manual"):
                return {}
            result: dict[str, object] = {"volume": _tempered(values, "volume")}
            if action.action_type == "transfer" and values.get(
                "fermentation_device_id"
            ):
                result["fermentation_device_id"] = values["fermentation_device_id"]
            if values.get("from_reserve") is True:
                result["from_reserve"] = True
            return result
        case "acid_addition":
            ingredient = values.get("ingredient")
            if not isinstance(ingredient, str) or ingredient not in _ACIDS:
                raise ValueError("Expected an acid form")
            return {
                "ingredient": ingredient,
                "amount": _reading(values, "amount", _ACIDS[ingredient]),
            }
        case "recipe_addition":
            index = values.get(_INDEX)
            if not isinstance(index, str) or index not in map(
                str, cast("tuple[int, ...]", params["recipe_addition_indices"])
            ):
                raise ValueError("Expected an available recipe position")
            return {_INDEX: int(index)}
        case "boil_conditions":
            return dict(boil_conditions_from_form(values))
        case "note":
            return {"text": values.get("text")}
        case _:
            return dict(values)


def _actual_recipe_dose(
    dose: Mapping[str, object], values: Mapping[str, object]
) -> dict[str, object]:
    actual = _reading(values, "amount", dose["unit"])
    if cast("float", actual["value"]) < 0:
        raise ValueError("A recipe addition dose cannot be negative")
    return actual


def _edit_transfer_payload(
    values: Mapping[str, object], yeast_choices: list[str]
) -> dict[str, object]:
    result = _optional_transfer_readings(values)
    index = _yeast_index(values.get("yeast_index"), yeast_choices)
    result["yeast_index"] = index
    if index is None:
        result["yeast_occurred_at"] = None
    elif "yeast_occurred_at" in values:
        moment = values["yeast_occurred_at"]
        if (
            not isinstance(moment, str)
            or datetime.fromisoformat(moment).utcoffset() is None
        ):
            raise ValueError("An explicit yeast timestamp is required")
        result["yeast_occurred_at"] = datetime.fromisoformat(moment).isoformat()
    return result


def _volume_edit_payload(
    entry: Mapping[str, object],
    values: Mapping[str, object],
    yeast_choices: list[str] | None,
) -> dict[str, object]:
    result: dict[str, object] = (
        _edit_transfer_payload(values, yeast_choices or [])
        if "yeast_index" in entry
        else {"volume": _tempered(values, "volume")}
    )
    if entry["type"] in {"transfer", "fermenter_preparation"} and "name" in values:
        result["name"] = values["name"]
    return result


def edit_payload(  # noqa: C901
    entry: Mapping[str, object],
    values: Mapping[str, object],
    profiles: Mapping[str, InstrumentProfile],
    form: FormDefinition,
    sample_profiles: tuple[InstrumentProfile | PhInstrumentProfile, ...] = (),
    *,
    dose: Mapping[str, object] | None = None,
    yeast_choices: list[str] | None = None,
) -> dict[str, object]:
    """Build one patch from all editable values in the form."""
    fields = {control["name"] for control in form["schema"]}
    if entry.get("metric") == "density":
        fields.add("instrument")
    if values.keys() - fields or "occurred_at" in values:
        raise ValueError("Unexpected correction fields")
    kind = entry["type"]
    text = values.get("text")
    if text is not None and not isinstance(text, str):
        raise ValueError("A journal comment must be text")
    portion_patch = {
        key: values[key]
        for key in ("portion_id", "portion_name")
        if key in values and values[key] != entry.get(key)
    }
    if kind == "sample":
        patch = sample_payload(
            {key: value for key, value in values.items() if key != "portion_id"},
            sample_profiles,
            entry,
        )
        if "text" in values:
            patch["text"] = text or None
        if "checkpoint" in values:
            patch["checkpoint"] = (
                None if values["checkpoint"] == "intermediate" else values["checkpoint"]
            )
        return {**patch, **portion_patch}
    result: dict[str, object] = {"text": text or None, **portion_patch}
    if kind == "boil_conditions":
        result.update(boil_conditions_from_form(values))
    elif kind == "gravity_ingredient_added":
        result.update(name=values.get("name"), amount=_reading(values, "amount", "g"))
    elif kind in _VOLUME_FACTS:
        result.update(_volume_edit_payload(entry, values, yeast_choices))
    elif kind == "ingredient_added" and entry["ingredient_kind"] == "acid":
        result["amount"] = _reading(
            values, "amount", _ACIDS[cast("str", entry["ingredient"])]
        )
    elif kind == "ingredient_added" and dose is not None and "amount" in values:
        result["amount"] = _actual_recipe_dose(dose, values)
    elif kind == "measurement":
        metric = entry["metric"]
        if metric in {"volume", "mash_water_volume"}:
            result["value"] = _tempered(values, "value")
        elif metric == "density":
            result.update(_density(values, profiles))
        else:
            result["value"] = _reading(
                values,
                "value",
                values.get("value_unit", "C" if metric == "temperature" else "pH"),
            )
        if "checkpoint" in values:
            result["checkpoint"] = (
                None if values["checkpoint"] == "intermediate" else values["checkpoint"]
            )
    return {key: value for key, value in result.items() if value != entry.get(key)}
