"""Clarifications recorded in the existing brew journal."""

from collections.abc import Mapping
from math import isfinite
from typing import TYPE_CHECKING

from .portions import portion_parameters, require_portion
from .report_measurements import journal_order
from .transfer import transfer_name

if TYPE_CHECKING:
    from datetime import datetime

    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import StartedBrew, Steeping
    from custom_components.brewery.models.generated.process import Action

    from . import StageState


def is_non_grain(brew: StartedBrew) -> bool:
    """Identify the route by its pinned graph, including on restore."""
    return any(stage["name"] == "mixing" for stage in brew["process"]["stages"])


def final_composition_stage(brew: StartedBrew, stage: str) -> bool:
    """Final measurements cannot be compared during planned thermal treatment."""
    return stage in {"cooling", "transfer", "prepare_in_fermenter"} or (
        stage == "mixing"
        and not any(
            stage["name"] in {"heating", "boil"} for stage in brew["process"]["stages"]
        )
    )


def steeping_decisions(brew: StartedBrew, observed_at: datetime) -> dict[str, Steeping]:
    """Resolve the latest clarification for each recipe position."""
    return {
        str(entry["steeping"]["ingredient_index"]): entry["steeping"]
        for moment, _, entry in journal_order(brew)
        if moment <= observed_at
        and entry["type"] == "operation_completed"
        and entry["action"] == "clarify_steeping"
        and "steeping" in entry
    }


class NonGrainOperationHandler:
    """Record either an explicit OG basis or a per-position steeping decision."""

    def validate(self, action: Action) -> None:
        """Check that the handler is bound to a supported operation."""
        if action["type"] not in {
            "register_portion",
            "confirm_og_basis",
            "clarify_steeping",
            "record_steeping",
        }:
            raise ValueError("Expected a non-grain clarification action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object] | None:
        """Offer eligible positions or a confirmation at the end of preparation."""
        brew = context["brew"]
        if "recipe_id" in brew or not is_non_grain(brew):
            return None
        if action["type"] == "register_portion":
            return {}
        if action["type"] == "confirm_og_basis":
            return (
                portion_parameters(brew)
                if final_composition_stage(brew, state.stage)
                else None
            )
        if state.stage != "mixing":
            return None
        positions = {
            str(index): f"{addition['name']} · #{index + 1}"
            for index, addition in enumerate(
                brew["recipe"]["beerjson"]["ingredients"].get(
                    "fermentable_additions", []
                )
            )
            if addition["type"] == "grain"
        }
        if action["type"] == "record_steeping":
            decisions = steeping_decisions(brew, observed_at)
            positions = {
                index: (
                    f"{name} · {decisions[index]['temperature_c']:g} °C"
                    f" · {decisions[index]['duration_seconds']} s"
                )
                for index, name in positions.items()
                if index in decisions and decisions[index]["suitable"]
            }
            return (
                {"grain_positions": positions, "steeping_decisions": decisions}
                if positions
                else None
            )
        return {"grain_positions": positions} if positions else None

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """A clarification does not make an optional operation mandatory."""
        return False

    def execute(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        """Validate a declaration without recording a material addition."""
        fields = {"type": "operation_completed", "action": action["name"]}
        if action["type"] == "register_portion":
            if payload.keys() != {"portion_name"}:
                raise ValueError("A portion name is required")
            return {**fields, "portion_name": transfer_name(payload["portion_name"])}
        if action["type"] == "confirm_og_basis":
            if (
                payload.keys() != {"portion_id", "comparable"}
                or payload["comparable"] is not True
            ):
                raise ValueError(
                    "Confirm completed or deliberately skipped composition changes"
                )
            return {
                **fields,
                "portion_id": require_portion(
                    payload["portion_id"], parameters.get("portion_options")
                ),
            }
        positions = parameters.get("grain_positions")
        index = payload.get("ingredient_index")
        if (
            not isinstance(positions, Mapping)
            or not isinstance(index, str)
            or index not in positions
        ):
            raise ValueError("Select an eligible grain position")
        if action["type"] == "record_steeping":
            if payload.keys() != {"ingredient_index"}:
                raise ValueError("Select the steeped grain position")
            decisions = parameters["steeping_decisions"]
            if not isinstance(decisions, Mapping):
                raise ValueError("Steeping was not clarified")
            return {**fields, "steeping": decisions[index]}
        suitable = payload.get("suitable")
        if not isinstance(suitable, bool):
            raise ValueError("Select an eligible grain position and its suitability")
        details: dict[str, object] = {
            "ingredient_index": int(index),
            "suitable": suitable,
        }
        if suitable:
            duration = payload.get("duration_seconds")
            temperature = payload.get("temperature_c")
            if (
                isinstance(duration, bool)
                or not isinstance(duration, (int, float))
                or not isfinite(duration)
                or duration <= 0
                or duration != int(duration)
                or isinstance(temperature, bool)
                or not isinstance(temperature, (int, float))
                or not isfinite(temperature)
            ):
                raise ValueError(
                    "Steeping requires a temperature and a positive duration"
                )
            details.update(temperature_c=temperature, duration_seconds=int(duration))
        return {**fields, "steeping": details}
