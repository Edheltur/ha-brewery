"""Run card commands in the storage worker and return committed projections."""

# ruff: noqa: TID252
import logging
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, cast

from ..documents.brew_journal import BrewJournal
from ..domain.density import density_profiles
from ..domain.efsm import (
    ActionAvailability,
    AvailableTransition,
    CommandUnavailable,
    StageExitConfirmationRequired,
    StageState,
)
from ..domain.efsm.addition_timing import recipe_dose
from ..domain.efsm.journal import restore_stage
from ..domain.efsm.journal_corrections import historical_stage, stage_intervals
from ..domain.efsm.portions import portion_labels, uses_portion_ids
from ..domain.efsm.top_up import preview_gravity_raise
from ..domain.efsm.transfer import yeast_names
from ..domain.storage.sqlite import RevisionConflictError
from .brew_forms import action_payload, edit_form, edit_payload
from .brew_report import report_result
from .brew_state import historical_view, project, started

if TYPE_CHECKING:
    from collections.abc import Callable
    from zoneinfo import ZoneInfo

    from ..documents.schema_loader import DocumentLoader
    from ..domain.storage.sqlite import DocumentStore, StoredDocument
    from ..models.generated.batch import Batch, HopCorrection


_LOGGER = logging.getLogger(__name__)


def _instant(value: str) -> datetime:
    timestamp = datetime.fromisoformat(value.upper())
    if timestamp.utcoffset() is None or value[10:11].upper() != "T":
        raise ValueError("An ISO 8601 timestamp with an explicit offset is required")
    return timestamp


class _CurrentHopForecast:
    calculate: Callable[[], dict[str, object]] | None = None

    def prepare(self, calculate: Callable[[], dict[str, object]]) -> None:
        self.calculate = calculate

    def complete(self, state: dict[str, object]) -> dict[str, object]:
        if self.calculate is not None:
            try:
                current = self.calculate()
            except Exception:
                _LOGGER.exception("Could not forecast the current hop doses")
            else:
                cast("dict[str, object]", state["hop_refinement"])["current"] = current
        return state


def run_brew_command(
    store: DocumentStore,
    loader: DocumentLoader,
    msg: dict[str, Any],
    zone: ZoneInfo,
    *,
    correction: HopCorrection | None = None,
    verify_correction: Callable[[], None] | None = None,
) -> dict[str, object]:
    """Apply one command at the supplied revision or return the current view."""
    prepared: dict[str, object] = {}
    forecast = _CurrentHopForecast()

    def project_state(
        document: StoredDocument[Batch], moment: datetime
    ) -> dict[str, object]:
        forecast.calculate = None
        return project(
            journal, document, moment, zone, prepare_current=forecast.prepare
        )

    def prepare_result(document: StoredDocument[Batch]) -> None:
        # A failed derivation must leave the journal and revision untouched.
        prepared.update(project_state(document, now))

    journal = BrewJournal(store, loader, {}, prepare_result=prepare_result)
    batch_id = msg["batch_id"]
    command = msg["type"].rsplit("/", 1)[-1]

    if command in {"get", "subscribe", "report", "historical_actions"}:
        current = journal.read(batch_id)
        now = datetime.now(UTC)
        if command in {"get", "subscribe"}:
            return forecast.complete(project_state(current, now))
        if command == "report":
            return report_result(current, now)
        return historical_view(
            journal, current, msg["stage"], _instant(msg["occurred_at"]), now, zone
        )

    if command == "preview_gravity_raise":
        current = journal.read(batch_id)
        if current.revision != msg["expected_revision"]:
            return {"outcome": "revision_conflict"}
        brew = started(current.payload)
        now = datetime.now(UTC)
        if not any(
            isinstance(offer, ActionAvailability)
            and offer.command is not None
            and offer.command.action_type == "top_up_water"
            for offer in journal.commands(current.payload, observed_at=now)
        ):
            return {"outcome": "unavailable"}
        return preview_gravity_raise(
            brew,
            restore_stage(brew).stage,
            msg.get("portion_id"),
            msg["extract_percent"],
            observed_at=now,
        )

    try:
        with journal.command_input(batch_id) as current:
            now = datetime.now(UTC)
            if current.revision != msg["expected_revision"]:
                return {
                    "outcome": "revision_conflict",
                    "state": forecast.complete(project_state(current, now)),
                }
            if command in {"apply_hop_refinement", "reset_hop_refinement"}:
                _change_hop_correction(
                    journal, current, command, correction, verify_correction
                )
            else:
                _mutate(journal, current, msg, now, zone)
    except RevisionConflictError:
        current = journal.read(batch_id)
        return {
            "outcome": "revision_conflict",
            "state": forecast.complete(project_state(current, datetime.now(UTC))),
        }
    except CommandUnavailable as error:
        if command == "calculate_factual_ibu":
            return {"outcome": "unavailable", "reason": str(error)}
        raise
    except StageExitConfirmationRequired as error:
        return {
            "outcome": "confirmation_required",
            "skipped_actions": list(error.actions),
            "state": forecast.complete(project_state(current, now)),
        }

    return {"outcome": "applied", "state": forecast.complete(prepared)}


def _change_hop_correction(
    journal: BrewJournal,
    current: StoredDocument[Batch],
    command: str,
    correction: HopCorrection | None,
    verify: Callable[[], None] | None,
) -> None:
    if command == "apply_hop_refinement" and correction is None:
        raise CommandUnavailable("hop_refinement_stale")
    journal.set_hop_correction(
        current.payload["id"],
        expected_revision=current.revision,
        correction=correction,
        verify=verify,
    )


def _mutate(
    journal: BrewJournal,
    current: StoredDocument[Batch],
    msg: dict[str, Any],
    now: datetime,
    zone: ZoneInfo,
) -> StoredDocument[Batch]:
    batch = current.payload
    brew = started(batch)
    batch_id = batch["id"]
    revision = current.revision
    command = msg["type"].rsplit("/", 1)[-1]
    values = msg.get("values", {})
    if command == "calculate_factual_ibu":
        return journal.calculate_factual_ibu(batch_id, expected_revision=revision)
    if command == "execute":
        stage = restore_stage(brew).stage
        for offered in journal.commands(batch, observed_at=now):
            if offered.name == msg["action"]:
                break
        else:
            raise CommandUnavailable("Unknown command")
        if isinstance(offered, AvailableTransition):
            if values:
                raise ValueError("A transition takes no input")
            payload = {}
        elif offered.command is not None:
            if offered.command.parameters.get("unavailable_reason"):
                raise CommandUnavailable("Command is unavailable")
            payload = action_payload(offered.command, stage, values)
        else:
            raise CommandUnavailable("Command is unavailable")
        return journal.execute(
            batch_id,
            msg["action"],
            payload,
            expected_revision=revision,
            occurred_at=now,
            confirm_skips=msg.get("confirm_skips", False),
        )
    elif command == "correct_entry":
        entry = next(
            (entry for entry in brew["journal"] if entry["id"] == msg["entry_id"]),
            None,
        )
        if entry is None:
            raise ValueError("Unknown journal entry")
        profiles = density_profiles(brew["instruments"])
        time = _instant(entry["occurred_at"])
        state = StageState(entry["stage"], time)
        metric = "sample" if entry["type"] == "sample" else entry.get("metric")
        checkpoints = (
            journal.measurement_checkpoints(batch, state, metric)
            if metric in {"sample", "volume", "density"}
            else ()
        )
        dose = recipe_dose(brew, entry)
        choices = (
            yeast_names(brew)
            if entry["type"] in {"transfer", "fermenter_preparation"}
            else None
        )
        form = edit_form(
            entry,
            profiles,
            checkpoints,
            zone,
            tuple(brew["instruments"]),
            dose=dose,
            yeast_choices=choices,
            portions=portion_labels(brew) if uses_portion_ids(brew) else None,
        )
        occurred_at = _instant(msg["occurred_at"]) if "occurred_at" in msg else None
        changes = edit_payload(
            entry,
            values,
            profiles,
            form,
            tuple(brew["instruments"]),
            dose=dose,
            yeast_choices=choices,
        )
        if "actual_hop" in msg:
            changes["actual_hop"] = msg["actual_hop"]
        return journal.correct_entry(
            batch_id,
            msg["entry_id"],
            changes,
            expected_revision=revision,
            occurred_at=occurred_at,
            observed_at=now,
        )
    elif command == "delete_entry":
        return journal.delete_entry(
            batch_id, msg["entry_id"], expected_revision=revision, observed_at=now
        )
    elif command == "add_historical":
        moment = _instant(msg["occurred_at"])
        intervals = stage_intervals(brew, list(brew["journal"]), observed_at=now)
        state = historical_stage(intervals, msg["stage"], moment)
        action = next(
            (
                action
                for action in journal.historical_commands(
                    batch, state, occurred_at=moment
                )
                if action.name == msg["action"]
            ),
            None,
        )
        if action is None:
            raise CommandUnavailable("Historical action is unavailable")
        return journal.add_historical(
            batch_id,
            state.stage,
            action.name,
            action_payload(action, state.stage, values),
            expected_revision=revision,
            occurred_at=moment,
            observed_at=now,
        )
    else:
        raise ValueError("Unknown brew command")
