"""Present instrument choices and measurement forms in the shared form contract."""

from collections.abc import Mapping
from dataclasses import dataclass
from math import isfinite
from typing import TYPE_CHECKING

from ..domain.density import (  # noqa: TID252
    DensityUnavailable,
    NormalizedDensity,
    normalize_density,
    outside_recommended_temperature,
)
from ..domain.quantities import temperature_c  # noqa: TID252

if TYPE_CHECKING:
    from collections.abc import Iterable

    from ..models.generated.brew import Measurement2  # noqa: TID252
    from ..models.generated.forms import (  # noqa: TID252
        DependentFormField,
        FormDefinition,
        FormField,
        FormSchemaField,
        FormValues,
        Number,
    )
    from ..models.generated.instruments import InstrumentProfile, PhInstrumentProfile  # noqa: TID252


def instrument_field(
    profiles: Iterable[InstrumentProfile | PhInstrumentProfile],
    *,
    multiple: bool = False,
) -> FormField:
    """Describe a single choice of an instrument by stable name."""
    return {
        "name": "instruments" if multiple else "instrument",
        "label_key": "ui.planning.instruments"
        if multiple
        else "brew.journal.fields.instrument",
        "required": not multiple,
        "selector": {
            "select": {
                "multiple": multiple,
                "options": [
                    {
                        "value": profile["name"],
                        "label_key": f"instruments.{profile['name']}.title",
                    }
                    for profile in profiles
                ],
            }
        },
    }


def _temperature_selector(profile: InstrumentProfile) -> Number:
    selector: Number = {
        "mode": "box",
        "step": "any",
        "unit_of_measurement": "C",
        "unit_label_key": "ui.form.celsius",
    }
    if "maximum_sample_c" in profile:
        selector["max"] = profile["maximum_sample_c"]
    return selector


def _reading_selector(profile: InstrumentProfile | PhInstrumentProfile) -> Number:
    unit = profile["unit"]
    selector: Number = {
        "mode": "box",
        "step": "any",
        "min": profile["reading"]["minimum"],
        "max": profile["reading"]["maximum"],
        "unit_of_measurement": unit,
    }
    if (
        unit == "brix"
        and profile["metric"] == "density"
        and profile["principle"] == "hydrometer"
    ):
        # The stored Brix code represents a mass fraction on this instrument.
        selector["unit_label_key"] = "units.sugar_mass_fraction"
    else:
        group = "acidity" if profile["metric"] == "ph" else "recipe_target"
        selector["unit_label_key"] = f"units.{group}.{unit}"
    return selector


def _reading_field(
    profile: InstrumentProfile | PhInstrumentProfile,
    name: str,
    *,
    label_key: str | None = None,
    required: bool = False,
) -> FormField:
    key = f"instruments.{profile['name']}"
    field: FormField = {
        "name": name,
        "label_key": label_key or f"{key}.title",
        "helper_key": f"{key}.description",
        "selector": {"number": _reading_selector(profile)},
    }
    if required:
        field["required"] = True
    return field


def density_form(
    profiles: Iterable[InstrumentProfile],
    *,
    selected: str | None,
) -> FormDefinition:
    """Describe a new density reading using instrument-dependent selectors."""
    choices = tuple(profiles)
    if not choices:
        return {"schema": [], "data": {}}
    dependent_fields: list[DependentFormField] = [
        {
            "name": "value",
            "depends_on": "instrument",
            "alternatives": [
                {
                    "value": profile["name"],
                    "field": _reading_field(
                        profile,
                        "value",
                        label_key="brew.journal.fields.value"
                        if len(choices) > 1
                        else None,
                        required=True,
                    ),
                }
                for profile in choices
            ],
        },
        {
            "name": "temperature",
            "depends_on": "instrument",
            "alternatives": [
                {
                    "value": profile["name"],
                    "field": {
                        "name": "temperature",
                        "label_key": (
                            "brew.sample.hydrometer_temperature"
                            if profile["principle"] == "hydrometer"
                            else "brew.sample.refractometer_temperature"
                        ),
                        "required": True,
                        "selector": {"number": _temperature_selector(profile)},
                    },
                }
                for profile in choices
            ],
        },
    ]
    if len(choices) == 1:
        return {
            "schema": [field["alternatives"][0]["field"] for field in dependent_fields],
            "data": {},
            "rows": [["value", "temperature"]],
        }
    schema: list[FormSchemaField] = [instrument_field(choices), *dependent_fields]
    data: FormValues = {} if selected is None else {"instrument": selected}
    return {
        "schema": schema,
        "data": data,
        "rows": [["value", "temperature"]],
        "resets": [{"field": "instrument", "targets": ["value", "temperature"]}],
    }


@dataclass(frozen=True, slots=True)
class PairedDensityAction:
    """A second reading form bound to an existing observation."""

    paired_with: str
    form: FormDefinition
    label_key: str = "ui.density.measure_with_another_instrument"


def paired_density_action(
    profiles: Iterable[InstrumentProfile],
    *,
    source_id: str,
    pair_sources: Mapping[str, list[str]],
) -> PairedDensityAction | None:
    """Build the optional action from the measurement offer for this entry."""
    names = pair_sources.get(source_id)
    if not names:
        return None
    return PairedDensityAction(
        source_id,
        density_form(
            (profile for profile in profiles if profile["name"] in names), selected=None
        ),
    )


def reason_key(reason: DensityUnavailable) -> str:
    """Map the domain result to a locale key for projection consumers."""
    return f"ui.density.{reason}"


def density_projection(
    measurement: Measurement2, profile: InstrumentProfile
) -> dict[str, float | str]:
    """Present a measurement result and its localized message keys."""
    result = normalize_density(
        measurement["value"], measurement["temperature"], profile
    )
    projection: dict[str, float | str]
    if isinstance(result, NormalizedDensity):
        projection = {"sg": result.sg}
    else:
        projection = {"reason_key": reason_key(result)}
    if outside_recommended_temperature(measurement["temperature"], profile):
        projection["warning_key"] = "ui.density.outside_recommended_temperature"
    return projection


def sample_form(
    profiles: Iterable[InstrumentProfile | PhInstrumentProfile],
    entry: Mapping[str, object] | None = None,
) -> FormDefinition:
    """Describe one optional reading of each available instrument principle."""
    form: FormDefinition = {"schema": [], "data": {}}
    profiles = tuple(profiles)
    for kind in ("hydrometer", "refractometer", "ph"):
        choices = [
            profile
            for profile in profiles
            if (
                profile["metric"] if profile["metric"] == "ph" else profile["principle"]
            )
            == kind
        ]
        if not choices:
            continue
        picker = f"{kind}_instrument"
        temperature = f"{kind}_temperature"
        if len(choices) > 1:
            select = instrument_field(choices)
            select["name"] = picker
            select["label_key"] = f"brew.sample.{kind}"
            select["required"] = False
            form["schema"].append(select)
            form.setdefault("resets", []).append(
                {
                    "field": picker,
                    "targets": [kind, temperature] if kind == "hydrometer" else [kind],
                }
            )
        fields: dict[str, list[FormField]] = {kind: []}
        if kind == "hydrometer":
            fields[temperature] = []
            form.setdefault("rows", []).append([kind, temperature])
        for profile in choices:
            fields[kind].append(_reading_field(profile, kind))
            if kind == "hydrometer" and profile["metric"] == "density":
                fields[temperature].append(
                    {
                        "name": temperature,
                        "label_key": "brew.sample.hydrometer_temperature",
                        "selector": {"number": _temperature_selector(profile)},
                    }
                )
        for name, alternatives in fields.items():
            form["schema"].append(
                alternatives[0]
                if len(choices) == 1
                else {
                    "name": name,
                    "depends_on": picker,
                    "alternatives": [
                        {"value": profile["name"], "field": field}
                        for profile, field in zip(choices, alternatives, strict=True)
                    ],
                }
            )
        original = entry.get(kind) if entry else None
        if isinstance(original, Mapping):
            if len(choices) > 1:
                form["data"][picker] = original["instrument"]
            form["data"][kind] = original["value"]["value"]
            if kind == "hydrometer":
                form["data"][temperature] = temperature_c(original["temperature"])
    return form


@dataclass
class SampleFormError(ValueError):
    """Report a server validation error at the corresponding form field."""

    field: str
    message_key: str


def sample_payload(
    values: Mapping[str, object],
    profiles: Iterable[InstrumentProfile | PhInstrumentProfile],
    entry: Mapping[str, object] | None = None,
) -> dict[str, object]:
    """Resolve server-owned scales and retain untouched original readings."""
    result: dict[str, object] = {}
    profiles = tuple(profiles)
    for kind in ("hydrometer", "refractometer", "ph"):
        reading = values.get(kind)
        if reading is None:
            continue
        choices = {
            profile["name"]: profile
            for profile in profiles
            if (
                profile["metric"] if profile["metric"] == "ph" else profile["principle"]
            )
            == kind
        }
        name = (
            next(iter(choices))
            if len(choices) == 1
            else values.get(f"{kind}_instrument")
        )
        if not isinstance(name, str) or name not in choices:
            raise ValueError(f"Expected a pinned {kind} profile")
        if (
            not isinstance(reading, int | float)
            or isinstance(reading, bool)
            or not isfinite(reading)
        ):
            raise ValueError("Expected a finite sample reading")
        original = entry.get(kind) if entry else None
        if entry and isinstance(original, Mapping) and name == original["instrument"]:
            quantity = original["value"]
        else:
            quantity = {"unit": choices[name]["unit"]}
        fields = {"instrument": name, "value": {**quantity, "value": reading}}
        if kind == "hydrometer":
            temperature = values.get(f"{kind}_temperature")
            if (
                not isinstance(temperature, int | float)
                or isinstance(temperature, bool)
                or not isfinite(temperature)
            ):
                raise SampleFormError(
                    "hydrometer_temperature", "brew.sample.temperature_required"
                )
            old = original.get("temperature") if isinstance(original, Mapping) else None
            fields["temperature"] = (
                old
                if old is not None and temperature_c(old) == temperature
                else {
                    "unit": "C",
                    "value": temperature,
                }
            )
        result[kind] = fields
    if entry is None and not result:
        raise SampleFormError("base", "brew.sample.empty")
    return result
