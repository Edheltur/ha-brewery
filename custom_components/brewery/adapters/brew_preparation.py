"""Card projection for readiness, mash water heating and the rest schedule."""

from math import fsum
from typing import TYPE_CHECKING

from ..domain.efsm.addition_timing import (  # noqa: TID252
    author_phase,
    boil_times,
    duration_seconds,
    has_mash_water_heating,
    initial_charge,
    manual_additions,
    process_boil_time,
    recipe_ingredient,
    requires_manual_timing,
    time_only,
)
from ..domain.efsm.report_measurements import mash_water_balance  # noqa: TID252
from ..domain.quantities import Mass, is_mass  # noqa: TID252
from ..domain.tempered_volumes import (  # noqa: TID252
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
)
from .recipe_diagnostics import diagnostic_position

if TYPE_CHECKING:
    from datetime import datetime

    from ..domain.efsm.addition_timing import PlannedActionTime  # noqa: TID252
    from ..models.generated.batch import Batch  # noqa: TID252
    from ..models.generated.brew import StartedBrew  # noqa: TID252
    from ..models.generated.brew_context import BrewContext  # noqa: TID252
    from ..models.generated.vendor.beerjson.mash_step import MashStepType  # noqa: TID252
    from ..models.generated.websocket import BrewManualAddition  # noqa: TID252


def _mash_program(steps: list[MashStepType]) -> dict[str, object]:
    pauses = [
        (index, step) for index, step in enumerate(steps) if step["type"] != "sparge"
    ]
    durations = [duration_seconds(step["step_time"]) for _, step in pauses]
    rests = [
        {
            "name": step["name"],
            "source_index": index,
            "temperature": step["step_temperature"],
            "seconds": seconds,
        }
        for (index, step), seconds in zip(pauses, durations, strict=True)
    ]
    return {"rests": rests, "seconds": sum(durations)}


def stage_program(
    batch: Batch,
    brew: StartedBrew,
    stage: str,
    plan: tuple[PlannedActionTime, ...],
    context: BrewContext,
    manual_rows: list[BrewManualAddition],
) -> dict[str, object] | None:
    """Expose the relevant frozen program for the active stage."""
    if stage not in {"preparation", "mash_water_heating", "mashing"}:
        return None
    if not has_mash_water_heating(brew["process"]):
        if stage != "preparation" or not any(
            item["name"] == "mixing" for item in brew["process"]["stages"]
        ):
            return None
        return {"other_additions": _group_additions(brew, plan)}
    recipe = brew["recipe"]["beerjson"]
    steps = recipe["mash"]["mash_steps"] if "mash" in recipe else []
    if stage == "mashing":
        liters, source, _ = mash_water_balance(batch, brew)
        return {
            "mash": _mash_program(steps),
            **(
                {
                    "mash_water": {"value": liters, "unit": "l"},
                    "mash_water_source": source,
                }
                if source is not None
                else {}
            ),
        }

    water_plan = batch.get("water_plan", {})
    result: dict[str, object] = {}
    if "mash_water_volume" in water_plan:
        result["mash_water"] = water_plan["mash_water_volume"]["volume"]
    if steps and steps[0]["type"] == "infusion" and "infuse_temperature" in steps[0]:
        result["heating_temperature"] = steps[0]["infuse_temperature"]

    if stage == "mash_water_heating":
        charge = tuple(initial_charge(plan))
        masses = [
            Mass(addition.amount).magnitude_in("kg")
            for addition in charge
            if addition.kind == "malt" and is_mass(addition.amount)
        ]
        if masses:
            result["initial_grain"] = {"unit": "kg", "value": fsum(masses)}
        result["initial_other_additions"] = [
            {
                "kind": addition.kind,
                "index": addition.index,
                "name": addition.name,
                "amount": addition.amount,
            }
            for addition in charge
            if addition.kind != "malt"
        ]
        return result

    result["grain"] = context["grain"]
    result["salts"] = context["water"].get("salt_additions", [])
    sparge = water_plan.get("sparge_water_volume")
    reserve = water_plan.get("sparge_water_reserve_volume")
    if sparge is not None and reserve is not None:
        result["sparge_with_reserve"] = {
            "unit": "l",
            "value": sum(
                TemperedVolume(volume).liters_at(REFERENCE_TEMPERATURE_C)
                for volume in (sparge, reserve)
            ),
        }
    result["instruments"] = [instrument["name"] for instrument in brew["instruments"]]
    result["mash"] = _mash_program(steps)
    boil_time = process_boil_time(brew["process"], recipe)
    result["boil"] = {
        "seconds": duration_seconds(boil_time) if boil_time is not None else None,
        "additions": addition_rows(brew, plan, "boil"),
    }
    result["other_additions"] = _group_additions(brew, plan, excluded="boil")
    described = [row["position"] for row in manual_rows if row["missing_operation"]]
    result["incomplete_additions"] = any(
        row.stage is None
        and (row.addition is None or diagnostic_position(row.addition) not in described)
        for row in plan
    )
    return result


def _group_additions(
    brew: StartedBrew,
    plan: tuple[PlannedActionTime, ...],
    *,
    excluded: str | None = None,
) -> list[dict[str, object]]:
    return [
        {"stage": name, "additions": rows}
        for name in dict.fromkeys(row.stage for row in plan)
        if name is not None
        and name != excluded
        and (rows := addition_rows(brew, plan, name))
    ]


def addition_rows(
    brew: StartedBrew,
    plan: tuple[PlannedActionTime, ...],
    stage: str,
    *,
    entered_at: datetime | None = None,
) -> list[dict[str, object]]:
    """Project the same numbered positions for preparation and active controls."""
    recipe = brew["recipe"]["beerjson"]
    boil_time = process_boil_time(brew["process"], recipe)
    positions: list[dict[str, object]] = []
    for row in plan:
        addition = row.addition
        if row.stage != stage or addition is None or row.command is None:
            continue
        start, end = boil_times(row, boil_time)
        due = (
            row.due_at(entered_at)
            if entered_at is not None and stage == "boil" and start is not None
            else None
        )
        relative_step = (
            addition.timing.get("step") if time_only(addition.timing) else None
        )
        fermentable = (
            recipe_ingredient(brew, addition.kind, addition.index)
            if addition.kind in {"malt", "fermentable"}
            else None
        )
        positions.append(
            {
                "kind": addition.kind,
                "index": addition.index,
                "number": len(positions) + 1,
                "name": addition.name,
                "amount": addition.amount,
                "command": row.command,
                **({"planned_due_at": due.isoformat()} if due is not None else {}),
                **(
                    {"author_condition": addition.timing}
                    if requires_manual_timing(row, boil_time)
                    or (
                        row.non_grain
                        and (
                            row.phase == "cooling"
                            or (
                                row.phase == "mixing"
                                and addition.timing.get("use") == "add_to_mash"
                            )
                        )
                    )
                    else {}
                ),
                **(
                    {"color": fermentable["color"]}
                    if fermentable is not None
                    and addition.kind == "malt"
                    and "color" in fermentable
                    else {}
                ),
                **(
                    {"fermentable_type": fermentable["type"]}
                    if fermentable is not None and addition.kind == "fermentable"
                    else {}
                ),
                "from_start_seconds": start
                if row.phase == "boil"
                else row.elapsed_seconds,
                "phase": row.phase,
                "temperature": row.temperature,
                "step": relative_step,
                "step_offset_seconds": duration_seconds(addition.timing["time"])
                if relative_step is not None
                else None,
                "to_end_seconds": end,
            }
        )
    return positions


def manual_addition_rows(
    brew: StartedBrew, plan: tuple[PlannedActionTime, ...]
) -> list[BrewManualAddition]:
    """Project exceptions independently of numbered operations."""
    recipe = brew["recipe"]["beerjson"]
    missing = {
        (addition.kind, addition.index): addition
        for addition in manual_additions(recipe, plan)
    }
    projected = {
        (row.addition.kind, row.addition.index): row
        for row in plan
        if row.non_grain and row.addition is not None
    }
    exceptions = dict(missing)
    for identity, row in projected.items():
        addition = row.addition
        if addition is not None and addition.timing.get("use") in {
            "add_to_fermentation",
            "add_to_package",
        }:
            exceptions[identity] = addition
    for row in plan:
        addition = row.addition
        if addition is not None and addition.kind == "malt":
            if addition.amount["value"] != 0 and not is_mass(addition.amount):
                exceptions[(addition.kind, addition.index)] = addition

    rows: list[BrewManualAddition] = []
    for identity, addition in exceptions.items():
        hint: BrewManualAddition = {
            "position": diagnostic_position(addition),
            "timing": addition.timing,
            "preparation": addition.kind == "malt" and not is_mass(addition.amount),
            "missing_operation": identity in missing,
        }
        placement = projected.get(identity)
        if placement is not None and placement.phase_reason is not None:
            hint["phase_reason"] = placement.phase_reason
        phase = placement.phase if placement is not None else author_phase(addition)
        if phase is not None:
            hint["phase"] = phase
        rows.append(hint)
    return rows
