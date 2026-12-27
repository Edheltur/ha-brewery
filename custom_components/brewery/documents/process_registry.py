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
_CONFIGURATIONS: dict[ProcessMode, Path] = {"all_grain": _DIRECTORY / "all_grain.json"}
_NON_GRAIN: frozenset[ProcessMode] = frozenset({"boil", "heat", "mix"})


@dataclass(frozen=True)
class SelectedProcess:
    """Selection details and the fresh configuration, when enabled."""

    selection: ProcessSelection
    process: Process | None = None


class ProcessSelectionError(ValueError):
    """The recipe and clarification do not identify an enabled process."""


def select_process(
    loader: DocumentLoader,
    recipe: Recipe,
    revision: int,
    clarification: ProcessClarification | None = None,
) -> SelectedProcess:
    """Resolve the same inputs for catalog diagnostics, planning and start."""
    beer = recipe["beerjson"]
    recipe_type = beer.get("type")
    if recipe_type not in {"all grain", "extract", "mead"}:
        return SelectedProcess({"status": "unsupported_type"})
    stale = clarification is not None and (
        clarification["recipe_id"] != recipe["id"]
        or clarification["recipe_revision"] != revision
    )
    if stale:
        clarification = None
    explicit = clarification["mode"] if clarification is not None else None
    if explicit is not None and explicit != "all_grain" and explicit not in _NON_GRAIN:
        return SelectedProcess({"status": "incompatible_mode"})
    if recipe_type == "all grain":
        if explicit is not None and explicit != "all_grain":
            return SelectedProcess({"status": "incompatible_mode", "mode": explicit})
        mode: ProcessMode = "all_grain"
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
    if (path := _CONFIGURATIONS.get(mode)) is None:
        return SelectedProcess({"status": "unavailable", "mode": mode})
    return SelectedProcess(
        {"status": "ready", "mode": mode},
        loader.process(path.read_text(encoding="utf-8")),
    )
