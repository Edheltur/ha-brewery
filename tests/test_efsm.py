"""Exercise the EFSM through a small pinned process."""

from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from unittest import TestCase

from custom_components.brewery.domain.efsm import (
    ActionAvailability,
    AvailableAction,
    AvailableTransition,
    CommandUnavailable,
    Execution,
    InvalidProcess,
    ProcessExecutor,
    StageState,
)
from custom_components.brewery.models.generated.process import Action, Process

START = datetime(2026, 12, 3, 10, tzinfo=UTC)
LATER = START + timedelta(minutes=10)


def process(target: str = "completed") -> Process:
    return {
        "initial_stage": "lautering",
        "stages": [
            {
                "name": "lautering",
                "commands": [
                    {
                        "name": "add_sparge_water",
                        "type": "portioned_addition",
                        "target": "sparge_water_volume",
                        "portion": {"value": 2, "unit": "l"},
                        "on_stage_exit": "warn",
                    },
                    {"name": "finish", "to": target},
                ],
            },
            {"name": target},
            {"name": "cancelled"},
        ],
        "common_commands": [{"name": "cancel", "to": "cancelled"}],
    }


class AddWater:
    def __init__(self) -> None:
        self.executions: list[tuple[str, int, datetime]] = []

    def validate(self, action: Action) -> None:
        if action["type"] != "portioned_addition" or action["portion"]["value"] <= 0:
            raise ValueError("Expected a positive portion")

    def offer(
        self, action: Action, state: StageState, context: int, *, observed_at: datetime
    ) -> Mapping[str, object] | None:
        if action["type"] != "portioned_addition" or context <= 0:
            return None
        return {
            "litres": min(context, action["portion"]["value"]),
            "portion": action["portion"],
        }

    def is_complete(self, action: Action, state: StageState, context: int) -> bool:
        return context == 0

    def execute(
        self,
        action: Action,
        state: StageState,
        context: int,
        payload: int | None,
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> int:
        if payload is None or payload != parameters["litres"]:
            raise ValueError("Stale portion")
        self.executions.append((action["name"], payload, occurred_at))
        return context - payload


class TestProcessExecutor(TestCase):
    def setUp(self) -> None:
        self.handler = AddWater()
        self.executor = ProcessExecutor[int, int | None, int](
            process(), {"portioned_addition": self.handler}
        )
        self.state = self.executor.initial_state(START)

    def test_preview_and_internal_command(self) -> None:
        commands = self.executor.inspect_commands(self.state, 1, observed_at=LATER)
        self.assertEqual(
            commands,
            (
                ActionAvailability(
                    "add_sparge_water",
                    "available",
                    AvailableAction(
                        "add_sparge_water",
                        "portioned_addition",
                        {"litres": 1, "portion": {"value": 2, "unit": "l"}},
                    ),
                ),
                AvailableTransition("finish", "completed", ("add_sparge_water",)),
                AvailableTransition("cancel", "cancelled"),
            ),
        )
        self.assertEqual(self.handler.executions, [])
        result = self.executor.execute(
            self.state, 1, "add_sparge_water", 1, occurred_at=LATER
        )
        self.assertEqual(result, Execution(StageState("lautering", START), 0))
        self.assertEqual(self.handler.executions, [("add_sparge_water", 1, LATER)])

    def test_rechecks_availability(self) -> None:
        commands = self.executor.inspect_commands(self.state, 0, observed_at=LATER)
        self.assertEqual(commands[0], ActionAvailability("add_sparge_water", "blocked"))
        for name in ("add_sparge_water", "unknown"):
            with self.subTest(name=name), self.assertRaises(CommandUnavailable):
                self.executor.execute(self.state, 0, name, 1, occurred_at=LATER)
        self.assertEqual(self.handler.executions, [])

    def test_handler_error_propagates(self) -> None:
        with self.assertRaisesRegex(ValueError, "Stale portion"):
            self.executor.execute(
                self.state, 1, "add_sparge_water", 2, occurred_at=LATER
            )
        self.assertEqual(self.handler.executions, [])

    def test_independent_snapshots_and_restored_stage(self) -> None:
        snapshot = process()
        first = ProcessExecutor[int, int | None, int](
            snapshot, {"portioned_addition": self.handler}
        )
        snapshot["stages"][0] = process("transfer")["stages"][0]
        snapshot["stages"][1] = {"name": "transfer"}
        second = ProcessExecutor[int, int | None, int](
            snapshot, {"portioned_addition": self.handler}
        )

        self.assertEqual(
            first.execute(self.state, 0, "finish", None, occurred_at=LATER),
            Execution(StageState("completed", LATER)),
        )
        second_start = second.initial_state(LATER)
        self.assertEqual(
            second.execute(second_start, 0, "finish", None, occurred_at=LATER),
            Execution(StageState("transfer", LATER)),
        )
        restored = StageState("completed", LATER)
        self.assertEqual(first.inspect_commands(restored, 2, observed_at=LATER), ())
        with self.assertRaises(CommandUnavailable):
            first.execute(restored, 2, "cancel", None, occurred_at=LATER)
        self.assertEqual(self.handler.executions, [])

    def test_invalid_snapshots(self) -> None:
        unknown_target = process()
        unknown_target["stages"][1] = {"name": "other"}
        duplicate = process()
        duplicate["common_commands"] = [{"name": "finish", "to": "completed"}]
        invalid_parameters = process()
        invalid_parameters["stages"][0]["commands"][0]["portion"]["value"] = 0
        for snapshot, error in (
            (unknown_target, "Unknown target"),
            (duplicate, "Duplicate command"),
            (invalid_parameters, "Invalid parameters"),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(InvalidProcess, error),
            ):
                ProcessExecutor[int, int | None, int](
                    snapshot, {"portioned_addition": self.handler}
                )
        with self.assertRaisesRegex(InvalidProcess, "Unregistered action type"):
            ProcessExecutor[int, int | None, int](process(), {})

    def test_invalid_facts_are_contract_errors(self) -> None:
        snapshot = process()
        snapshot["stages"][0]["commands"][0]["applicable_when"] = (
            "/water/has_salt_additions"
        )
        executor = ProcessExecutor[int, int | None, int](
            snapshot, {"portioned_addition": self.handler}
        )
        for facts in ({}, {"water": {"has_salt_additions": 1}}):
            with (
                self.subTest(facts=facts),
                self.assertRaisesRegex(InvalidProcess, "boolean fact"),
            ):
                executor.inspect_commands(self.state, 1, observed_at=LATER, facts=facts)
            with self.assertRaises(InvalidProcess):
                executor.execute(
                    self.state, 1, "add_sparge_water", 1, occurred_at=LATER, facts=facts
                )

    def test_invalid_prerequisite_graph_is_rejected(self) -> None:
        for prerequisite in ("missing", "verify"):
            snapshot = process()
            snapshot["stages"][0]["commands"].append(
                {
                    "name": "verify",
                    "type": "confirm_operation",
                    "prerequisites": [prerequisite],
                    "on_stage_exit": "warn",
                }
            )
            with (
                self.subTest(prerequisite=prerequisite),
                self.assertRaises(InvalidProcess),
            ):
                ProcessExecutor[int, int | None, int](
                    snapshot, {"portioned_addition": self.handler}
                )

    def test_preview_parameters_do_not_alias_snapshot(self) -> None:
        offer, *_ = self.executor.inspect_commands(self.state, 10, observed_at=LATER)
        assert isinstance(offer, ActionAvailability)
        assert offer.command is not None
        action = offer.command
        portion = action.parameters["portion"]
        portion["value"] = 9

        next_offer, *_ = self.executor.inspect_commands(
            self.state, 10, observed_at=LATER
        )
        assert isinstance(next_offer, ActionAvailability)
        assert next_offer.command is not None
        self.assertEqual(
            next_offer.command.parameters["portion"], {"value": 2, "unit": "l"}
        )
        self.assertEqual(
            self.executor.execute(self.state, 10, action.name, 2, occurred_at=LATER),
            Execution(self.state, 8),
        )

    def test_common_action_and_cancel(self) -> None:
        snapshot = process()
        action = snapshot["stages"][0]["commands"].pop(0)
        snapshot["common_commands"].append(action)
        executor = ProcessExecutor[int, int | None, int](
            snapshot, {"portioned_addition": self.handler}
        )
        self.assertEqual(
            [
                command.name
                for command in executor.inspect_commands(
                    self.state, 2, observed_at=LATER
                )
            ],
            ["finish", "cancel", "add_sparge_water"],
        )
        self.assertEqual(
            executor.execute(self.state, 2, "add_sparge_water", 2, occurred_at=LATER),
            Execution(self.state, 0),
        )
        cancelled = executor.execute(self.state, 2, "cancel", None, occurred_at=LATER)
        self.assertEqual(cancelled, Execution(StageState("cancelled", LATER)))
        self.assertEqual(
            executor.inspect_commands(cancelled.state, 2, observed_at=LATER), ()
        )
        self.assertEqual(self.handler.executions, [("add_sparge_water", 2, LATER)])

    def test_common_commands_are_validated_without_working_stages(self) -> None:
        action = process()["stages"][0]["commands"][0]
        transition = {"name": "stay", "to": "completed"}
        invalid_action = process()["stages"][0]["commands"][0]
        invalid_action["portion"]["value"] = 0
        for commands, handlers, error in (
            ([transition, transition], {}, "Duplicate command"),
            ([{"name": "leave", "to": "missing"}], {}, "Unknown target"),
            ([action], {}, "Unregistered action type"),
            (
                [invalid_action],
                {"portioned_addition": self.handler},
                "Invalid parameters",
            ),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(InvalidProcess, error),
            ):
                ProcessExecutor[int, int | None, int](
                    {
                        "initial_stage": "completed",
                        "stages": [{"name": "completed"}],
                        "common_commands": commands,
                    },
                    handlers,
                )

    def test_invalid_stages(self) -> None:
        duplicate = process()
        duplicate["stages"].append({"name": "completed"})
        unknown_initial = process()
        unknown_initial["initial_stage"] = "missing"
        action_only = process()
        action_only["stages"][0]["commands"].pop()
        for snapshot, error in (
            (duplicate, "Duplicate stage"),
            (unknown_initial, "Unknown initial stage"),
            (action_only, "Terminal stage .* has commands"),
        ):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(InvalidProcess, error),
            ):
                ProcessExecutor[int, int | None, int](
                    snapshot, {"portioned_addition": self.handler}
                )

    def test_unknown_current_stage(self) -> None:
        state = StageState("missing", START)
        with self.assertRaisesRegex(InvalidProcess, "Unknown current stage"):
            self.executor.inspect_commands(state, 2, observed_at=LATER)
        with self.assertRaisesRegex(InvalidProcess, "Unknown current stage"):
            self.executor.execute(state, 2, "finish", None, occurred_at=LATER)
