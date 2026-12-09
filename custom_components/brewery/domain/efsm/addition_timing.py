"""Project advisory action times from a started brew's snapshots."""

from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Literal

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence

    from ...models.generated.brew import StartedBrew  # noqa: TID252
    from ...models.generated.process import Timing  # noqa: TID252
    from ...models.generated.vendor.beerjson.boil_step import (  # noqa: TID252
        BoilStepType,
    )
    from ...models.generated.vendor.beerjson.mash_step import (  # noqa: TID252
        MashStepType,
    )
    from ...models.generated.vendor.beerjson.measureable_units import (  # noqa: TID252
        TimeType,
    )
    from ...models.generated.vendor.beerjson.recipe import RecipeType  # noqa: TID252
    from ...models.generated.vendor.beerjson.timing import TimingType  # noqa: TID252

type IngredientKind = Literal["malt", "hop", "miscellaneous"]
type Phase = Literal["mash", "boil", "cooling"]

_SECONDS = {"sec": 1, "min": 60, "hr": 3600, "day": 86400, "week": 604800}


@dataclass(frozen=True, slots=True)
class RecipeAddition:
    """Identity and original timing of a position in the full ingredient array."""

    kind: IngredientKind
    index: int
    timing: TimingType


@dataclass(frozen=True, slots=True)
class PlannedActionTime:
    """Advisory timing and its command, if placed in the pinned process."""

    stage: str | None
    command: str | None
    timing: Timing | None
    elapsed_seconds: int | None
    addition: RecipeAddition | None = None

    def due_at(self, entered_at: datetime) -> datetime | None:
        """Resolve the time using the actual entry instant of this action's stage."""
        if self.elapsed_seconds is None:
            return None
        try:
            return entered_at + timedelta(seconds=self.elapsed_seconds)
        except OverflowError:
            return None


def duration_seconds(time: TimeType) -> int:
    """Convert a BeerJSON time to seconds."""
    return time["value"] * _SECONDS[time["unit"]]


def _elapsed(timing: Timing | None, duration: TimeType | None) -> int | None:
    if timing is None:
        return None
    offset = duration_seconds(timing["offset"])
    if timing["relative_to"] == "stage_end":
        if duration is None or duration["value"] < 0:
            return None
        offset += duration_seconds(duration)
    return max(0, offset)


def _recipe_additions(recipe: RecipeType) -> Iterator[RecipeAddition]:
    ingredients = recipe["ingredients"]
    for index, grain in enumerate(ingredients["fermentable_additions"]):
        if grain["type"] == "grain":
            yield RecipeAddition("malt", index, deepcopy(grain.get("timing", {})))
    for index, hop in enumerate(ingredients.get("hop_additions", [])):
        yield RecipeAddition("hop", index, deepcopy(hop.get("timing", {})))
    for index, misc in enumerate(ingredients.get("miscellaneous_additions", [])):
        if misc["type"] == "spice":
            yield RecipeAddition(
                "miscellaneous", index, deepcopy(misc.get("timing", {}))
            )


def _phase(addition: RecipeAddition) -> Phase | None:
    timing = addition.timing
    use = timing.get("use")
    if use == "add_to_mash" or (use is None and addition.kind == "malt"):
        return "mash"
    if use == "add_to_boil":
        if (
            "time" in timing
            and timing["time"]["value"] == 0
            and "duration" in timing
            and timing["duration"]["value"] > 0
        ):
            return "cooling"
        return "boil"
    return None


def _step_anchor(
    steps: Sequence[MashStepType | BoilStepType], number: int, *, end: bool
) -> int | None:
    if not 1 <= number <= len(steps):
        return None
    elapsed = 0
    for index, step in enumerate(steps[:number], start=1):
        if "type" in step and step["type"] == "sparge":
            return None
        if "ramp_time" not in step or step["ramp_time"]["value"] < 0:
            return None
        elapsed += duration_seconds(step["ramp_time"])
        if index == number and not end:
            break
        if "step_time" not in step or step["step_time"]["value"] < 0:
            return None
        elapsed += duration_seconds(step["step_time"])
    return elapsed


def _normalize(recipe: RecipeType, timing: TimingType, phase: Phase) -> Timing | None:
    if (
        timing.get("continuous")
        or "specific_gravity" in timing
        or "pH" in timing
        or "time" not in timing
    ):
        return None
    if phase == "cooling":
        return {"relative_to": "stage_start", "offset": {"value": 0, "unit": "sec"}}

    time = timing["time"]
    boil = phase == "boil"
    if "step" in timing:
        steps: Sequence[MashStepType | BoilStepType]
        if boil:
            steps = recipe["boil"].get("boil_steps", []) if "boil" in recipe else []
        else:
            steps = recipe["mash"]["mash_steps"] if "mash" in recipe else []
        anchor = _step_anchor(steps, timing["step"], end=boil)
        if anchor is None:
            return None
        seconds = duration_seconds(time)
        return {
            "relative_to": "stage_start",
            "offset": {
                "value": anchor + (-seconds if boil else seconds),
                "unit": "sec",
            },
        }
    if boil:
        return {
            "relative_to": "stage_end",
            "offset": {"value": -time["value"], "unit": time["unit"]},
        }
    return {"relative_to": "stage_start", "offset": time.copy()}


def build_action_time_plan(brew: StartedBrew) -> tuple[PlannedActionTime, ...]:
    """Compute stage-ordered times, followed by additions without a command.

    The caller applies command availability independently of the timestamps.
    Unknown times sort after known times, preserving their source order.
    """
    recipe = brew["recipe"]["beerjson"]
    process = brew["process"]
    boil_time = recipe["boil"]["boil_time"] if "boil" in recipe else None
    additions = [(addition, _phase(addition)) for addition in _recipe_additions(recipe)]
    placed: set[tuple[IngredientKind, int]] = set()
    plan: list[PlannedActionTime] = []
    for stage in process["stages"]:
        duration = (
            boil_time if stage.get("planned_duration") == "recipe_boil_time" else None
        )
        stage_plan: list[PlannedActionTime] = []
        commands = stage.get("commands", [])
        if any("to" in command for command in commands):
            commands = commands + process.get("common_commands", [])
        for command in commands:
            if "type" not in command:
                continue
            if command["type"] == "recipe_addition":
                parameters = command["parameters"]
                for addition, phase in additions:
                    if (
                        phase != parameters["phase"]
                        or addition.kind != parameters["ingredient_kind"]
                    ):
                        continue
                    timing = _normalize(recipe, addition.timing, phase)
                    stage_plan.append(
                        PlannedActionTime(
                            stage["name"],
                            command["name"],
                            timing,
                            _elapsed(timing, duration),
                            addition,
                        )
                    )
                    placed.add((addition.kind, addition.index))
            elif "timing" in command:
                timing = deepcopy(command["timing"])
                stage_plan.append(
                    PlannedActionTime(
                        stage["name"],
                        command["name"],
                        timing,
                        _elapsed(timing, duration),
                    )
                )
        plan.extend(
            sorted(
                stage_plan,
                key=lambda row: (row.elapsed_seconds is None, row.elapsed_seconds or 0),
            )
        )
    plan.extend(
        PlannedActionTime(None, None, None, None, addition)
        for addition, phase in additions
        if (addition.kind, addition.index) not in placed
        and addition.timing.get("use") not in {"add_to_fermentation", "add_to_package"}
    )
    return tuple(plan)
