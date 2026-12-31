"""Fresh brew facts shared by the report, export and fermentation tests."""

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l
from scripts.catalog_validation.schemas import SCHEMAS
from tests.schema_support import stock_example


def measurement_process() -> dict:
    """Load a fresh copy of the process with separate measurement commands."""
    return json.loads(
        (
            Path(__file__).parent
            / "fixtures"
            / "process-with-separate-measurements.json"
        ).read_text(encoding="utf-8")
    )


BREW_START = datetime(2026, 12, 9, 10, tzinfo=UTC)


def quantity(value: float, unit: str) -> dict[str, object]:
    return {"value": value, "unit": unit}


def boil_and_cooling_sugar():
    """Two one-kilogram sugar doses at boil minute 50 and cooling start."""
    return [
        {
            "name": name,
            "type": "sugar",
            "color": quantity(0, "EBC"),
            "amount": quantity(1, "kg"),
            "yield": {"fine_grind": quantity(80, "%")},
            "timing": {"use": "add_to_boil", **timing},
        }
        for name, timing in (
            ("Boil sugar", {"time": quantity(10, "min")}),
            (
                "Cooling sugar",
                {"time": quantity(0, "min"), "duration": quantity(3, "min")},
            ),
        )
    ]


def tempered_volume_at(liters_at_20: float, temperature: float) -> dict[str, object]:
    return {
        "volume": quantity(recalculate_volume_l(liters_at_20, 20, temperature), "l"),
        "temperature": quantity(temperature, "C"),
    }


def journal_entry(
    minute: int, stage: str, kind: str, **fields: object
) -> dict[str, object]:
    return {
        "stage": stage,
        "type": kind,
        "occurred_at": (BREW_START + timedelta(minutes=minute)).isoformat(),
        **fields,
    }


def boil_readings(
    minute: int, checkpoint: str, liters: float, sg: float
) -> list[dict[str, object]]:
    return [
        journal_entry(
            minute,
            "boil",
            "measurement",
            metric="volume",
            value=tempered_volume_at(liters, 100),
            checkpoint=checkpoint,
        ),
        journal_entry(
            minute,
            "boil",
            "measurement",
            metric="density",
            value=quantity(sg, "sg"),
            checkpoint=checkpoint,
            instrument="hydrometer_sg_20c",
            temperature=quantity(20, "C"),
        ),
    ]


def completed_brew_batch() -> dict:
    recipe = stock_example("recipe.json")
    recipe["beerjson"].update(
        boil={"boil_time": quantity(60, "min")},
        original_gravity=quantity(1.06, "sg"),
    )
    data = SCHEMAS.parent / "data"
    instruments = json.loads((data / "instruments.json").read_text())["profiles"]
    entries = [
        journal_entry(1, "preparation", "transition", to="mashing"),
        journal_entry(
            2,
            "mashing",
            "measurement",
            metric="mash_water_volume",
            value=tempered_volume_at(21, 65),
        ),
        journal_entry(
            3,
            "mashing",
            "ingredient_added",
            ingredient_kind="malt",
            recipe_addition_index=0,
        ),
        journal_entry(
            4, "mashing", "measurement", metric="ph", value=quantity(5.5, "pH")
        ),
        journal_entry(
            5,
            "mashing",
            "ingredient_added",
            ingredient_kind="acid",
            ingredient="citric_acid",
            amount=quantity(500, "mg"),
        ),
        journal_entry(61, "mashing", "transition", to="lautering"),
        journal_entry(
            65, "lautering", "sparge_water_added", volume=tempered_volume_at(8, 80)
        ),
        journal_entry(70, "lautering", "transition", to="pre_boil"),
        journal_entry(72, "pre_boil", "transition", to="boil"),
        *boil_readings(72, "start", 25, 1.048),
        journal_entry(73, "boil", "boil_conditions", power_w=2400, lid_open=True),
        journal_entry(
            100, "boil", "top_up_water_added", volume=tempered_volume_at(2, 20)
        ),
        journal_entry(131, "boil", "boil_conditions", power_w=0, lid_open=False),
        journal_entry(
            131,
            "boil",
            "measurement",
            id="hydro_sample",
            metric="density",
            value=quantity(1.054, "sg"),
            instrument="hydrometer_sg_20c",
            temperature=quantity(20, "C"),
        ),
        journal_entry(
            132,
            "boil",
            "measurement",
            metric="density",
            value=quantity(13.9, "brix"),
            instrument="refractometer_brix_atc_32",
            temperature=quantity(20, "C"),
            paired_with="hydro_sample",
        ),
        *boil_readings(132, "end", 22, 1.054),
        journal_entry(132, "boil", "transition", to="cooling"),
        journal_entry(
            154,
            "cooling",
            "measurement",
            metric="temperature",
            value=quantity(68, "F"),
        ),
        journal_entry(
            134,
            "cooling",
            "measurement",
            metric="temperature",
            value=quantity(80, "C"),
        ),
        journal_entry(155, "cooling", "transition", to="transfer"),
        journal_entry(156, "transfer", "transfer", volume=tempered_volume_at(20, 25)),
        journal_entry(
            158,
            "transfer",
            "sample",
            checkpoint="end",
            hydrometer={
                "instrument": "hydrometer_sg_20c",
                "value": quantity(1.05, "sg"),
                "temperature": quantity(20, "C"),
            },
        ),
        journal_entry(
            160,
            "transfer",
            "measurement",
            metric="volume",
            checkpoint="end",
            value=tempered_volume_at(0, 20),
        ),
        journal_entry(161, "transfer", "transition", to="completed"),
    ]
    batch = stock_example("batch.json")
    batch["brew"] = {
        "started_at": BREW_START.isoformat(),
        "planned_at": BREW_START.isoformat(),
        "recipe": recipe,
        "journal": [
            {"id": f"entry_{index}", **entry} for index, entry in enumerate(entries)
        ],
        "process": measurement_process(),
        "instruments": [
            i
            for i in instruments
            if i["name"] in {"hydrometer_sg_20c", "refractometer_brix_atc_32"}
        ],
    }
    transfer = next(
        stage
        for stage in batch["brew"]["process"]["stages"]
        if stage["name"] == "transfer"
    )
    transfer["commands"].append(
        {
            "name": "measure_og_sample",
            "type": "measurement",
            "parameters": {"metric": "sample", "checkpoint": "end"},
            "on_stage_exit": "warn",
        }
    )
    return batch


def completed_brew_with_mash_water_on_heating() -> dict:
    batch = completed_brew_batch()
    batch["water_plan"] = {
        "mash_water_volume": tempered_volume_at(40, 20),
        "sparge_water_volume": tempered_volume_at(8, 20),
        "sparge_water_reserve_volume": tempered_volume_at(0, 20),
    }
    brew = batch["brew"]
    stages = brew["process"]["stages"]
    mashing = next(stage for stage in stages if stage["name"] == "mashing")
    [measurement] = [
        action
        for action in mashing["commands"]
        if action["name"] == "confirm_mash_water"
    ]
    mashing["commands"].remove(measurement)
    preparation = stages[0]
    [transition] = [
        action for action in preparation["commands"] if action.get("to") == "mashing"
    ]
    transition["to"] = "mash_water_heating"
    stages.insert(
        1,
        {
            "name": "mash_water_heating",
            "commands": [measurement, {"name": "start_mashing", "to": "mashing"}],
        },
    )
    journal = brew["journal"]
    journal[0]["to"] = "mash_water_heating"
    journal[1]["stage"] = "mash_water_heating"
    journal.insert(
        2,
        journal_entry(
            2, "mash_water_heating", "transition", id="start_mashing", to="mashing"
        ),
    )
    return batch


def magnum_reconstruction_recipe(recipe):
    """Populate the shared recipe for the Magnum calculation reconstruction."""
    temperature = {"unit": "C", "value": 65}
    recipe["mash"] = {
        "name": "Mash",
        "grain_temperature": temperature,
        "mash_steps": [
            {
                "name": kind,
                "type": kind,
                "step_temperature": temperature,
                "step_time": {"value": 10, "unit": "min"},
                "amount": {"value": volume, "unit": "l"},
            }
            for kind, volume in (("infusion", 23), ("sparge", 17))
        ],
    }
    recipe.update(
        name="Magnum reconstruction",
        type="all grain",
        batch_size={"value": 25, "unit": "l"},
        original_gravity={"value": 1.072, "unit": "sg"},
        boil={
            "boil_time": {"value": 60, "unit": "min"},
            "pre_boil_size": {"value": 31.5, "unit": "l"},
        },
    )
    recipe["ingredients"]["hop_additions"] = [
        {
            "name": "Magnum",
            "form": "pellet",
            "alpha_acid": {"value": 13.1, "unit": "%"},
            "amount": {"value": 29.5, "unit": "g"},
            "timing": {
                "use": "add_to_boil",
                "time": {"value": 60, "unit": "min"},
            },
        }
    ]
    recipe["ingredients"]["fermentable_additions"].append(
        {
            "name": "Lactose",
            "color": {"value": 0, "unit": "EBC"},
            "type": "sugar",
            "amount": {"value": 560, "unit": "g"},
            "yield": {"fine_grind": {"value": 100, "unit": "%"}},
            "timing": {
                "use": "add_to_boil",
                "time": {"value": 10, "unit": "min"},
            },
        }
    )
    return recipe


def magnum_reconstruction_package():
    """Return the Magnum package inputs used for planning and refinement."""
    dates = {
        field: {
            "value": f"2026-{month}",
            "precision": "month",
            "source": "reported",
        }
        for field, month in (
            ("industrial_packed", "10"),
            ("retail_repacked", "11"),
        )
    }
    return {
        "name": "Magnum",
        "observed_on": "2026-12-30",
        "declared_aa_pct": 13.1,
        "form": {"kind": "pellet", "source": "reported"},
        "growing_origin": {"country_code": "DE"},
        # Synthetic exact day reproducing the former Dec 1–30 midpoint.
        "purchased": {
            "value": "2026-12-15",
            "precision": "day",
            "source": "reported",
        },
        "harvest_year": {"value": 2026, "source": "reported"},
        "retail_storage": {"temperature_c": 4},
        "home_storage": {"temperature_c": -18, "packaging": "vacuum"},
        **dates,
    }
