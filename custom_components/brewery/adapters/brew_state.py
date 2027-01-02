"""Project a single stored brew revision for the Lovelace card."""

# ruff: noqa: TID252
from dataclasses import asdict
from datetime import datetime
from math import isfinite
from typing import TYPE_CHECKING, TypedDict, cast

from ..documents.hop_projection import project_brew
from ..domain.calculations.brew_context import build_brew_context
from ..domain.calculations.kettle_volume import planned_post_boil_l
from ..domain.density import (
    DensityUnavailable,
    NormalizedDensity,
    density_profiles,
    outside_recommended_temperature,
)
from ..domain.efsm import AvailableTransition, StageState
from ..domain.efsm.addition_timing import (
    boil_times,
    build_action_time_plan,
    process_boil_time,
    recipe_dose,
    recipe_ingredient,
)
from ..domain.efsm.brew_report import cooling_history, cooling_rate
from ..domain.efsm.hints import resolve_hints
from ..domain.efsm.journal import restore_stage
from ..domain.efsm.journal_corrections import (
    boil_addition_durations,
    historical_stage,
    stage_intervals,
)
from ..domain.efsm.portions import portion_labels, uses_portion_ids
from ..domain.efsm.report_measurements import journal_order, observed_density
from ..domain.efsm.sparge import sparge_progress
from ..domain.efsm.transfer import (
    current_residual_l,
    transfer_pair,
    transferred_volume_l,
    yeast_names,
)
from ..domain.quantities import Volume
from ..domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
    recalculate_volume_l,
)
from .brew_forms import action_form, add_time, edit_form
from .brew_preparation import addition_rows, manual_addition_rows, stage_program
from .hop_refinement import CurrentForecast, project_refinement
from .instruments import density_projection, reason_key

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping
    from zoneinfo import ZoneInfo

    from ..documents.brew_journal import BrewJournal
    from ..domain.efsm import AvailableAction
    from ..domain.efsm.addition_timing import PlannedActionTime
    from ..domain.efsm.transfer import FermentationAnchor
    from ..domain.storage.sqlite import StoredDocument
    from ..models.generated.batch import Batch
    from ..models.generated.brew import StartedBrew
    from ..models.generated.brew_context import BrewContext
    from ..models.generated.forms import FormDefinition
    from ..models.generated.tempered_volume import TemperedVolumeType


class ActionView(TypedDict):
    """Card-facing action with its declarative form."""

    name: str
    action_type: str
    parameters: Mapping[str, object]
    form: FormDefinition


def started(batch: Batch) -> StartedBrew:
    """Narrow a batch already loaded through BrewJournal."""
    return project_brew(batch, cast("StartedBrew", batch["brew"]))


def action_view(action: AvailableAction, stage: str, brew: StartedBrew) -> ActionView:
    """Expose the offered action and its typed form."""
    form = action_form(action, stage)
    if action.action_type == "wort_transfer":
        form["data"]["name"] = brew["recipe"]["beerjson"]["name"]
    if action.action_type == "recipe_addition":
        for control in form["schema"]:
            if "selector" not in control or "select" not in control["selector"]:
                continue
            for option in control["selector"]["select"]["options"]:
                ingredient = recipe_ingredient(
                    brew,
                    cast("str", action.parameters["ingredient_kind"]),
                    int(option["value"]),
                )
                if ingredient is not None:
                    option["label"] = str(ingredient["name"])
    return {
        "name": action.name,
        "action_type": action.action_type,
        "parameters": action.parameters,
        "form": form,
    }


def historical_view(
    journal: BrewJournal,
    current: StoredDocument[Batch],
    stage: str,
    occurred_at: datetime,
    observed_at: datetime,
    zone: ZoneInfo,
) -> dict[str, object]:
    """Project missing actions at the selected factual time and visited stage."""
    batch = current.payload
    brew = started(batch)
    intervals = stage_intervals(brew, list(brew["journal"]), observed_at=observed_at)
    state = historical_stage(intervals, stage, occurred_at)
    views = []
    for action in journal.historical_commands(batch, state, occurred_at=occurred_at):
        view = action_view(action, stage, brew)
        add_time(view["form"], occurred_at, zone)
        views.append(view)
    return {"revision": current.revision, "stage": stage, "actions": views}


def _project_volume_and_yeast(
    view: dict[str, object], brew: StartedBrew, entry: Mapping[str, object]
) -> None:
    pair = None
    if entry["type"] in {"transfer", "fermenter_preparation"}:
        transfer = cast("FermentationAnchor", entry)
        pair = transfer_pair(transfer)
        if (yeast_index := transfer.get("yeast_index")) is not None:
            view["yeast_name"] = yeast_names(brew)[yeast_index]
    elif entry["type"] in {
        "mash_water_added",
        "sparge_water_added",
        "top_up_water_added",
    }:
        pair = cast("TemperedVolumeType", entry["volume"])
    elif entry["type"] == "measurement" and entry["metric"] in {
        "volume",
        "mash_water_volume",
    }:
        pair = cast("TemperedVolumeType", entry["value"])
    if pair is not None:
        try:
            view["volume_at_20_c_l"] = TemperedVolume(pair).liters_at(
                REFERENCE_TEMPERATURE_C
            )
        except ValueError:
            if entry.get("metric") != "mash_water_volume":
                raise
            # HA's JSON encoder limits integer tokens to 64 bits. Keep the
            # original reading available for correction as a finite number.
            value = float(pair["volume"]["value"])
            view["entry"] = {
                **entry,
                "value": {
                    **pair,
                    "volume": {**pair["volume"], "value": value},
                },
            }
            cast("FormDefinition", view["form"])["data"]["value"] = value


def _recipe_notes(batch: Batch, brew: StartedBrew) -> dict[str, object] | None:
    recipe = brew["recipe"]["beerjson"]
    profiles: tuple[
        tuple[
            str, Mapping[str, object], tuple[str, ...], tuple[Mapping[str, object], ...]
        ],
        ...,
    ] = (
        ("general", recipe, ("notes",), ()),
        (
            "mash",
            recipe.get("mash", {}),
            ("notes",),
            tuple(recipe["mash"]["mash_steps"]) if "mash" in recipe else (),
        ),
        (
            "boil",
            recipe.get("boil", {}),
            ("description", "notes"),
            tuple(recipe["boil"].get("boil_steps", [])) if "boil" in recipe else (),
        ),
        (
            "fermentation",
            recipe.get("fermentation", {}),
            ("description", "notes"),
            tuple(recipe["fermentation"]["fermentation_steps"])
            if "fermentation" in recipe
            else (),
        ),
        ("packaging", recipe.get("packaging", {}), ("description", "notes"), ()),
    )
    groups = []
    for key, profile, fields, steps in profiles:
        notes: list[dict[str, object]] = []
        for field in fields:
            text = profile.get(field)
            if isinstance(text, str) and text.strip():
                notes.append({"kind": field, "text": text})
        for index, step in enumerate(steps):
            text = step.get("description")
            if isinstance(text, str) and text.strip():
                notes.append(
                    {
                        "kind": "step",
                        "text": text,
                        "title": step["name"],
                        "source_index": index,
                        **(
                            {"sparge": True}
                            if key == "mash" and step["type"] == "sparge"
                            else {}
                        ),
                    }
                )
        if notes:
            groups.append({"key": key, "notes": notes})
    if not groups:
        return None
    scale = batch.get("recipe_scale")
    return {
        "scale": "unknown" if scale is None else "original" if scale == 1 else "scaled",
        "groups": groups,
    }


def project(
    journal: BrewJournal,
    current: StoredDocument[Batch],
    observed_at: datetime,
    zone: ZoneInfo,
    *,
    prepare_current: Callable[[CurrentForecast], None] | None = None,
) -> dict[str, object]:
    """Return state, actions, and ordered journal from one authoritative revision."""
    batch = current.payload
    brew = started(batch)
    stage = restore_stage(brew)
    plan = build_action_time_plan(brew)
    context = build_brew_context(batch)
    commands = _commands(journal, batch, brew, stage, observed_at, plan, context)
    recipe = brew["recipe"]["beerjson"]
    additions = addition_rows(brew, plan, stage.stage, entered_at=stage.entered_at)
    chiller_schedule = (
        _chiller_schedule(plan, stage)
        if context["cooling"]["uses_immersion_chiller"]
        else None
    )
    manual_rows = manual_addition_rows(brew, plan)
    program = stage_program(batch, brew, stage.stage, plan, context, manual_rows)
    pinned_stage = next(
        item for item in brew["process"]["stages"] if item["name"] == stage.stage
    )
    heat = (
        {
            "duration_seconds": pinned_stage["duration_seconds"],
            "target_temperature_c": pinned_stage["target_temperature_c"],
        }
        if pinned_stage.get("planned_duration") == "process_heat_time"
        and "duration_seconds" in pinned_stage
        and "target_temperature_c" in pinned_stage
        else None
    )
    notes = _recipe_notes(batch, brew)

    intervals = stage_intervals(brew, list(brew["journal"]), observed_at=observed_at)
    target = batch.get("clarifications", {}).get("mash_ph_target")
    profiles = density_profiles(brew["instruments"])
    portions = portion_labels(brew)
    durations = boil_addition_durations(brew, observed_at=observed_at)
    entries: dict[str, list[dict[str, object]]] = {name: [] for name in intervals}
    checkpoint_options: dict[tuple[str, str], tuple[str | None, ...]] = {}
    for _, _, entry in journal_order(brew):
        name = entry["to"] if entry["type"] == "transition" else entry["stage"]
        checkpoints: tuple[str | None, ...] = ()
        metric = "sample" if entry["type"] == "sample" else entry.get("metric")
        if metric in {"sample", "volume", "density"}:
            key = (name, metric)
            if key not in checkpoint_options:
                checkpoint_options[key] = journal.measurement_checkpoints(
                    batch, StageState(name, intervals[name][0]), metric
                )
            checkpoints = checkpoint_options[key]
        view: dict[str, object] = {
            "entry": entry,
            "form": edit_form(
                entry,
                profiles,
                checkpoints,
                zone,
                tuple(brew["instruments"]),
                dose=recipe_dose(brew, entry),
                portions=portions if uses_portion_ids(brew) else None,
                yeast_choices=yeast_names(brew)
                if entry["type"] in {"transfer", "fermenter_preparation"}
                else None,
            ),
            "can_delete": entry["type"] != "transition",
        }
        identity = entry.get("portion_id", entry["id"])
        if identity in portions:
            view["portion_label"] = portions[identity]
        _project_volume_and_yeast(view, brew, entry)
        if entry["type"] == "ingredient_added" and entry["ingredient_kind"] != "acid":
            ingredient = recipe_ingredient(
                brew, entry["ingredient_kind"], entry["recipe_addition_index"]
            )
            if entry["ingredient_kind"] == "hop" and "actual_hop" in entry:
                view["actual_hop_name"] = entry["actual_hop"]["variety"]
            view["ingredient"] = ingredient
        if entry["type"] == "operation_completed" and (
            steeping := entry.get("steeping")
        ):
            view["ingredient"] = recipe_ingredient(
                brew, "malt", steeping["ingredient_index"]
            )
        if entry["type"] == "measurement" and entry["metric"] == "density":
            profile = profiles[entry["instrument"]]
            view["density"] = density_projection(entry, profile)
        elif entry["type"] == "sample":
            density = observed_density(entry, profiles)
            projection: dict[str, object] = {}
            if isinstance(density, NormalizedDensity):
                projection["sg"] = density.sg
            elif isinstance(density, DensityUnavailable):
                projection["reason_key"] = reason_key(density)
            hydrometer = entry.get("hydrometer")
            if hydrometer and outside_recommended_temperature(
                hydrometer["temperature"], profiles[hydrometer["instrument"]]
            ):
                projection["warning_key"] = "ui.density.outside_recommended_temperature"
            if projection:
                view["density"] = projection
        if entry["id"] in durations:
            view["boil_seconds"] = durations[entry["id"]].total_seconds()
        entries[name].append(view)

    progress = sparge_progress(batch) if stage.stage == "lautering" else None
    cooling = (
        cooling_history(brew, observed_at=observed_at)
        if stage.stage == "cooling"
        else []
    )
    refinement = next(
        (
            project_refinement(
                batch,
                brew,
                observed_at,
                cast("dict[str, str]", command["parameters"]).get("deadline"),
                prepare_current,
            )
            for command in commands
            if command.get("action_type") == "hop_refinement"
        ),
        None,
    )
    kettle_cooling = stage.stage == "cooling" and batch.get("clarifications", {}).get(
        "chiller_type"
    ) in {"immersion", "none"}
    return {
        "batch_id": batch["id"],
        **({"hop_refinement": refinement} if refinement is not None else {}),
        **({"kettle_cooling": True} if kettle_cooling else {}),
        **(
            {"hop_correction": batch["hop_correction"]}
            if "hop_correction" in batch
            else {}
        ),
        "cooling": [asdict(point) for point in cooling],
        "cooling_c_per_minute": cooling_rate(cooling),
        "revision": current.revision,
        "stage": stage.stage,
        "stage_started_at": stage.entered_at.isoformat(),
        **({"heat": heat} if heat is not None else {}),
        "started_at": brew["started_at"],
        "observed_at": observed_at.isoformat(),
        "time_zone": zone.key,
        **({"mash_ph_target": target} if target is not None else {}),
        "commands": commands,
        **({"recipe_notes": notes} if notes is not None else {}),
        "manual_additions": manual_rows,
        **({"chiller_schedule": chiller_schedule} if chiller_schedule else {}),
        **({"additions": additions} if additions else {}),
        **({"stage_program": program} if program is not None else {}),
        "sparge": None
        if progress is None
        else {**asdict(progress), "remaining_l": progress.remaining_l},
        "transferred_l": transferred_volume_l(brew),
        **(
            {"planned_transfer_l": Volume(recipe["batch_size"]).magnitude_in("l")}
            if stage.stage == "transfer"
            else {}
        ),
        "residual_l": current_residual_l(brew),
        "journal": [
            {
                "stage": name,
                "entered_at": start.isoformat(),
                "duration_seconds": None
                if name in {"completed", "cancelled"}
                else (end - start).total_seconds(),
                "entries": entries[name],
            }
            for name, (start, end) in intervals.items()
        ],
    }


def _chiller_schedule(
    plan: tuple[PlannedActionTime, ...], stage: StageState
) -> dict[str, object] | None:
    if stage.stage != "boil":
        return None
    for row in plan:
        if row.stage == stage.stage and row.command == "insert_chiller":
            due = row.due_at(stage.entered_at)
            return {
                "elapsed_seconds": row.elapsed_seconds,
                "due_at": due.isoformat() if due is not None else None,
                **({"timing": row.timing} if row.elapsed_seconds is None else {}),
            }
    return None


def _project_boil_correction(view: ActionView, batch: Batch, brew: StartedBrew) -> None:
    parameters = dict(view["parameters"])
    kettle = dict(cast("Mapping[str, object]", parameters["kettle"]))
    residual = batch.get("clarifications", {}).get("expected_kettle_residual_volume")
    planned_l = None
    if residual is not None:
        try:
            candidate = planned_post_boil_l(
                brew["recipe"]["beerjson"]["batch_size"],
                TemperedVolume(residual).liters_at(REFERENCE_TEMPERATURE_C),
            )
        except ValueError, OverflowError:
            pass
        else:
            if isfinite(candidate) and candidate > 0:
                planned_l = candidate
                kettle["planned_volume_l"] = planned_l

    for source, target in (
        ("volume_l", "volume_at_100_c_l"),
        ("planned_volume_l", "planned_volume_at_100_c_l"),
    ):
        value = kettle.get(source)
        if isinstance(value, (int, float)) and isfinite(value) and value >= 0:
            kettle[target] = recalculate_volume_l(value, REFERENCE_TEMPERATURE_C, 100)
    parameters["kettle"] = kettle

    if "boil_down" in parameters:
        offer = cast("Mapping[str, object]", parameters["boil_down"])
        target_l = cast("float", offer["target_l"])
        parameters["boil_down"] = {
            **offer,
            "target_at_100_c_l": recalculate_volume_l(
                target_l, REFERENCE_TEMPERATURE_C, 100
            ),
            "evaporate_at_100_c_l": recalculate_volume_l(
                cast("float", offer["evaporate_l"]), REFERENCE_TEMPERATURE_C, 100
            ),
            "yield_loss_l": planned_l - target_l
            if planned_l is not None and planned_l > target_l
            else None,
        }
    view["parameters"] = parameters


def _commands(
    journal: BrewJournal,
    batch: Batch,
    brew: StartedBrew,
    stage: StageState,
    observed_at: datetime,
    plan: tuple[PlannedActionTime, ...],
    context: BrewContext,
) -> list[dict[str, object]]:
    pinned_stage = next(
        item for item in brew["process"]["stages"] if item["name"] == stage.stage
    )
    hints = {
        action["name"]: action.get("hints", [])
        for action in pinned_stage.get("commands", [])
        if "type" in action
    }
    timing: dict[str, list[dict[str, object]]] = {}
    boil_time = process_boil_time(brew["process"], brew["recipe"]["beerjson"])
    for row in plan:
        if row.stage != stage.stage or row.command is None:
            continue
        due = (
            None
            if row.addition is not None
            and row.phase == "boil"
            and boil_times(row, boil_time)[0] is None
            else row.due_at(stage.entered_at)
        )
        timing.setdefault(row.command, []).append(
            {
                "due_at": due.isoformat() if due is not None else None,
                "timing": row.timing,
                "recipe_addition_index": row.addition.index
                if row.addition is not None
                else None,
            }
        )
    commands: list[dict[str, object]] = []
    for command in journal.commands(batch, observed_at=observed_at):
        if isinstance(command, AvailableTransition):
            commands.append(
                {
                    "kind": "transition",
                    "name": command.name,
                    "to": command.to,
                    "skipped_actions": list(command.skipped_actions),
                    "blocking_actions": list(command.blocking_actions),
                }
            )
        elif command.command is not None:
            action = command.command
            action_timing = timing.get(command.name, [])
            if action.action_type == "recipe_addition":
                indices = cast(
                    "tuple[int, ...]", action.parameters["recipe_addition_indices"]
                )
                action_timing = [
                    row
                    for row in action_timing
                    if row["recipe_addition_index"] in indices
                ]
            view = action_view(action, stage.stage, brew)
            if action.parameters.get("boil_correction") is True:
                _project_boil_correction(view, batch, brew)
            commands.append(
                {
                    "kind": "action",
                    **view,
                    "hints": resolve_hints(hints.get(command.name, []), context),
                    "timing": action_timing,
                }
            )
    return commands
