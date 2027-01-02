"""Resolve a recipe's technology and load enabled process configurations."""

from dataclasses import dataclass
from math import inf
from pathlib import Path
from typing import TYPE_CHECKING

from ..domain.efsm.addition_timing import duration_seconds  # noqa: TID252

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.batch import ProcessClarification
    from custom_components.brewery.models.generated.process import Process
    from custom_components.brewery.models.generated.process_selection import (
        ProcessMode,
        ProcessSelection,
    )
    from custom_components.brewery.models.generated.recipe import Recipe

    from .schema_loader import DocumentLoader

_DIRECTORY = Path(__file__).resolve().parents[1] / "data" / "processes"
_CONFIGURATIONS: dict[ProcessMode, Path] = {
    "all_grain": _DIRECTORY / "brewing" / "all_grain.json",
    "boil": _DIRECTORY / "brewing" / "boil.json",
    "heat": _DIRECTORY / "brewing" / "heat.json",
    "mix": _DIRECTORY / "brewing" / "mix.json",
    "soda": _DIRECTORY / "brewing" / "soda.json",
}
_START_TYPES = frozenset({"all grain", "extract", "mead", "soda"})
_NON_GRAIN: frozenset[ProcessMode] = frozenset({"boil", "heat", "mix"})


@dataclass(frozen=True)
class SelectedProcess:
    """Selection details and the fresh configuration, when enabled."""

    selection: ProcessSelection
    process: Process | None = None
    preview: Process | None = None


class ProcessSelectionError(ValueError):
    """The recipe and clarification do not identify an enabled process."""


def supports_start(recipe_type: object) -> bool:
    """Whether this recipe family has a complete product workflow."""
    return isinstance(recipe_type, str) and recipe_type in _START_TYPES


def load_carbonation_process(loader: DocumentLoader, method: str) -> Process:
    """Load the graph for an enabled carbonation method."""
    if method not in {"forced", "spunding", "priming"}:
        raise ValueError("This carbonation method has no process")
    return loader.process(
        (_DIRECTORY / "carbonation" / f"{method}.json").read_text(encoding="utf-8")
    )


def load_process_configuration(
    loader: DocumentLoader,
    mode: ProcessMode,
    clarification: ProcessClarification | None = None,
    *,
    author_boil: bool = True,
    mix_juice: bool = False,
) -> Process:
    """Load a fresh graph and pin technology parameters without enabling start."""
    process = loader.process(_CONFIGURATIONS[mode].read_text(encoding="utf-8"))
    if mode == "soda":
        if not mix_juice:
            process["stages"] = [
                stage for stage in process["stages"] if stage["name"] != "mixing"
            ]
        excluded = "finish_water" if mix_juice else "start_mixing"
        for stage in process["stages"]:
            if stage["name"] in {"water_mineralization", "water_cooling"}:
                stage["commands"] = [
                    command
                    for command in stage.get("commands", [])
                    if command["name"] != excluded
                ]
    if clarification is not None:
        for stage in process["stages"]:
            if stage["name"] == "heating" and mode == "heat":
                stage["duration_seconds"] = clarification["duration_seconds"]
                stage["target_temperature_c"] = clarification["temperature_c"]
            if stage["name"] == "boil" and mode == "boil" and not author_boil:
                stage["planned_duration"] = "process_boil_time"
                stage["duration_seconds"] = clarification["duration_seconds"]
    return process


def select_process(
    loader: DocumentLoader,
    recipe: Recipe,
    revision: int,
    clarification: ProcessClarification | None = None,
    *,
    include_preview: bool = False,
) -> SelectedProcess:
    """Resolve the same inputs for catalog diagnostics, planning and start."""
    beer = recipe["beerjson"]
    recipe_type = beer.get("type")
    if recipe_type not in {"all grain", "extract", "mead", "soda"}:
        return SelectedProcess({"status": "unsupported_type"})
    stale = clarification is not None and (
        clarification["recipe_id"] != recipe["id"]
        or clarification["recipe_revision"] != revision
    )
    if stale:
        clarification = None
    explicit = clarification["mode"] if clarification is not None else None
    if explicit is not None and explicit not in _CONFIGURATIONS:
        return SelectedProcess({"status": "incompatible_mode"})
    author_boil = False
    if recipe_type == "soda":
        if explicit is not None and explicit != "soda":
            return SelectedProcess({"status": "incompatible_mode", "mode": explicit})
        mode: ProcessMode = "soda"
    elif recipe_type == "all grain":
        if explicit is not None and explicit != "all_grain":
            return SelectedProcess({"status": "incompatible_mode", "mode": explicit})
        mode = "all_grain"
    else:
        boil = beer.get("boil")
        author_boil = boil is not None and duration_seconds(boil["boil_time"]) > 0
        mode = explicit or ("boil" if author_boil else "mix")
        if mode not in _NON_GRAIN:
            return SelectedProcess({"status": "incompatible_mode", "mode": mode})
        if stale:
            return SelectedProcess({"status": "confirmation_required", "mode": mode})
        if author_boil and mode != "boil":
            return SelectedProcess({"status": "recipe_conflict", "mode": mode})
        if not author_boil:
            if clarification is None:
                return SelectedProcess(
                    {"status": "confirmation_required", "mode": mode}
                )
            duration = clarification.get("duration_seconds")
            temperature = clarification.get("temperature_c")
            if mode != "mix" and (
                duration is None
                or duration <= 0
                or (
                    mode == "heat"
                    and (
                        isinstance(temperature, bool)
                        or not isinstance(temperature, (int, float))
                        or not -inf < temperature < inf
                    )
                )
            ):
                return SelectedProcess({"status": "parameters_required", "mode": mode})
    if not supports_start(recipe_type):
        return SelectedProcess(
            {"status": "unavailable", "mode": mode},
            preview=load_process_configuration(
                loader, mode, clarification, author_boil=author_boil
            )
            if include_preview
            else None,
        )
    return SelectedProcess(
        {"status": "ready", "mode": mode},
        load_process_configuration(
            loader,
            mode,
            clarification,
            author_boil=author_boil,
            mix_juice=mode == "soda"
            and bool(beer["ingredients"]["fermentable_additions"]),
        ),
    )


def supports_planned_cooling(selection: ProcessSelection) -> bool:
    """Apply cooling preparation only to a currently resolved cooling route."""
    return selection["status"] == "ready" and selection.get("mode") in {
        "all_grain",
        "boil",
        "heat",
    }
