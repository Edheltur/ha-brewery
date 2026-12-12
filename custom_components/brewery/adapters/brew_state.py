"""Project a single stored brew revision for the Lovelace card."""

# ruff: noqa: TID252
from dataclasses import asdict
from datetime import datetime
from typing import TYPE_CHECKING, TypedDict, cast

from ..documents.instruments import instrument_profiles
from ..domain.calculations.brew_context import build_brew_context
from ..domain.efsm import AvailableTransition, StageState
from ..domain.efsm.addition_timing import build_action_time_plan
from ..domain.efsm.hints import resolve_hints
from ..domain.efsm.journal import restore_stage
from ..domain.efsm.journal_corrections import (
    boil_addition_durations,
    historical_stage,
    stage_intervals,
)
from ..domain.efsm.sparge import sparge_progress
from ..domain.efsm.transfer import current_residual_l, transferred_volume_l
from ..domain.tempered_volumes import REFERENCE_TEMPERATURE_C, TemperedVolume
from .brew_forms import action_form, add_time, edit_form, recipe_ingredient
from .instruments import density_projection

if TYPE_CHECKING:
    from collections.abc import Mapping
    from zoneinfo import ZoneInfo

    from ..documents.brew_journal import BrewJournal
    from ..documents.schema_loader import DocumentLoader
    from ..domain.efsm import AvailableAction
    from ..domain.storage.sqlite import StoredDocument
    from ..models.generated.batch import Batch
    from ..models.generated.brew import StartedBrew
    from ..models.generated.forms import FormDefinition
    from ..models.generated.instruments import InstrumentProfile


class ActionView(TypedDict):
    """Card-facing action with its declarative form."""

    name: str
    action_type: str
    parameters: Mapping[str, object]
    form: FormDefinition


def started(batch: Batch) -> StartedBrew:
    """Narrow a batch already loaded through BrewJournal."""
    return cast("StartedBrew", batch["brew"])


def profiles_for(
    loader: DocumentLoader, brew: StartedBrew
) -> dict[str, InstrumentProfile]:
    """Prefer pinned profiles even if the catalog has changed."""
    return {
        **instrument_profiles(loader),
        **{p["name"]: p for p in brew["instruments"]},
    }


def action_view(action: AvailableAction, stage: str, brew: StartedBrew) -> ActionView:
    """Expose the offered action and its typed form."""
    form = action_form(action, stage)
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


def project(
    journal: BrewJournal,
    loader: DocumentLoader,
    current: StoredDocument[Batch],
    observed_at: datetime,
    zone: ZoneInfo,
) -> dict[str, object]:
    """Return state, actions, and ordered journal from one authoritative revision."""
    batch = current.payload
    brew = started(batch)
    stage = restore_stage(brew)
    commands = _commands(journal, batch, brew, stage, observed_at)

    intervals = stage_intervals(brew, list(brew["journal"]), observed_at=observed_at)
    profiles = profiles_for(loader, brew)
    durations = boil_addition_durations(brew, observed_at=observed_at)
    entries: dict[str, list[dict[str, object]]] = {name: [] for name in intervals}
    checkpoint_options: dict[tuple[str, str], tuple[str | None, ...]] = {}
    pinned_profiles = {profile["name"]: profile for profile in brew["instruments"]}
    for entry in sorted(
        brew["journal"],
        key=lambda item: datetime.fromisoformat(item["occurred_at"].upper()),
    ):
        name = entry["to"] if entry["type"] == "transition" else entry["stage"]
        checkpoints: tuple[str | None, ...] = ()
        if entry["type"] == "measurement" and entry["metric"] in {"volume", "density"}:
            key = (name, entry["metric"])
            if key not in checkpoint_options:
                checkpoint_options[key] = journal.measurement_checkpoints(
                    batch, StageState(name, intervals[name][0]), entry["metric"]
                )
            checkpoints = checkpoint_options[key]
        view: dict[str, object] = {
            "entry": entry,
            "form": edit_form(entry, profiles, checkpoints, zone),
            "can_delete": entry["type"] != "transition",
        }
        pair = None
        if entry["type"] in {"sparge_water_added", "top_up_water_added", "transfer"}:
            pair = entry["volume"]
        elif entry["type"] == "measurement" and entry["metric"] in {
            "volume",
            "mash_water_volume",
        }:
            pair = entry["value"]
        if pair is not None:
            view["volume_at_20_c_l"] = TemperedVolume(pair).liters_at(
                REFERENCE_TEMPERATURE_C
            )
        if entry["type"] == "ingredient_added" and entry["ingredient_kind"] != "acid":
            view["ingredient"] = recipe_ingredient(
                brew, entry["ingredient_kind"], entry["recipe_addition_index"]
            )
        if entry["type"] == "measurement" and entry["metric"] == "density":
            view["density"] = density_projection(
                entry, pinned_profiles[entry["instrument"]]
            )
        if entry["id"] in durations:
            view["boil_seconds"] = durations[entry["id"]].total_seconds()
        entries[name].append(view)

    progress = sparge_progress(batch)
    return {
        "batch_id": batch["id"],
        "revision": current.revision,
        "stage": stage.stage,
        "stage_started_at": stage.entered_at.isoformat(),
        "started_at": brew["started_at"],
        "observed_at": observed_at.isoformat(),
        "time_zone": zone.key,
        "commands": commands,
        "sparge": None
        if progress is None
        else {**asdict(progress), "remaining_l": progress.remaining_l},
        "transferred_l": transferred_volume_l(brew)
        if any(entry["type"] == "transfer" for entry in brew["journal"])
        else None,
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


def _commands(
    journal: BrewJournal,
    batch: Batch,
    brew: StartedBrew,
    stage: StageState,
    observed_at: datetime,
) -> list[dict[str, object]]:
    context = build_brew_context(batch)
    pinned_stage = next(
        item for item in brew["process"]["stages"] if item["name"] == stage.stage
    )
    hints = {
        action["name"]: action.get("hints", [])
        for action in pinned_stage.get("commands", [])
        if "type" in action
    }
    timing: dict[str, list[dict[str, object]]] = {}
    for row in build_action_time_plan(brew):
        if row.stage != stage.stage or row.command is None:
            continue
        due = row.due_at(stage.entered_at)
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
            commands.append(
                {
                    "kind": "action",
                    **action_view(action, stage.stage, brew),
                    "hints": resolve_hints(hints.get(command.name, []), context),
                    "timing": action_timing,
                }
            )
    return commands
