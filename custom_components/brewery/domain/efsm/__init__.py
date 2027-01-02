"""Execute commands against a pinned brewery process."""

from collections.abc import Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Literal, Protocol, TypeIs

from .hints import resolve_pointer

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.process import (
        Action,
        Process,
        Transition,
    )


class InvalidProcess(ValueError):
    """The process snapshot cannot be executed with the registered handlers."""


class CommandUnavailable(ValueError):
    """The command is unknown or unavailable in the current stage."""


class StageExitConfirmationRequired(ValueError):
    """The transition would skip applicable unfinished actions."""

    def __init__(self, actions: tuple[str, ...]) -> None:
        super().__init__("Unfinished actions: " + ", ".join(actions))
        self.actions = actions


type ActionStatus = Literal["not_applicable", "blocked", "available", "completed"]


@dataclass(frozen=True, slots=True)
class ActionAvailability:
    """An action's status and its parameters when offered."""

    name: str
    status: ActionStatus
    command: AvailableAction | None = None


@dataclass(frozen=True, slots=True)
class StageState:
    """The current stage and its entry time, supplied by the caller."""

    stage: str
    entered_at: datetime


@dataclass(frozen=True, slots=True)
class AvailableAction:
    """An internal action and its offered parameters."""

    name: str
    action_type: str
    parameters: Mapping[str, object]


@dataclass(frozen=True, slots=True)
class AvailableTransition:
    """A transition and its destination stage."""

    name: str
    to: str
    skipped_actions: tuple[str, ...] = ()
    blocking_actions: tuple[str, ...] = ()


type CommandAvailability = ActionAvailability | AvailableTransition


@dataclass(frozen=True, slots=True)
class Execution[Result]:
    """The resulting stage and optional handler output."""

    state: StageState
    action_result: Result | None = None
    confirmed_action: str | None = None


class ActionHandler[Context, Payload, Result](Protocol):
    """Handle a registered action type, treating the action definition as read-only."""

    def validate(self, action: Action) -> None:
        """Reject unsupported action parameters with ValueError."""

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Context,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object] | None:
        """Compute command parameters without side effects, or return None if blocked."""

    def is_complete(self, action: Action, state: StageState, context: Context) -> bool:
        """Check the action-specific completion condition."""

    def execute(
        self,
        action: Action,
        state: StageState,
        context: Context,
        payload: Payload,
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Result:
        """Execute an available action and return its result."""


def _is_transition(command: Action | Transition) -> TypeIs[Transition]:
    return "to" in command


class ProcessExecutor[Context, Payload, Result]:
    """Index a structurally validated process without storing live brew state."""

    def __init__(
        self,
        process: Process,
        handlers: Mapping[str, ActionHandler[Context, Payload, Result]],
        *,
        transition_handlers: Mapping[
            str, Callable[[StageState, Context, Payload, datetime], Result]
        ]
        | None = None,
    ) -> None:
        self._handlers = dict(handlers)
        self._transition_handlers = dict(transition_handlers or {})
        snapshot = deepcopy(process)
        self._initial_stage = snapshot["initial_stage"]
        stage_names = {stage["name"] for stage in snapshot["stages"]}
        if len(stage_names) != len(snapshot["stages"]):
            raise InvalidProcess("Duplicate stage name")
        if self._initial_stage not in stage_names:
            raise InvalidProcess(f"Unknown initial stage {self._initial_stage!r}")

        self._commands: dict[str, dict[str, Action | Transition]] = {}
        common = self._index_commands(
            "common_commands", snapshot.get("common_commands", []), stage_names
        )
        for stage in snapshot["stages"]:
            name = stage["name"]
            local = stage.get("commands", [])
            if any(_is_transition(command) for command in local):
                indexed = self._index_commands(f"stage {name!r}", local, stage_names)
                if duplicates := sorted(indexed.keys() & common.keys()):
                    raise InvalidProcess(
                        f"Duplicate command {duplicates[0]!r} in stage {name!r}"
                    )
                self._commands[name] = indexed | common
                self._check_prerequisites(self._commands[name])
            elif local:
                raise InvalidProcess(f"Terminal stage {name!r} has commands")
            else:
                self._commands[name] = {}

    def _index_commands(
        self,
        location: str,
        commands: list[Action | Transition],
        stage_names: set[str],
    ) -> dict[str, Action | Transition]:
        indexed: dict[str, Action | Transition] = {}
        for command in commands:
            name = command["name"]
            if name in indexed:
                raise InvalidProcess(f"Duplicate command {name!r} in {location}")
            if not _is_transition(command) and command["type"] == "hop_refinement":
                if location == "common_commands" or any(
                    not _is_transition(item) and item["type"] == "hop_refinement"
                    for item in indexed.values()
                ):
                    raise InvalidProcess(
                        f"Invalid hop refinement declaration in {location}"
                    )
            if _is_transition(command):
                if (
                    "handler" in command
                    and command["handler"] not in self._transition_handlers
                ):
                    raise InvalidProcess(
                        f"Unregistered transition handler for {name!r}"
                    )
                if command["to"] not in stage_names:
                    raise InvalidProcess(
                        f"Unknown target {command['to']!r} for {name!r}"
                    )
            elif command["type"] != "confirm_operation":
                handler = self._handlers.get(command["type"])
                if handler is None:
                    raise InvalidProcess(
                        f"Unregistered action type {command['type']!r}"
                    )
                try:
                    handler.validate(command)
                except ValueError as err:
                    raise InvalidProcess(
                        f"Invalid parameters for {name!r} in {location}"
                    ) from err
            indexed[name] = command
        return indexed

    def initial_state(self, started_at: datetime) -> StageState:
        """Return the initial stage with the caller-supplied start time."""
        return StageState(self._initial_stage, started_at)

    def _stage_commands(self, state: StageState) -> Mapping[str, Action | Transition]:
        if state.stage not in self._commands:
            raise InvalidProcess(f"Unknown current stage {state.stage!r}")
        return self._commands[state.stage]

    @staticmethod
    def _check_prerequisites(commands: Mapping[str, Action | Transition]) -> None:
        dependencies = {
            name: set(command.get("prerequisites", []))
            for name, command in commands.items()
            if not _is_transition(command) and command["type"] == "confirm_operation"
        }
        for command in commands.values():
            if not _is_transition(command):
                for name in command.get("prerequisites", []):
                    if name not in dependencies:
                        raise InvalidProcess(f"Invalid prerequisite {name!r}")
        while dependencies:
            ready = {name for name, required in dependencies.items() if not required}
            if not ready:
                raise InvalidProcess("Cyclic prerequisites")
            dependencies = {
                name: required - ready
                for name, required in dependencies.items()
                if name not in ready
            }

    @staticmethod
    def _applies(pointer: str | None, facts: Mapping[str, object] | None) -> bool:
        if pointer is None:
            return True
        value = resolve_pointer(facts or {}, pointer)
        if not isinstance(value, bool):
            raise InvalidProcess(f"Expected a boolean fact at {pointer!r}")
        return value

    def _availability(
        self,
        action: Action,
        state: StageState,
        context: Context,
        facts: Mapping[str, object] | None,
        confirmed: frozenset[str],
        *,
        observed_at: datetime,
    ) -> ActionAvailability:
        name = action["name"]
        if not self._applies(action.get("applicable_when"), facts):
            return ActionAvailability(name, "not_applicable")
        if action["type"] == "confirm_operation" and name in confirmed:
            return ActionAvailability(name, "completed")

        commands = self._stage_commands(state)
        for required in action.get("prerequisites", []):
            prerequisite = commands[required]
            if _is_transition(prerequisite):
                raise InvalidProcess(f"Invalid prerequisite {required!r}")
            if (
                self._applies(prerequisite.get("applicable_when"), facts)
                and required not in confirmed
            ):
                return ActionAvailability(name, "blocked")

        parameters = (
            {}
            if action["type"] == "confirm_operation"
            else self._handlers[action["type"]].offer(
                action, state, context, observed_at=observed_at
            )
        )
        if parameters is None:
            return ActionAvailability(name, "blocked")
        command = AvailableAction(name, action["type"], deepcopy(dict(parameters)))
        return ActionAvailability(name, "available", command)

    def inspect_commands(
        self,
        state: StageState,
        context: Context,
        *,
        observed_at: datetime,
        facts: Mapping[str, object] | None = None,
        confirmed: frozenset[str] = frozenset(),
    ) -> tuple[CommandAvailability, ...]:
        """Report action statuses and transition availability in process order."""
        skipped = self._unfinished(state, context, facts, confirmed, "warn")
        blocking = self._unfinished(state, context, facts, confirmed, "block")
        commands: list[CommandAvailability] = []
        for name, command in self._stage_commands(state).items():
            if _is_transition(command):
                if not self._applies(command.get("guard"), facts):
                    continue
                target = command["to"]
                transition = (
                    AvailableTransition(name, target)
                    if target == "cancelled"
                    else AvailableTransition(name, target, skipped, blocking)
                )
                commands.append(transition)
            else:
                commands.append(
                    self._availability(
                        command,
                        state,
                        context,
                        facts,
                        confirmed,
                        observed_at=observed_at,
                    )
                )
        return tuple(commands)

    def require_stage_exit(
        self,
        state: StageState,
        context: Context,
        *,
        target: str,
        facts: Mapping[str, object] | None,
        confirmed: frozenset[str],
    ) -> None:
        """Reject an ordinary exit with unfinished required actions."""
        if target != "cancelled" and (
            blocking := self._unfinished(state, context, facts, confirmed, "block")
        ):
            raise CommandUnavailable(
                "Unfinished required actions: " + ", ".join(blocking)
            )

    def _unfinished(
        self,
        state: StageState,
        context: Context,
        facts: Mapping[str, object] | None,
        confirmed: frozenset[str],
        policy: Literal["warn", "block"],
    ) -> tuple[str, ...]:
        return tuple(
            name
            for name, action in self._stage_commands(state).items()
            if not _is_transition(action)
            and action["on_stage_exit"] == policy
            and self._applies(action.get("applicable_when"), facts)
            and not (
                name in confirmed
                if action["type"] == "confirm_operation"
                else self._handlers[action["type"]].is_complete(action, state, context)
            )
        )

    def validate_measurement_context(
        self,
        entry: Mapping[str, object],
        *,
        facts: Mapping[str, object],
    ) -> None:
        """Require a matching applicable measurement in the pinned stage."""
        stage = entry["stage"]
        if isinstance(stage, str) and any(
            not _is_transition(action)
            and action["type"] == "measurement"
            and (
                action["parameters"]["metric"]
                == ("sample" if entry["type"] == "sample" else entry["metric"])
                or (
                    action["parameters"]["metric"] == "wort_observation"
                    and entry.get("metric") in {"temperature", "volume"}
                )
            )
            and action["parameters"].get("checkpoint") == entry.get("checkpoint")
            and self._applies(action.get("applicable_when"), facts)
            for action in self._commands.get(stage, {}).values()
        ):
            return
        raise CommandUnavailable(
            "Measurement context is unavailable in the pinned process"
        )

    def historical_actions(
        self, state: StageState, *, facts: Mapping[str, object]
    ) -> tuple[Action, ...]:
        """List applicable internal actions in process order."""
        return tuple(
            action
            for action in self._stage_commands(state).values()
            if not _is_transition(action)
            and action["type"] != "hop_refinement"
            and self._applies(action.get("applicable_when"), facts)
        )

    def historical_action(
        self,
        state: StageState,
        name: str,
        *,
        facts: Mapping[str, object],
    ) -> Action:
        """Resolve an applicable internal action without live availability rules."""
        action = self._stage_commands(state).get(name)
        if (
            action is None
            or _is_transition(action)
            or action["type"] == "hop_refinement"
            or not self._applies(action.get("applicable_when"), facts)
        ):
            raise CommandUnavailable(f"Action {name!r} unavailable in {state.stage!r}")
        return action

    def execute(
        self,
        state: StageState,
        context: Context,
        name: str,
        payload: Payload,
        *,
        occurred_at: datetime,
        facts: Mapping[str, object] | None = None,
        confirmed: frozenset[str] = frozenset(),
        confirm_skips: bool = False,
    ) -> Execution[Result]:
        """Recheck availability and execute the command against the supplied state."""
        command = self._stage_commands(state).get(name)
        unavailable = f"Command {name!r} unavailable in {state.stage!r}"
        if command is None:
            raise CommandUnavailable(unavailable)
        if _is_transition(command):
            if not self._applies(command.get("guard"), facts):
                raise CommandUnavailable(unavailable)
            self.require_stage_exit(
                state, context, target=command["to"], facts=facts, confirmed=confirmed
            )
            if command["to"] != "cancelled":
                skipped = self._unfinished(state, context, facts, confirmed, "warn")
                if skipped and not confirm_skips:
                    raise StageExitConfirmationRequired(skipped)
            handler = command.get("handler")
            result = (
                self._transition_handlers[handler](state, context, payload, occurred_at)
                if handler is not None
                else None
            )
            return Execution(StageState(command["to"], occurred_at), result)

        offered = self._availability(
            command, state, context, facts, confirmed, observed_at=occurred_at
        )
        if offered.command is None:
            raise CommandUnavailable(unavailable)
        if command["type"] == "confirm_operation":
            if payload:
                raise ValueError("An operation confirmation takes no payload")
            return Execution(state, confirmed_action=name)
        result = self._handlers[command["type"]].execute(
            command,
            state,
            context,
            payload,
            parameters=offered.command.parameters,
            occurred_at=occurred_at,
        )
        return Execution(state, result)
