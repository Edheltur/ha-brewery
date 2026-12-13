"""Confirm snapshot ingredient positions and record actual acid doses."""

from typing import TYPE_CHECKING, Final

from .addition_timing import build_action_time_plan

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import datetime

    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.process import Action

_INDEX: Final = "recipe_addition_index"


class RecipeAdditionHandler:
    """Offer the unconfirmed positions assigned to the current command."""

    def validate(self, action: Action) -> None:
        """Check the handler is bound to a recipe addition action."""
        if action["type"] != "recipe_addition":
            raise ValueError("Expected a recipe addition action")

    @staticmethod
    def _remaining(
        action: Action, state: StageState, context: Batch
    ) -> tuple[int, ...]:
        brew = context["brew"]
        if "recipe_id" in brew or action["type"] != "recipe_addition":
            return ()
        kind = action["parameters"]["ingredient_kind"]
        confirmed = {
            entry[_INDEX]
            for entry in brew["journal"]
            if entry["type"] == "ingredient_added"
            and entry["ingredient_kind"] == kind
            and _INDEX in entry
        }
        return tuple(
            row.addition.index
            for row in build_action_time_plan(brew)
            if row.stage == state.stage
            and row.command == action["name"]
            and row.addition is not None
            and row.addition.index not in confirmed
        )

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object] | None:
        """Expose source indices in plan order."""
        if action["type"] == "recipe_addition" and (
            indices := self._remaining(action, state, context)
        ):
            return {**action["parameters"], "recipe_addition_indices": indices}
        return None

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """A warning is needed only while this stage has pending positions."""
        return not self._remaining(action, state, context)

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
        """Accept only a position still offered in the transaction."""
        index = payload.get(_INDEX)
        indices = parameters["recipe_addition_indices"]
        if (
            payload.keys() != {_INDEX}
            or type(index) is not int
            or not isinstance(indices, tuple)
            or index not in indices
        ):
            raise ValueError("Recipe addition position is unavailable")
        brew = context["brew"]
        if "recipe_id" in brew:
            raise ValueError("Recipe addition requires a started brew")
        kind = parameters["ingredient_kind"]
        for row in build_action_time_plan(brew):
            addition = row.addition
            if (
                row.stage == state.stage
                and row.command == action["name"]
                and addition is not None
                and (addition.kind, addition.index) == (kind, index)
            ):
                return {
                    "type": "ingredient_added",
                    "ingredient_kind": kind,
                    _INDEX: index,
                    "amount": addition.amount,
                }
        raise ValueError("Recipe addition position is unavailable")


class AcidAdditionHandler:
    """Record the submitted form and dose using the journal schema."""

    def validate(self, action: Action) -> None:
        """Check the handler is bound to an acid addition action."""
        if action["type"] != "acid_addition":
            raise ValueError("Expected an acid addition action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object]:
        """Offer a manual dose."""
        return {}

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Check whether acid was recorded in the current stage."""
        brew = context["brew"]
        return "started_at" in brew and any(
            entry["type"] == "ingredient_added"
            and entry["ingredient_kind"] == "acid"
            and entry["stage"] == state.stage
            for entry in brew["journal"]
        )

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
        """Verify an optional recipe link and preserve the original dose."""
        if payload.keys() - {"ingredient", "amount", _INDEX}:
            raise ValueError("Unexpected acid addition payload fields")
        if _INDEX in payload:
            brew = context["brew"]
            if "recipe_id" in brew:
                raise ValueError("Acid recipe link requires a started brew")
            positions = brew["recipe"]["beerjson"]["ingredients"].get(
                "miscellaneous_additions", []
            )
            index = payload[_INDEX]
            if type(index) is not int or not 0 <= index < len(positions):
                raise ValueError("Acid recipe position does not exist")
            if any(
                entry["type"] == "ingredient_added"
                and entry["ingredient_kind"] == "acid"
                and entry.get(_INDEX) == index
                for entry in brew["journal"]
            ):
                raise ValueError("Acid recipe position is already confirmed")
        return {"type": "ingredient_added", "ingredient_kind": "acid", **payload}
