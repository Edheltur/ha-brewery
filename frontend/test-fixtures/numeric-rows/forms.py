"""Produce real adapter forms for the numeric-row browser matrix."""

import json
import sys
from pathlib import Path
from zoneinfo import ZoneInfo

from custom_components.brewery.adapters.brew_forms import action_form, edit_form
from custom_components.brewery.adapters.planning import _form as planning_form
from custom_components.brewery.domain.efsm import AvailableAction

CATALOG = Path("custom_components/brewery/data/instruments.json")
AS3 = "as3_0_25"
SG = "stevenson_reeves_s1500"
OPTICS = "refractometer_brix_atc_32"
PH = "ph818"
DATE = "2026-12-19T10:12:34+00:00"


def forms() -> dict:
    """Generate the offered and historical forms with representative raw readings."""
    catalog = {
        item["name"]: item for item in json.loads(CATALOG.read_text())["profiles"]
    }
    choices = [catalog[name] for name in (AS3, SG, OPTICS, PH)]
    density_profiles = {name: catalog[name] for name in (AS3, SG, OPTICS)}
    temperature = {"value": 76, "unit": "C"}
    tempered = {"volume": {"value": 35, "unit": "l"}, "temperature": temperature}
    unusual = {
        "volume": {"value": 12.34567890123456, "unit": "gal"},
        "temperature": {"value": 76.125, "unit": "F"},
    }

    def action(kind, stage, **parameters):
        return action_form(AvailableAction(kind, kind, parameters), stage)

    def history(kind, **fields):
        return edit_form(
            {"type": kind, "occurred_at": DATE, **fields},
            density_profiles,
            (),
            ZoneInfo("UTC"),
            tuple(choices),
            yeast_choices=["S-04"],
        )

    cases = {
        "mash water": action(
            "measurement",
            "mash_water_heating",
            metric="mash_water_volume",
            suggested_volume=tempered,
        ),
        "manual sparge": action(
            "portioned_addition",
            "lautering",
            manual=True,
            default_temperature=temperature,
        ),
        "top-up": action(
            "top_up_water",
            "boil",
            recommended_top_up_volume=tempered,
            default_temperature=temperature,
        ),
        "pre-boil volume": action("measurement", "lautering", metric="volume"),
        "end volume": action(
            "measurement",
            "boil",
            metric="volume",
            default_temperature=temperature,
        ),
        "wort observation": action(
            "measurement",
            "boil",
            metric="wort_observation",
            default_temperature=temperature,
        ),
        "cooling observation": action(
            "measurement",
            "cooling",
            metric="wort_observation",
            default_temperature=temperature,
        ),
        "transfer": action(
            "wort_transfer",
            "transfer",
            default_temperature=temperature,
            yeast_choices=["S-04"],
        ),
        "legacy transfer": action(
            "transfer", "transfer", default_temperature=temperature
        ),
        "kettle residual": action(
            "measurement",
            "transfer",
            metric="volume",
            default_temperature=temperature,
        ),
        "journal volume": history("measurement", metric="volume", value=unusual),
        "journal mash water": history(
            "measurement", metric="mash_water_volume", value=unusual
        ),
        "journal sparge": history("sparge_water_added", volume=unusual),
        "journal top-up": history("top_up_water_added", volume=unusual),
        "journal legacy transfer": history("transfer", volume=unusual),
        "journal transfer readings": history(
            "transfer",
            measured_volume=unusual["volume"],
            temperature=unusual["temperature"],
            yeast_index=None,
            name="Split",
        ),
        "legacy density": action(
            "measurement",
            "boil",
            metric="density",
            instruments=list(density_profiles.values()),
            default_density_instrument=AS3,
        ),
        "journal density": history(
            "measurement",
            metric="density",
            instrument=AS3,
            value={"value": 12.375, "unit": "brix"},
            temperature=unusual["temperature"],
        ),
        "journal sample": history(
            "sample",
            hydrometer={
                "instrument": AS3,
                "value": {"value": 12.375, "unit": "brix"},
                "temperature": temperature,
            },
        ),
    }
    for name, stage in (
        ("sample", "mashing"),
        ("pre-boil sample", "lautering"),
        ("end sample", "boil"),
        ("OG", "transfer"),
    ):
        cases[name] = action("measurement", stage, metric="sample", instruments=choices)
        cases[name]["data"]["hydrometer_instrument"] = AS3

    plan = planning_form((None, None, None), scaling_available=False)
    ph_names = ["mash_ph_lower", "mash_ph_upper"]
    cases["planning pH"] = {
        "schema": [field for field in plan["schema"] if field["name"] in ph_names],
        "data": plan["data"],
        "rows": [ph_names],
    }

    cases["single historical volume"] = {
        "schema": [
            {
                "name": "volume",
                "label_key": "brew.journal.fields.volume",
                "required": True,
                "selector": {
                    "number": {
                        "mode": "box",
                        "step": "any",
                        "unit_of_measurement": "gal",
                    }
                },
            }
        ],
        "data": {"volume": unusual["volume"]["value"]},
    }

    for name, form in cases.items():
        data = form["data"]
        for field in form["schema"]:
            field_name = field["name"]
            if "number" in field.get("selector", {}):
                data.setdefault(field_name, 76 if field_name == "temperature" else 35)
        if name == "transfer":
            data["name"] = "Split"
        if "sample" in name or name == "OG":
            data.update(
                hydrometer=12.375,
                hydrometer_temperature=20.125,
                refractometer=13.25,
                ph=5.5,
            )
        if name == "legacy density":
            data.update(value=12.375, temperature=20.125)
    return cases


if __name__ == "__main__":
    json.dump(forms(), sys.stdout)
