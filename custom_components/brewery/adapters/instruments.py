"""Present instrument choices and measurement forms in the shared form contract."""

from dataclasses import dataclass
from typing import TYPE_CHECKING

from ..domain.density import (  # noqa: TID252
    DensityUnavailable,
    NormalizedDensity,
    normalize_density,
    outside_recommended_temperature,
)

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping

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
                    "field": {
                        "name": "value",
                        "label_key": f"instruments.{profile['name']}.title"
                        if len(choices) == 1
                        else "brew.journal.fields.value",
                        "helper_key": f"instruments.{profile['name']}.description",
                        "required": True,
                        "selector": {
                            "number": {
                                "mode": "box",
                                "step": "any",
                                "min": profile["reading"]["minimum"],
                                "max": profile["reading"]["maximum"],
                                "unit_of_measurement": profile["unit"],
                                "unit_label_key": f"units.recipe_target.{profile['unit']}",
                            }
                        },
                    },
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
                        "label_key": "brew.journal.fields.temperature",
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
        }
    schema: list[FormSchemaField] = [instrument_field(choices), *dependent_fields]
    data: FormValues = {} if selected is None else {"instrument": selected}
    return {
        "schema": schema,
        "data": data,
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
