"""Project advisory action times from a started brew's snapshots."""

from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timedelta
from itertools import groupby
from typing import TYPE_CHECKING, Literal, cast

from custom_components.brewery.domain.quantities import is_mass

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence

    from ...models.generated.brew import Brew, StartedBrew  # noqa: TID252
    from ...models.generated.process import (  # noqa: TID252
        Process,
        Stage,
        Timing,
    )
    from ...models.generated.vendor.beerjson.boil_step import (  # noqa: TID252
        BoilStepType,
    )
    from ...models.generated.vendor.beerjson.mash_step import (  # noqa: TID252
        MashStepType,
    )
    from ...models.generated.vendor.beerjson.measureable_units import (  # noqa: TID252
        MassType,
        TemperatureType,
        TimeType,
        UnitType,
        VolumeType,
    )
    from ...models.generated.vendor.beerjson.recipe import RecipeType  # noqa: TID252
    from ...models.generated.vendor.beerjson.timing import TimingType  # noqa: TID252

type IngredientKind = Literal["malt", "fermentable", "hop", "miscellaneous"]
type Phase = Literal["mash", "boil", "cooling", "mixing", "heating"]
type PhaseReason = Literal["undefined_phase", "incompatible_phase"]

_MIXING_DEFAULTS = frozenset({"honey", "dry extract", "extract", "sugar"})

_SECONDS = {"sec": 1, "min": 60, "hr": 3600, "day": 86400, "week": 604800}


@dataclass(frozen=True, slots=True)
class RecipeAddition:
    """Identity and original timing of a position in the full ingredient array."""

    kind: IngredientKind
    index: int
    timing: TimingType
    name: str
    amount: MassType | VolumeType | UnitType
    supported: bool = True
    fermentable_type: str | None = None
    has_author_timing: bool = False


@dataclass(frozen=True, slots=True)
class PlannedActionTime:
    """Advisory timing and its command, if placed in the pinned process."""

    stage: str | None
    command: str | None
    timing: Timing | None
    elapsed_seconds: int | None
    addition: RecipeAddition | None = None
    phase: Phase | None = None
    temperature: TemperatureType | None = None
    phase_reason: PhaseReason | None = None
    non_grain: bool = False

    def due_at(self, entered_at: datetime) -> datetime | None:
        """Resolve the time using the actual entry instant of this action's stage."""
        if self.elapsed_seconds is None:
            return None
        try:
            return entered_at + timedelta(seconds=self.elapsed_seconds)
        except OverflowError:
            return None


_ARRAYS = {
    "malt": "fermentable_additions",
    "fermentable": "fermentable_additions",
    "hop": "hop_additions",
    "miscellaneous": "miscellaneous_additions",
}


def recipe_ingredient(
    brew: StartedBrew, kind: str, index: int
) -> Mapping[str, object] | None:
    """Resolve the stable index against the frozen ingredient array."""
    ingredients: Mapping[str, object] = brew["recipe"]["beerjson"]["ingredients"]
    positions = ingredients.get(_ARRAYS[kind])
    if isinstance(positions, list) and 0 <= index < len(positions):
        item = cast("Mapping[str, object]", positions[index])
        if kind == "fermentable" and item["type"] == "grain":
            return None
        return item
    return None


def recipe_dose(
    brew: StartedBrew, entry: Mapping[str, object]
) -> Mapping[str, object] | None:
    """Resolve the unit of a stored or legacy recipe addition."""
    if entry["type"] != "ingredient_added" or entry["ingredient_kind"] == "acid":
        return None
    if isinstance(amount := entry.get("amount"), Mapping):
        return amount
    position = recipe_ingredient(
        brew,
        cast("str", entry["ingredient_kind"]),
        cast("int", entry["recipe_addition_index"]),
    )
    if position is not None and isinstance(amount := position.get("amount"), Mapping):
        return amount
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


def has_mash_water_heating(process: Process) -> bool:
    """Identify snapshots that confirm the initial charge at the heating exit."""
    return any(stage["name"] == "mash_water_heating" for stage in process["stages"])


def _recipe_additions(
    recipe: RecipeType,
    *,
    include_finings: bool,
    include_extract: bool,
    non_grain: bool = False,
) -> Iterator[RecipeAddition]:
    ingredients = recipe["ingredients"]
    for index, ingredient in enumerate(ingredients["fermentable_additions"]):
        grain = ingredient["type"] == "grain"
        if grain or include_extract or non_grain:
            yield RecipeAddition(
                "malt" if grain else "fermentable",
                index,
                deepcopy(ingredient.get("timing", {})),
                ingredient["name"],
                ingredient["amount"].copy(),
                grain
                or (
                    (non_grain or is_mass(ingredient["amount"]))
                    and ingredient["amount"]["value"] >= 0
                ),
                fermentable_type=ingredient["type"],
                has_author_timing="timing" in ingredient,
            )
    for index, hop in enumerate(ingredients.get("hop_additions", [])):
        yield RecipeAddition(
            "hop",
            index,
            deepcopy(hop.get("timing", {})),
            hop["name"],
            hop["amount"].copy(),
            has_author_timing="timing" in hop,
        )
    for index, misc in enumerate(ingredients.get("miscellaneous_additions", [])):
        supported = misc["type"] == "spice" or (
            include_finings and misc["type"] == "fining"
        )
        if non_grain and misc["type"] != "water agent":
            supported = True
        if supported or (include_finings and misc["type"] != "water agent"):
            yield RecipeAddition(
                "miscellaneous",
                index,
                deepcopy(misc.get("timing", {})),
                misc["name"],
                misc["amount"].copy(),
                supported,
                has_author_timing="timing" in misc,
            )


def _initial_charge(addition: RecipeAddition, phase: Phase | None) -> bool:
    timing = addition.timing
    if (
        addition.kind == "fermentable"
        or phase != "mash"
        or timing.keys() & {"step", "pH", "specific_gravity"}
    ):
        return False
    if timing.get("continuous"):
        return False
    if "time" in timing:
        return timing["time"]["value"] == 0
    return addition.kind == "malt" and "use" not in timing and "duration" not in timing


def _phase(addition: RecipeAddition) -> Phase | None:
    if not addition.supported:
        return None
    return author_phase(addition)


def _non_grain_phase(addition: RecipeAddition) -> Phase | None:
    timing = addition.timing
    if timing.get("use") == "add_to_mash" and "step" in timing:
        return "mash"
    if addition.kind == "malt":
        # Steeping has a separate contract.
        return None
    if not addition.has_author_timing and addition.fermentable_type in _MIXING_DEFAULTS:
        return "mixing"
    if timing.get("use") == "add_to_mash":
        return "mixing"
    return author_phase(addition)


def _non_grain_phase_reason(
    phase: Phase | None, phases: set[str]
) -> PhaseReason | None:
    if phase is None:
        return "undefined_phase"
    if (
        phase == "mash"
        or phase not in phases
        or (phase == "cooling" and "boil" not in phases)
    ):
        return "incompatible_phase"
    return None


def non_grain_phase_issues(
    recipe: RecipeType, mode: str
) -> Iterator[tuple[RecipeAddition, PhaseReason]]:
    """Describe recipe conditions when the planned graph is not yet available."""
    phases = {"mixing"}
    if mode == "boil":
        phases.update(("boil", "cooling"))
    elif mode == "heat":
        phases.update(("heating", "cooling"))
    for addition in _recipe_additions(
        recipe, include_finings=False, include_extract=True, non_grain=True
    ):
        if _is_in_process(addition) and (
            reason := _non_grain_phase_reason(_non_grain_phase(addition), phases)
        ):
            yield addition, reason


def _is_in_process(addition: RecipeAddition) -> bool:
    return addition.timing.get("use") not in {"add_to_fermentation", "add_to_package"}


def author_phase(addition: RecipeAddition) -> Phase | None:
    """Identify the authored phase independently of command support."""
    timing = addition.timing
    use = timing.get("use")
    if use == "add_to_mash" or (use is None and addition.kind == "malt"):
        return "mash"
    if use == "add_to_boil":
        return "cooling" if is_cooling_addition(timing) else "boil"
    return None


def is_cooling_addition(timing: TimingType) -> bool:
    """Recognize BeerJSON's zero-time boil steep as a cooling addition."""
    return (
        timing.get("use") == "add_to_boil"
        and timing.get("time", {}).get("value") == 0
        and timing.get("duration", {}).get("value", 0) > 0
    )


def _steep_temperature(
    recipe: RecipeType, timing: TimingType, phase: Phase
) -> TemperatureType | None:
    if phase != "cooling" or "step" not in timing or "boil" not in recipe:
        return None
    steps = recipe["boil"].get("boil_steps", [])
    step = timing["step"]
    if 1 <= step <= len(steps) and "end_temperature" in steps[step - 1]:
        return steps[step - 1]["end_temperature"].copy()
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


def time_only(timing: TimingType) -> bool:
    """Whether a time offset describes the condition on its own."""
    return (
        "time" in timing
        and not timing.get("continuous")
        and not timing.keys() & {"specific_gravity", "pH"}
    )


def _normalize(recipe: RecipeType, timing: TimingType, phase: Phase) -> Timing | None:
    if not time_only(timing):
        return None
    if phase == "cooling":
        return {"relative_to": "stage_start", "offset": {"value": 0, "unit": "sec"}}

    time = timing["time"]
    if phase in {"mixing", "heating"} and time["value"] < 0:
        return None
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


def _addition_elapsed(
    timing: Timing | None, duration: TimeType | None, phase: Phase, *, strict: bool
) -> int | None:
    if strict and phase == "boil" and timing is not None:
        start, _ = _boil_times(timing, duration)
        return start
    return _elapsed(timing, duration)


def _boil_times(
    timing: Timing, duration: TimeType | None
) -> tuple[int | None, int | None]:
    offset = duration_seconds(timing["offset"])
    total = duration_seconds(duration) if duration is not None else None
    start: int | None
    end: int | None
    if timing["relative_to"] == "stage_start":
        start = offset
        end = total - start if total is not None else None
    else:
        end = -offset
        start = total - end if total is not None else None
    if (start is not None and start < 0) or (end is not None and end < 0):
        return None, None
    return start, end


def boil_addition_remaining(recipe: RecipeType, timing: TimingType) -> int | None:
    """Resolve a timed hop to seconds before the end of the entire boil."""
    normalized = _normalize(recipe, timing, "boil")
    if normalized is None:
        return None
    boil = recipe.get("boil")
    _, remaining = _boil_times(
        normalized, boil["boil_time"] if boil is not None else None
    )
    return remaining


def boil_times(
    row: PlannedActionTime, boil_time: TimeType | None
) -> tuple[int | None, int | None]:
    """Get both reference times, preserving unknown and out-of-range values."""
    if (row.phase or row.stage) != "boil" or row.timing is None:
        return None, None
    return _boil_times(row.timing, boil_time)


def initial_charge(plan: Sequence[PlannedActionTime]) -> Iterator[RecipeAddition]:
    """Yield the positions confirmed together when heating ends."""
    for row in plan:
        if (
            row.stage == "mash_water_heating"
            and row.command is None
            and row.addition is not None
        ):
            yield row.addition


def _time_order(row: PlannedActionTime, *, relative_boil: bool) -> tuple[int, int]:
    if row.elapsed_seconds is not None:
        return 0, row.elapsed_seconds
    if relative_boil:
        _, remaining = boil_times(row, None)
        if remaining is not None:
            return 1, -remaining
    return 2, 0


def _ordered_stage_plan(
    rows: list[PlannedActionTime], *, relative_boil: bool
) -> Iterator[PlannedActionTime]:
    def time_key(row: PlannedActionTime) -> tuple[int, int]:
        return _time_order(row, relative_boil=relative_boil)

    for (kind, _), group in groupby(sorted(rows, key=time_key), key=time_key):
        tied = list(group)
        if kind != 2 and any(
            row.addition is not None and row.addition.kind == "fermentable"
            for row in tied
        ):
            # Reorder only the slots for positions in the shared recipe array.
            slots = [
                (index, row.addition.index, row)
                for index, row in enumerate(tied)
                if row.addition is not None
                and row.addition.kind in {"malt", "fermentable"}
            ]
            ordered = sorted(slots, key=lambda slot: slot[1])
            for (target, _, _), (_, _, row) in zip(slots, ordered, strict=True):
                tied[target] = row
        yield from tied


def supports_fermentable_additions(process: Process) -> bool:
    """Check whether the pinned process recognizes the new addition kind."""
    return any(
        command.get("type") == "recipe_addition"
        and command.get("parameters", {}).get("ingredient_kind") == "fermentable"
        for stage in process["stages"]
        for command in stage.get("commands", [])
    )


def build_action_time_plan(brew: StartedBrew) -> tuple[PlannedActionTime, ...]:
    """Compute stage-ordered times, followed by additions without a command.

    The caller applies command availability independently of the timestamps.
    Unknown times sort after known times, preserving their source order.
    """
    return recipe_action_time_plan(brew["recipe"]["beerjson"], brew["process"])


def stage_duration(stage: Stage, recipe: RecipeType) -> TimeType | None:
    """Resolve the registered duration source against pinned data."""
    source = stage.get("planned_duration")
    if source == "recipe_boil_time":
        boil = recipe.get("boil")
        return boil["boil_time"] if boil is not None else None
    if source in {"process_heat_time", "process_boil_time"}:
        seconds = stage.get("duration_seconds")
        if seconds is not None:
            return {"value": seconds, "unit": "sec"}
    return None


def process_boil_time(process: Process, recipe: RecipeType) -> TimeType | None:
    """Resolve the pinned boil clock, with the original recipe fallback for old graphs."""
    stage = next(
        (stage for stage in process["stages"] if stage["name"] == "boil"), None
    )
    if stage is not None and "planned_duration" in stage:
        return stage_duration(stage, recipe)
    boil = recipe.get("boil")
    return boil["boil_time"] if boil is not None else None


def recipe_action_time_plan(
    recipe: RecipeType, process: Process
) -> tuple[PlannedActionTime, ...]:
    """Project the planned operations from a recipe and process alone."""
    heating = has_mash_water_heating(process)
    phases = {stage["name"] for stage in process["stages"]}
    non_grain = "mixing" in phases and not heating
    include_extract = supports_fermentable_additions(process)
    additions = [
        (
            addition,
            "mixing"
            if recipe["type"] == "soda" and addition.fermentable_type == "juice"
            else _non_grain_phase(addition)
            if non_grain
            else _phase(addition),
        )
        for addition in _recipe_additions(
            recipe,
            include_finings=heating,
            include_extract=include_extract,
            non_grain=non_grain,
        )
    ]
    placed: set[tuple[IngredientKind, int]] = set()
    plan: list[PlannedActionTime] = []
    for stage in process["stages"]:
        duration = stage_duration(stage, recipe)
        stage_plan: list[PlannedActionTime] = []
        if stage["name"] == "mash_water_heating":
            for addition, phase in additions:
                if _initial_charge(addition, phase):
                    stage_plan.append(
                        PlannedActionTime(stage["name"], None, None, None, addition)
                    )
                    placed.add((addition.kind, addition.index))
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
                        (heating and _initial_charge(addition, phase))
                        or phase != parameters["phase"]
                        or not addition.supported
                        or (
                            non_grain
                            and (
                                (addition.kind, addition.index) in placed
                                or _non_grain_phase_reason(phase, phases) is not None
                            )
                        )
                        or addition.kind != parameters["ingredient_kind"]
                    ):
                        continue
                    timing = _normalize(recipe, addition.timing, phase)
                    if non_grain and phase == "cooling" and "step" in addition.timing:
                        steps = (
                            recipe["boil"].get("boil_steps", [])
                            if "boil" in recipe
                            else []
                        )
                        if not steps or addition.timing["step"] != len(steps):
                            timing = None
                    stage_plan.append(
                        PlannedActionTime(
                            stage["name"],
                            command["name"],
                            timing,
                            _addition_elapsed(
                                timing, duration, phase, strict=heating or non_grain
                            ),
                            addition,
                            phase,
                            _steep_temperature(recipe, addition.timing, phase),
                            non_grain=non_grain,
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
            _ordered_stage_plan(
                stage_plan, relative_boil=(heating or non_grain) and duration is None
            )
        )
    plan.extend(
        PlannedActionTime(
            None,
            None,
            None,
            None,
            addition,
            phase=phase if non_grain else None,
            phase_reason=_non_grain_phase_reason(phase, phases)
            if non_grain and _is_in_process(addition)
            else None,
            non_grain=non_grain,
        )
        for addition, phase in additions
        if (addition.kind, addition.index) not in placed
        and (non_grain or _is_in_process(addition))
    )
    return tuple(plan)


def manual_additions(
    recipe: RecipeType,
    plan: Sequence[PlannedActionTime],
) -> Iterator[RecipeAddition]:
    """Find authored additions without a command or initial-charge placement."""
    placed = {
        (row.addition.kind, row.addition.index)
        for row in plan
        if row.stage is not None and row.addition is not None
    }
    for addition in _recipe_additions(
        recipe, include_finings=True, include_extract=True
    ):
        if (
            (addition.kind, addition.index) not in placed
            and addition.amount["value"] != 0
            and addition.timing.get("use")
            not in {"add_to_fermentation", "add_to_package"}
        ):
            yield addition


def requires_manual_timing(row: PlannedActionTime, boil_time: TimeType | None) -> bool:
    """Use the same timing limitation for the overview and the operation row."""
    if row.non_grain and row.addition is not None:
        conditions = row.addition.timing
        if not conditions.keys() - {"use", "continuous"} and not conditions.get(
            "continuous"
        ):
            return False
    return row.command is not None and (
        row.timing is None
        or (row.phase == "boil" and boil_times(row, boil_time) == (None, None))
    )


def validate_extract_additions(brew: Brew) -> None:
    """Check that new facts refer to unique positions in the pinned process."""
    if "recipe_id" in brew:
        return
    facts = [
        entry
        for entry in brew["journal"]
        if entry["type"] == "ingredient_added"
        and entry["ingredient_kind"] == "fermentable"
    ]
    if not facts:
        return
    allowed = {
        (row.stage, row.addition.index): is_mass(row.addition.amount)
        for row in build_action_time_plan(brew)
        if row.command is not None
        and row.addition is not None
        and row.addition.kind == "fermentable"
    }
    if len(
        {(entry["stage"], entry["recipe_addition_index"]) for entry in facts}
    ) != len(facts) or any(
        allowed.get((entry["stage"], entry["recipe_addition_index"]))
        != is_mass(entry["amount"])
        for entry in facts
    ):
        raise ValueError(
            "Extract addition does not match the pinned recipe and process"
        )
