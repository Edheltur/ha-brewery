"""Pinned forced-carbonation execution and its read model."""

# ruff: noqa: TID252
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Literal, cast
from uuid import uuid4

from ..domain.efsm import AvailableTransition, ProcessExecutor, StageState

if TYPE_CHECKING:
    from ..models.generated.batch import (
        CarbonationFact,
        CarbonationSession,
        CarbonationStageEntry,
    )
    from ..models.generated.process import Process

type Mode = Literal["continuous", "periodic"]
type Payload = dict[str, object]


@dataclass(frozen=True)
class Context:
    """Live carbonation data for a single entry in a session."""

    mode: Mode
    measurement: CarbonationFact | None = None

    def guards(self) -> dict[str, object]:
        """Resolve the mutually exclusive mode guards."""
        return {
            "continuous": self.mode == "continuous",
            "periodic": self.mode == "periodic",
            "to_continuous": self.mode == "periodic",
            "to_periodic": self.mode == "continuous",
        }

    def confirmed(self) -> frozenset[str]:
        """Report pressure evidence for the current entry."""
        return (
            frozenset({"check_pressure"})
            if self.measurement is not None
            else frozenset()
        )


@dataclass(frozen=True)
class Effect:
    """A transition's proposed result, to be committed with the new entry."""

    fact: CarbonationFact | None = None
    final_fact: CarbonationFact | None = None
    completed: bool = False


def _connect(
    _state: StageState, _context: Context, payload: Payload, at: datetime
) -> Effect:
    if "pressure_bar" not in payload:
        return Effect()
    return Effect(
        fact={
            "id": uuid4().hex,
            "kind": "regulator_setting",
            "at": at.isoformat(),
            "pressure_bar": cast("float", payload["pressure_bar"]),
        }
    )


def _charge(
    _state: StageState, _context: Context, payload: Payload, at: datetime
) -> Effect:
    fact: CarbonationFact = {
        "id": uuid4().hex,
        "kind": "co2_added",
        "at": at.isoformat(),
    }
    if "pressure_before_bar" in payload:
        fact["pressure_before_bar"] = cast("float", payload["pressure_before_bar"])
    if "pressure_after_bar" in payload:
        fact["pressure_after_bar"] = cast("float", payload["pressure_after_bar"])
    if "temperature_c" in payload:
        fact["temperature_c"] = cast("float", payload["temperature_c"])
    return Effect(fact=fact)


def _finish(
    _state: StageState, context: Context, _payload: Payload, _at: datetime
) -> Effect:
    return Effect(final_fact=context.measurement, completed=True)


TRANSITION_HANDLERS = {"connect": _connect, "charge": _charge, "finish": _finish}


def _executor(process: Process) -> ProcessExecutor[Context, Payload, Effect]:
    return ProcessExecutor(
        process,
        {},
        transition_handlers=TRANSITION_HANDLERS,
    )


def _current(session: CarbonationSession) -> tuple[StageState, Context]:
    entry = session["process_execution"]["entries"][-1]
    at = datetime.fromisoformat(entry["at"])
    measurement = max(
        (
            fact
            for fact in reversed(session.get("facts", ()))
            if fact["kind"] == "pressure_reading"
            and fact.get("stage_entry_id") == entry["id"]
            and datetime.fromisoformat(fact["at"]) >= at
        ),
        key=lambda fact: datetime.fromisoformat(fact["at"]),
        default=None,
    )
    return StageState(entry["stage"], at), Context(entry["mode"], measurement)


def _commands(
    executor: ProcessExecutor[Context, Payload, Effect],
    state: StageState,
    context: Context,
    at: datetime,
) -> tuple[AvailableTransition, ...]:
    return tuple(
        command
        for command in executor.inspect_commands(
            state,
            context,
            observed_at=at,
            facts=context.guards(),
            confirmed=context.confirmed(),
        )
        if isinstance(command, AvailableTransition)
    )


type SupplyState = Literal["unknown", "connected", "disconnected"]


@dataclass(frozen=True)
class SupplyObservation:
    """An observed supply state and its known setting, if any."""

    at: datetime
    state: SupplyState
    pressure_bar: float | None = None

    def project(self) -> dict[str, object]:
        """Keep unknown states and unavailable pressures distinct."""
        return {
            "at": self.at.isoformat(),
            "state": self.state,
            **(
                {"pressure_bar": self.pressure_bar}
                if self.pressure_bar is not None
                else {}
            ),
        }


def supply_observations(session: CarbonationSession) -> list[SupplyObservation]:
    """Order explicit supply evidence, using journal order for equal-time transitions."""
    execution = session.get("process_execution")
    entries = execution["entries"] if execution is not None else ()
    facts = {fact["id"]: fact for fact in session.get("facts", ())}
    transitions: list[SupplyObservation] = []
    for entry in entries:
        if "supply" not in entry:
            continue
        at = datetime.fromisoformat(entry["at"])
        pressure = None
        if entry["command"] == "connect" and "effect_fact" in entry:
            fact = facts.get(entry["effect_fact"]["id"])
            if (
                fact
                and fact["kind"] == "regulator_setting"
                and datetime.fromisoformat(fact["at"]) == at
            ):
                pressure = fact.get("pressure_bar")
                del facts[fact["id"]]
        transitions.append(SupplyObservation(at, entry["supply"], pressure))
    manual = [
        SupplyObservation(
            datetime.fromisoformat(fact["at"]),
            "connected" if fact["kind"] == "regulator_setting" else "disconnected",
            fact.get("pressure_bar"),
        )
        for fact in facts.values()
        if fact["kind"] in {"regulator_setting", "regulator_disconnected"}
    ]
    return sorted([*manual, *transitions], key=lambda observation: observation.at)


def projection(session: CarbonationSession, at: datetime) -> dict[str, object] | None:
    """Project transition names and warnings for a session, including legacy adoption."""
    if session["method"] != "forced" or "started_at" not in session:
        return None
    if "process_execution" not in session:
        if "ended_at" in session:
            return None
        return {
            "commands": [
                {
                    "name": "adopt_continuous",
                    "stages": list(_adoption_stages("continuous")),
                },
                {
                    "name": "adopt_periodic",
                    "stages": list(_adoption_stages("periodic")),
                },
            ]
        }
    state, context = _current(session)
    return {
        "stage": state.stage,
        "mode": context.mode,
        "entered_at": state.entered_at.isoformat(),
        "commands": [
            {"name": item.name, "skipped_actions": list(item.skipped_actions)}
            for item in _commands(
                _executor(session["process_execution"]["process"]), state, context, at
            )
        ],
    }


def _adoption_stages(mode: Mode) -> tuple[str, ...]:
    return (
        ("connecting", "saturating", "checking")
        if mode == "continuous"
        else ("charging", "resting", "checking")
    )


def _target_mode(mode: Mode, command: str) -> Mode:
    if command.startswith("switch_continuous"):
        return "continuous"
    if command.startswith("switch_periodic"):
        return "periodic"
    return mode


def _entry_id(payload: Payload) -> str:
    value = payload.get("entry_id")
    if value is None:
        return uuid4().hex
    if not isinstance(value, str) or not value:
        raise ValueError("An entry ID must be a nonempty string")
    return value


def initialize(
    session: CarbonationSession,
    process: Process,
    command: str,
    payload: Payload,
    at: datetime,
    *,
    legacy: bool,
) -> None:
    """Make an initial, explicitly confirmed entry with no synthetic past."""
    prefix = "adopt" if legacy else "start"
    if payload.keys() - {"entry_id", "stage" if legacy else "session"}:
        raise ValueError("Unexpected forced session initialization parameters")
    if command not in {f"{prefix}_continuous", f"{prefix}_periodic"}:
        raise ValueError("Expected an explicit forced carbonation mode")
    mode: Mode = "continuous" if command.endswith("_continuous") else "periodic"
    executor = _executor(process)
    context = Context(mode)
    initial = executor.initial_state(at)
    entered = executor.execute(
        initial, context, f"start_{mode}", {}, occurred_at=at, facts=context.guards()
    ).state.stage
    if legacy:
        stage = payload.get("stage")
        if not isinstance(stage, str) or stage not in _adoption_stages(mode):
            raise ValueError("Choose the current stage of the existing session")
        entered = stage
    session["process_execution"] = {
        "process": process,
        "entries": [
            {
                "id": _entry_id(payload),
                "stage": entered,
                "at": at.isoformat(),
                "mode": mode,
                "command": command,
                "skipped": [],
            }
        ],
    }


def apply(
    session: CarbonationSession,
    command: str,
    payload: Payload,
    at: datetime,
    *,
    confirm_skips: bool,
) -> None:
    """Apply one available transition to an isolated in-transaction candidate."""
    valid_key = {
        "connect": {"pressure_bar"},
        "charge": {"pressure_before_bar", "pressure_after_bar", "temperature_c"},
        "finish": {"co2_fraction"},
        "finish_early": {"co2_fraction"},
        "switch_continuous": {"supply"},
        "switch_periodic": {"supply"},
    }.get(command, set())
    if payload.keys() - (valid_key | {"entry_id"}):
        raise ValueError("Unexpected carbonation transition parameters")
    execution = session["process_execution"]
    executor = _executor(execution["process"])
    state, context = _current(session)
    offered = next(
        (
            item
            for item in _commands(executor, state, context, at)
            if item.name == command
        ),
        None,
    )
    if offered is None or at < state.entered_at:
        raise ValueError("The forced carbonation command is unavailable")
    result = executor.execute(
        state,
        context,
        command,
        payload,
        occurred_at=at,
        facts=context.guards(),
        confirmed=context.confirmed(),
        confirm_skips=confirm_skips,
    )
    mode = _target_mode(context.mode, command)
    execution["entries"].append(
        {
            "id": _entry_id(payload),
            "stage": result.state.stage,
            "at": at.isoformat(),
            "mode": mode,
            "command": command,
            "skipped": list(offered.skipped_actions),
        }
    )
    new_entry = execution["entries"][-1]
    if command.startswith("switch_"):
        supply = payload.get("supply", "unknown")
        if supply not in ("unknown", "connected", "disconnected"):
            raise ValueError("Unknown CO₂ supply state")
        new_entry["supply"] = supply
    elif command == "connect":
        new_entry["supply"] = "connected"
    elif command == "charge":
        new_entry["supply"] = "disconnected"
    effect = result.action_result
    if effect is None:
        return
    if effect.fact is not None:
        session.setdefault("facts", []).append(effect.fact)
        new_entry["effect_fact"] = effect.fact.copy()
    if effect.completed:
        _complete(session, effect.final_fact, payload, at)


def _complete(
    session: CarbonationSession,
    measurement: CarbonationFact | None,
    payload: Payload,
    at: datetime,
) -> None:
    if measurement is not None:
        session["process_execution"]["entries"][-1]["final_fact"] = measurement.copy()
    finish = at.isoformat()
    session["ended_at"] = finish
    for assignments in (
        session.get("spunding_assignments", ()),
        session.get("temperature_assignments", ()),
    ):
        for assignment in assignments:
            assignment.setdefault("ended_at", finish)
    final = session.get("final_measurements", {}).copy()
    final.pop("pressure_bar", None)
    final.pop("temperature_c", None)
    if measurement is not None:
        final["pressure_bar"] = measurement["pressure_bar"]
        if "temperature_c" in measurement:
            final["temperature_c"] = measurement["temperature_c"]
    if "co2_fraction" in payload:
        final["co2_fraction"] = cast("float", payload["co2_fraction"])
    session["final_measurements"] = final


def bind_facts(previous: CarbonationSession, candidate: CarbonationSession) -> None:
    """Bind new current readings while keeping prior entry identities immutable."""
    entry = previous["process_execution"]["entries"][-1]
    existing = {fact["id"]: fact for fact in previous.get("facts", ())}
    for fact in candidate.get("facts", ()):
        fact.pop("stage_entry_id", None)
        old = existing.get(fact["id"])
        if old is not None:
            if "stage_entry_id" in old:
                fact["stage_entry_id"] = old["stage_entry_id"]
        elif (
            entry["stage"] == "checking"
            and fact["kind"] == "pressure_reading"
            and datetime.fromisoformat(fact["at"])
            >= datetime.fromisoformat(entry["at"])
        ):
            fact["stage_entry_id"] = entry["id"]


def bind_live_reading(
    session: CarbonationSession, fact: CarbonationFact, at: datetime
) -> None:
    """Bind HA pressure evidence to the current checking entry at commit time."""
    if fact["kind"] == "pressure_reading" and "process_execution" in session:
        entry = session["process_execution"]["entries"][-1]
        if entry["stage"] == "checking" and at >= datetime.fromisoformat(entry["at"]):
            fact["stage_entry_id"] = entry["id"]


def _validate_transition_evidence(
    entry: CarbonationStageEntry, previous: CarbonationStageEntry
) -> None:
    command = entry["command"]
    at = datetime.fromisoformat(entry["at"])
    effect = entry.get("effect_fact")
    expected = {"connect": "regulator_setting", "charge": "co2_added"}.get(command)
    if effect is not None:
        allowed = (
            {"pressure_bar"}
            if command == "connect"
            else {
                "pressure_before_bar",
                "pressure_after_bar",
                "temperature_c",
            }
        )
        if (
            effect["kind"] != expected
            or datetime.fromisoformat(effect["at"]) != at
            or effect.keys() - ({"id", "kind", "at"} | allowed)
            or (command == "connect" and "pressure_bar" not in effect)
        ):
            raise ValueError("Invalid carbonation transition effect")
    elif command == "charge":
        raise ValueError("A charge transition requires its recorded effect")

    final = entry.get("final_fact")
    if final is not None and (
        command != "finish"
        or entry["stage"] != "completed"
        or previous["stage"] != "checking"
        or entry["skipped"]
        or final["kind"] != "pressure_reading"
        or "pressure_bar" not in final
        or final.keys() & {"pressure_before_bar", "pressure_after_bar", "sg_20_20"}
        or not _valid_final_temperature(final)
        or final.get("stage_entry_id") != previous["id"]
        or not datetime.fromisoformat(previous["at"])
        <= datetime.fromisoformat(final["at"])
        <= at
    ):
        raise ValueError("Invalid carbonation final pressure evidence")
    if command == "finish" and final is None and entry["skipped"] != ["check_pressure"]:
        raise ValueError(
            "A finished check requires pressure evidence or confirmed skip"
        )


def _valid_final_temperature(fact: CarbonationFact) -> bool:
    if "temperature_at" not in fact:
        return True
    return {
        "temperature_assignment_id",
        "temperature_c",
    } <= fact.keys() and datetime.fromisoformat(
        fact["temperature_at"]
    ) <= datetime.fromisoformat(fact["at"])


def _validate_entry_supply(entry: CarbonationStageEntry) -> None:
    command = entry["command"]
    supply = entry.get("supply")
    if command in {"switch_continuous", "switch_periodic"}:
        if supply is None:
            raise ValueError("A mode switch requires a supply observation")
    elif supply != {"connect": "connected", "charge": "disconnected"}.get(command):
        raise ValueError("Invalid supply observation for carbonation command")


def validate_history(session: CarbonationSession) -> None:
    """Validate the pinned journal independently of the current packaged graph."""
    pinned = session.get("process_execution")
    if pinned is None:
        return
    if session["method"] != "forced" or "started_at" not in session:
        raise ValueError("A forced process requires an actual forced session")
    executor = _executor(pinned["process"])
    first, *rest = pinned["entries"]
    state = StageState(first["stage"], datetime.fromisoformat(first["at"]))
    mode = first["mode"]
    context = Context(mode)
    initial = executor.initial_state(state.entered_at)
    if first["command"] == f"start_{mode}":
        initial_commands = _commands(executor, initial, context, state.entered_at)
        if not any(
            item.name == first["command"] and item.to == state.stage
            for item in initial_commands
        ):
            raise ValueError("Invalid first carbonation entry")
    elif first["command"] != f"adopt_{mode}" or state.stage not in _adoption_stages(
        mode
    ):
        raise ValueError("Invalid first carbonation entry")
    if state.entered_at < datetime.fromisoformat(session["started_at"]):
        raise ValueError("The process cannot predate the session")
    if first["skipped"] or first.keys() & {"effect_fact", "final_fact", "supply"}:
        raise ValueError(
            "The first carbonation entry cannot contain transition evidence"
        )
    ids = {first["id"]}
    previous = first
    checks = {first["id"]} if state.stage == "checking" else set()
    for entry in rest:
        at = datetime.fromisoformat(entry["at"])
        offered = next(
            (
                item
                for item in _commands(executor, state, context, at)
                if item.name == entry["command"]
            ),
            None,
        )
        if (
            entry["id"] in ids
            or at < state.entered_at
            or offered is None
            or offered.to != entry["stage"]
            or entry["skipped"] not in ([], list(offered.skipped_actions))
            or entry["mode"] != _target_mode(context.mode, entry["command"])
        ):
            raise ValueError("Invalid carbonation transition history")
        _validate_transition_evidence(entry, previous)
        _validate_entry_supply(entry)
        previous = entry
        ids.add(entry["id"])
        state = StageState(entry["stage"], at)
        context = Context(entry["mode"])
        if state.stage == "checking":
            checks.add(entry["id"])
    _commands(executor, state, context, state.entered_at)
    end = session.get("ended_at")
    if (state.stage == "completed") != (end is not None) or (
        end is not None and datetime.fromisoformat(end) != state.entered_at
    ):
        raise ValueError("The carbonation completion does not match the journal")
    for fact in session.get("facts", ()):
        if "stage_entry_id" in fact and (
            fact["kind"] != "pressure_reading" or fact["stage_entry_id"] not in checks
        ):
            raise ValueError("Invalid carbonation reading entry")
