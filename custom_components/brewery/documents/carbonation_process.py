"""Pinned carbonation execution and its read model."""

# ruff: noqa: TID252
from collections.abc import Callable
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

    mode: Mode | None
    measurement: CarbonationFact | None = None
    valve_id: str | None = None

    def guards(self) -> dict[str, object]:
        """Resolve the mutually exclusive mode guards."""
        if self.mode is None:
            return {}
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
    primer_mass_g: float | None = None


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


def _set_spunding(
    _state: StageState, context: Context, payload: Payload, at: datetime
) -> Effect:
    if "pressure_bar" not in payload:
        return Effect()
    fact: CarbonationFact = {
        "id": uuid4().hex,
        "kind": "spunding_setting",
        "at": at.isoformat(),
        "pressure_bar": cast("float", payload["pressure_bar"]),
    }
    if context.valve_id is not None:
        fact["spunding_assignment_id"] = context.valve_id
    return Effect(fact=fact)


def _confirm_primer(
    _state: StageState, _context: Context, payload: Payload, _at: datetime
) -> Effect:
    return Effect(primer_mass_g=cast("float | None", payload.get("actual_mass_g")))


type TransitionHandlers = dict[
    str, Callable[[StageState, Context, Payload, datetime], Effect]
]

TRANSITION_HANDLERS: TransitionHandlers = {
    "connect": _connect,
    "charge": _charge,
    "finish": _finish,
}
PRIMING_HANDLERS: TransitionHandlers = {
    "confirm_primer": _confirm_primer,
    "finish": _finish,
}
SPUNDING_HANDLERS: TransitionHandlers = {
    "set_spunding": _set_spunding,
    "finish": _finish,
}

_HANDLERS = {
    "forced": TRANSITION_HANDLERS,
    "spunding": SPUNDING_HANDLERS,
    "priming": PRIMING_HANDLERS,
}


def _executor(
    process: Process, method: str
) -> ProcessExecutor[Context, Payload, Effect]:
    return ProcessExecutor(
        process,
        {},
        transition_handlers=_HANDLERS[method],
    )


def _current(
    session: CarbonationSession, observed_at: datetime
) -> tuple[StageState, Context]:
    entry = session["process_execution"]["entries"][-1]
    at = datetime.fromisoformat(entry["at"])
    spunding = session["method"] == "spunding"
    measurement = max(
        (
            fact
            for fact in reversed(session.get("facts", ()))
            if entry["stage"] == "checking"
            and fact["kind"] == "pressure_reading"
            and "pressure_bar" in fact
            and fact.get("stage_entry_id") == entry["id"]
            and datetime.fromisoformat(fact["at"]) >= at
            and datetime.fromisoformat(fact["at"]) <= observed_at
        ),
        key=lambda fact: datetime.fromisoformat(fact["at"]),
        default=None,
    )
    valve_id = (
        next(
            (
                valve["id"]
                for valve in session.get("spunding_assignments", ())
                if "ended_at" not in valve
                and datetime.fromisoformat(valve["started_at"]) <= observed_at
            ),
            None,
        )
        if spunding
        else None
    )
    return StageState(entry["stage"], at), Context(
        entry.get("mode"), measurement, valve_id
    )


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
    if "started_at" not in session:
        return None
    method = session["method"]
    if method == "priming" and "priming" not in session:
        return None
    if "process_execution" not in session:
        if "ended_at" in session:
            return None
        if method != "forced":
            return {
                "commands": [
                    {
                        "name": f"adopt_{method}",
                        "stages": list(_adoption_stages(method)),
                    }
                ]
            }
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
    state, context = _current(session, at)
    return {
        "stage": state.stage,
        **({"mode": context.mode} if context.mode is not None else {}),
        "entered_at": state.entered_at.isoformat(),
        "commands": [
            {"name": item.name, "skipped_actions": list(item.skipped_actions)}
            for item in _commands(
                _executor(session["process_execution"]["process"], method),
                state,
                context,
                at,
            )
        ],
    }


_SPUNDING_STAGES = ("setting_spunding", "spunding", "checking")


def _adoption_stages(family: str) -> tuple[str, ...]:
    if family == "priming":
        return ("adding_primer", "conditioning", "checking")
    if family == "spunding":
        return _SPUNDING_STAGES
    return (
        ("connecting", "saturating", "checking")
        if family == "continuous"
        else ("charging", "resting", "checking")
    )


def _target_mode(mode: Mode | None, command: str) -> Mode | None:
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
        raise ValueError("Unexpected carbonation initialization parameters")
    method = session["method"]
    modes = ("continuous", "periodic") if method == "forced" else (method,)
    if command not in {f"{prefix}_{name}" for name in modes}:
        raise ValueError("Expected an explicit carbonation start or adoption command")
    mode: Mode | None = None
    if method == "forced":
        mode = "continuous" if command.endswith("_continuous") else "periodic"
    executor = _executor(process, method)
    context = Context(mode)
    initial = executor.initial_state(at)
    entered = executor.execute(
        initial,
        context,
        f"start_{mode or method}",
        {},
        occurred_at=at,
        facts=context.guards(),
    ).state.stage
    if legacy:
        stage = payload.get("stage")
        if not isinstance(stage, str) or stage not in _adoption_stages(mode or method):
            raise ValueError("Choose the current stage of the existing session")
        entered = stage
    session["process_execution"] = {
        "process": process,
        "entries": [_entry(StageState(entered, at), command, payload, mode, [])],
    }


def _entry(
    state: StageState,
    command: str,
    payload: Payload,
    mode: Mode | None,
    skipped: list[str],
) -> CarbonationStageEntry:
    entry: CarbonationStageEntry = {
        "id": _entry_id(payload),
        "stage": state.stage,
        "at": state.entered_at.isoformat(),
        "command": command,
        "skipped": skipped,
    }
    if mode is not None:
        entry["mode"] = mode
    return entry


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
        "charge": {
            "pressure_before_bar",
            "pressure_after_bar",
            "temperature_c",
            "supply",
        },
        "finish": {"co2_fraction"},
        "finish_early": {"co2_fraction"},
        "switch_continuous": {"supply"},
        "switch_periodic": {"supply"},
    }.get(command, set())
    method = session["method"]
    execution = session["process_execution"]
    from_entry = payload.get("from_entry_id")
    if (method != "forced" or from_entry is not None) and (
        from_entry != execution["entries"][-1]["id"]
    ):
        raise ValueError(f"The {method} stage entry changed")
    if method != "forced":
        if method == "priming":
            valid_key = {
                "confirm_primer": {"actual_mass_g"},
                "finish": {"note"},
            }.get(command, set())
        else:
            valid_key = {
                "confirm_spunding": {"pressure_bar"},
                "finish": {"note"},
            }.get(command, set())
    if payload.keys() - (valid_key | {"entry_id", "from_entry_id"}):
        raise ValueError("Unexpected carbonation transition parameters")
    executor = _executor(execution["process"], method)
    state, context = _current(session, at)
    offered = next(
        (
            item
            for item in _commands(executor, state, context, at)
            if item.name == command
        ),
        None,
    )
    if offered is None or at < state.entered_at:
        raise ValueError("The carbonation command is unavailable")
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
    new_entry = _entry(
        result.state, command, payload, mode, list(offered.skipped_actions)
    )
    execution["entries"].append(new_entry)
    _record_transition_effect(
        session, new_entry, context, payload, result.action_result, at
    )


def _record_transition_effect(
    session: CarbonationSession,
    new_entry: CarbonationStageEntry,
    context: Context,
    payload: Payload,
    effect: Effect | None,
    at: datetime,
) -> None:
    command = new_entry["command"]
    if command.startswith("switch_") or command == "charge":
        supply = payload.get("supply", "unknown")
        if supply not in ("unknown", "connected", "disconnected"):
            raise ValueError("Unknown CO₂ supply state")
        new_entry["supply"] = supply
    elif command == "connect":
        new_entry["supply"] = "connected"
    if command == "continue_spunding" and context.measurement is not None:
        new_entry["check_fact"] = context.measurement.copy()
    if effect is None:
        return
    if effect.primer_mass_g is not None:
        session["priming"]["actual_mass_g"] = effect.primer_mass_g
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
    if "note" in payload:
        final["note"] = cast("str", payload["note"])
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
    expected = {
        "connect": "regulator_setting",
        "charge": "co2_added",
        "confirm_spunding": "spunding_setting",
    }.get(command)
    if effect is not None:
        allowed = (
            {"pressure_bar"}
            if command == "connect"
            else {"pressure_bar", "spunding_assignment_id"}
            if command == "confirm_spunding"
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
            or (
                command in {"connect", "confirm_spunding"}
                and "pressure_bar" not in effect
            )
        ):
            raise ValueError("Invalid carbonation transition effect")
    elif command == "charge":
        raise ValueError("A charge transition requires its recorded effect")

    final = entry.get("final_fact")
    check = entry.get("check_fact")
    if final is not None and (command != "finish" or entry["stage"] != "completed"):
        raise ValueError("Invalid carbonation final pressure evidence")
    if check is not None and (command != "continue_spunding" or "mode" in entry):
        raise ValueError("Invalid spunding continuation evidence")
    reading = final if final is not None else check
    if reading is not None and (
        previous["stage"] != "checking"
        or entry["skipped"]
        or reading["kind"] != "pressure_reading"
        or "pressure_bar" not in reading
        or reading.keys() & {"pressure_before_bar", "pressure_after_bar", "sg_20_20"}
        or not _valid_final_temperature(reading)
        or reading.get("stage_entry_id") != previous["id"]
        or not datetime.fromisoformat(previous["at"])
        <= datetime.fromisoformat(reading["at"])
        <= at
    ):
        raise ValueError("Invalid carbonation check evidence")
    if (
        command in {"finish", "continue_spunding"}
        and reading is None
        and entry["skipped"] != ["check_pressure"]
    ):
        raise ValueError("Leaving a check requires pressure evidence or confirmed skip")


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
    if command in {"switch_continuous", "switch_periodic", "charge"}:
        if supply is None:
            raise ValueError("A mode switch requires a supply observation")
    elif supply != {"connect": "connected"}.get(command):
        raise ValueError("Invalid supply observation for carbonation command")


_PRIMING_TRANSITIONS = {
    ("preparing", "start_priming"): ("adding_primer", None),
    ("adding_primer", "confirm_primer"): ("conditioning", "confirm_primer"),
    ("conditioning", "check"): ("checking", None),
    ("checking", "continue_conditioning"): ("conditioning", None),
    ("checking", "finish"): ("completed", "finish"),
}


def _validate_priming_session(session: CarbonationSession) -> None:
    if (
        "priming" not in session
        or session.keys() & {"facts", "spunding_assignments", "temperature_assignments"}
        or session.get("final_measurements", {}).keys() - {"note"}
        or ("final_measurements" in session and "ended_at" not in session)
    ):
        raise ValueError("Invalid priming process evidence")

    pinned = session["process_execution"]
    first = pinned["entries"][0]
    if first["command"] == "start_priming" and (
        first["stage"] != "adding_primer"
        or (len(pinned["entries"]) == 1 and "actual_mass_g" in session["priming"])
    ):
        raise ValueError("Primer mass requires a confirmed addition")

    process = pinned["process"]
    if process["initial_stage"] != "preparing" or process.get("common_commands"):
        raise ValueError("Invalid priming process graph")
    for stage in process["stages"]:
        for command in stage.get("commands", ()):
            if _PRIMING_TRANSITIONS.get((stage["name"], command["name"])) != (
                command.get("to"),
                command.get("handler"),
            ):
                raise ValueError("Invalid priming process graph")


def _validate_priming_transition(
    entry: CarbonationStageEntry, previous: CarbonationStageEntry
) -> None:
    if entry["skipped"] or entry.keys() & {
        "effect_fact",
        "check_fact",
        "final_fact",
        "supply",
    }:
        raise ValueError("Invalid priming transition evidence")
    transition = _PRIMING_TRANSITIONS.get((previous["stage"], entry["command"]))
    if transition is None or transition[0] != entry["stage"]:
        raise ValueError("Invalid priming transition")


def _validate_pressure_transition(
    entry: CarbonationStageEntry, previous: CarbonationStageEntry
) -> None:
    _validate_transition_evidence(entry, previous)
    _validate_entry_supply(entry)


def _validate_first_entry(
    executor: ProcessExecutor[Context, Payload, Effect],
    first: CarbonationStageEntry,
    state: StageState,
    context: Context,
    family: str,
    started_at: str,
) -> None:
    initial = executor.initial_state(state.entered_at)
    if first["command"] == f"start_{family}":
        initial_commands = _commands(executor, initial, context, state.entered_at)
        if not any(
            item.name == first["command"] and item.to == state.stage
            for item in initial_commands
        ):
            raise ValueError("Invalid first carbonation entry")
    elif first["command"] != f"adopt_{family}" or state.stage not in _adoption_stages(
        family
    ):
        raise ValueError("Invalid first carbonation entry")
    if state.entered_at < datetime.fromisoformat(started_at):
        raise ValueError("The process cannot predate the session")
    if first["skipped"] or first.keys() & {
        "effect_fact",
        "check_fact",
        "final_fact",
        "supply",
    }:
        raise ValueError(
            "The first carbonation entry cannot contain transition evidence"
        )


def validate_history(session: CarbonationSession) -> None:
    """Validate the pinned journal independently of the current packaged graph."""
    pinned = session.get("process_execution")
    if pinned is None:
        return
    if "started_at" not in session:
        raise ValueError("A carbonation process requires an actual session")
    method = session["method"]
    if method == "priming":
        _validate_priming_session(session)
    executor = _executor(pinned["process"], method)
    first, *rest = pinned["entries"]
    state = StageState(first["stage"], datetime.fromisoformat(first["at"]))
    mode = first.get("mode")
    if (method == "forced") != (mode is not None):
        raise ValueError("Invalid carbonation mode for this method")
    family = mode or method
    context = Context(mode)
    _validate_first_entry(
        executor, first, state, context, family, session["started_at"]
    )
    ids = {first["id"]}
    previous = first
    checks = {first["id"]} if state.stage == "checking" else set()
    validate_evidence = (
        _validate_priming_transition
        if method == "priming"
        else _validate_pressure_transition
    )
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
            or entry.get("mode") != _target_mode(context.mode, entry["command"])
        ):
            raise ValueError("Invalid carbonation transition history")
        validate_evidence(entry, previous)
        previous = entry
        ids.add(entry["id"])
        state = StageState(entry["stage"], at)
        context = Context(entry.get("mode"))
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
