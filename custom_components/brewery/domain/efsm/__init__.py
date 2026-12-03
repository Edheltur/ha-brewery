"""Execute commands against a pinned brewery process."""

from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Protocol, TypeIs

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


type AvailableCommand = AvailableAction | AvailableTransition


@dataclass(frozen=True, slots=True)
class Execution[Result]:
    """The resulting stage and optional handler output."""

    state: StageState
    action_result: Result | None = None


class ActionHandler[Context, Payload, Result](Protocol):
    """Handle a registered action type, treating the action definition as read-only."""

    def validate(self, action: Action) -> None:
        """Reject unsupported action parameters with ValueError."""

    def offer(
        self, action: Action, state: StageState, context: Context
    ) -> Mapping[str, object] | None:
        """Compute command parameters without side effects, or return None if blocked."""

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
    ) -> None:
        self._handlers = dict(handlers)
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
            if _is_transition(command):
                if command["to"] not in stage_names:
                    raise InvalidProcess(
                        f"Unknown target {command['to']!r} for {name!r}"
                    )
            else:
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

    def _offer(
        self, command: Action | Transition, state: StageState, context: Context
    ) -> Mapping[str, object] | None:
        if _is_transition(command):
            return {}
        return self._handlers[command["type"]].offer(command, state, context)

    def available_commands(
        self, state: StageState, context: Context
    ) -> tuple[AvailableCommand, ...]:
        """List currently offered commands in process order."""
        available: list[AvailableCommand] = []
        for name, command in self._stage_commands(state).items():
            if _is_transition(command):
                available.append(AvailableTransition(name, command["to"]))
            elif (parameters := self._offer(command, state, context)) is not None:
                available.append(
                    AvailableAction(name, command["type"], deepcopy(dict(parameters)))
                )
        return tuple(available)

    def execute(
        self,
        state: StageState,
        context: Context,
        name: str,
        payload: Payload,
        *,
        occurred_at: datetime,
    ) -> Execution[Result]:
        """Recheck availability and execute the command against the supplied state."""
        command = self._stage_commands(state).get(name)
        if (
            command is None
            or (parameters := self._offer(command, state, context)) is None
        ):
            raise CommandUnavailable(f"Command {name!r} unavailable in {state.stage!r}")
        if _is_transition(command):
            return Execution(StageState(command["to"], occurred_at))
        result = self._handlers[command["type"]].execute(
            command,
            state,
            context,
            payload,
            parameters=parameters,
            occurred_at=occurred_at,
        )
        return Execution(state, result)
