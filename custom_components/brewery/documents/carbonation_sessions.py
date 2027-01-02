"""Transactional batch carbonation history."""

# ruff: noqa: TID252
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from math import isfinite
from sys import float_info
from typing import TYPE_CHECKING, Literal
from uuid import uuid4

from jsonschema import FormatChecker  # type: ignore[import-untyped]

from ..domain.calculations.forced_co2 import forced_co2_preview
from ..domain.calculations.priming import calculate_priming
from ..domain.carbonation_history import AssignmentInterval
from ..domain.efsm.transfer import fermentation_anchors
from ..domain.storage.sqlite import RevisionConflictError, StoredDocument
from . import carbonation_process
from .catalog_projection import batch_summary
from .process_registry import load_carbonation_process
from .soda import water_carbonation_basis

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from ..domain.storage.sqlite import DocumentStore
    from ..models.generated.batch import (
        Batch,
        CarbonationAssignment,
        CarbonationFact,
        CarbonationLivePressure,
        CarbonationSession,
        ForcedCO2RequestInputs,
    )
    from .schema_loader import DocumentLoader

_TIMESTAMPS = FormatChecker(formats=("date-time",))

type PressureKind = Literal["setpoint", "reading"]


@dataclass(frozen=True, slots=True)
class LivePressureRequest:
    """Bind a card action to the reviewed batch, assignment and revision."""

    batch_id: str
    session_id: str
    assignment_id: str
    revision: int
    fact_id: str
    temperature_c: float | None = None
    temperature_assignment_id: str | None = None
    temperature_at: str | None = None


class AssignmentConflict(ValueError):
    """The device is already assigned during part of the interval."""


def _instant(value: str) -> datetime:
    instant = datetime.fromisoformat(value)
    if instant.utcoffset() is None:
        raise ValueError("An explicit time zone is required")
    return instant


def validate_priming_source_time(source_at: str, started_at: str) -> None:
    """Check that the dated evidence could belong to the pre-priming portion."""
    if not all(
        _TIMESTAMPS.conforms(value, "date-time") for value in (source_at, started_at)
    ):
        raise ValueError("An offset-aware evidence and start time are required")
    if _instant(source_at) > min(_instant(started_at), datetime.now(UTC)):
        raise ValueError("Residual evidence must precede priming")


def _interval(assignment: CarbonationAssignment) -> AssignmentInterval:
    end = assignment.get("ended_at")
    return AssignmentInterval(
        assignment["source_id"],
        _instant(assignment["started_at"]),
        _instant(end) if end is not None else None,
    )


def _active_assignments(
    session: CarbonationSession, at: datetime
) -> Iterator[CarbonationAssignment]:
    if "started_at" not in session or "ended_at" in session:
        return
    for assignment in session.get("spunding_assignments", ()):
        if "ended_at" not in assignment and _interval(assignment).contains(at):
            yield assignment


def _validate_fact_values(fact: CarbonationFact) -> None:
    values = fact.keys() & {
        "pressure_bar",
        "pressure_before_bar",
        "pressure_after_bar",
        "temperature_c",
        "sg_20_20",
    }
    match fact["kind"]:
        case "pressure_reading":
            valid = "pressure_bar" in values and values <= {
                "pressure_bar",
                "temperature_c",
            }
        case "spunding_setting" | "regulator_setting":
            valid = values == {"pressure_bar"}
        case "gravity_reading":
            valid = values == {"sg_20_20"} and isfinite(fact["sg_20_20"])
        case "temperature_reading":
            valid = values == {"temperature_c"}
        case "regulator_disconnected":
            valid = not values
        case "co2_added":
            valid = values <= {
                "pressure_before_bar",
                "pressure_after_bar",
                "temperature_c",
            }
    if not valid:
        raise ValueError("The measurement values do not match the carbonation fact")


class CarbonationSessions:
    """Apply changes and device facts against one batch document store."""

    def __init__(self, store: DocumentStore, loader: DocumentLoader) -> None:
        self._store = store
        self._loader = loader

    def _batches(self) -> Iterator[tuple[Batch, int]]:
        for document in self._store.list_documents("batch"):
            yield self._loader.batch_payload(document.payload), document.revision

    def _current_assignment(
        self, source_id: str, at: datetime
    ) -> tuple[Batch, int, CarbonationSession, CarbonationAssignment] | None:
        for batch, revision in self._batches():
            for session in batch.get("carbonations", ()):
                for assignment in _active_assignments(session, at):
                    if assignment["source_id"] == source_id:
                        return batch, revision, session, assignment
        return None

    def current_owners(self, at: datetime) -> dict[str, str]:
        """Resolve the current device occupancy and its display label."""
        owners: dict[str, str] = {}
        for batch, _ in self._batches():
            for session in batch.get("carbonations", ()):
                for assignment in _active_assignments(session, at):
                    summary = batch_summary(batch)
                    owners[assignment["source_id"]] = (
                        summary.get("recipe_name") or batch["id"]
                    )
        return owners

    def restored_pressure(
        self, source_id: str, kind: PressureKind, at: datetime
    ) -> CarbonationLivePressure | None:
        """Read the confirmed live value of the current assignment only."""
        with self._store.read_transaction():
            current = self._current_assignment(source_id, at)
            if current is None:
                return None
            assignment = current[3]
            if kind == "setpoint":
                return assignment.get("live_setpoint")
            return assignment.get("live_reading")

    def record_pressure(
        self,
        source_id: str,
        kind: PressureKind,
        pressure_bar: float,
        submitted_at: datetime,
        *,
        request: LivePressureRequest | None = None,
        clock: Callable[[], datetime],
        assignment_unchanged: Callable[[], bool] | None = None,
    ) -> datetime:
        """Commit exact history and its recovery value before HA publishes."""
        with self._store.transaction():
            if assignment_unchanged is not None and not assignment_unchanged():
                raise AssignmentConflict(
                    "The spunding assignment changed before recording"
                )
            at = clock()
            current = self._current_assignment(source_id, at)
            if request is not None:
                if current is None or (
                    current[0]["id"],
                    current[2]["id"],
                    current[3]["id"],
                ) != (request.batch_id, request.session_id, request.assignment_id):
                    raise AssignmentConflict("The spunding assignment changed")
                if current[1] != request.revision:
                    raise RevisionConflictError(
                        request.revision, self._store.read("batch", request.batch_id)
                    )
            if current is None:
                return at
            batch, revision, session, assignment = current
            if _instant(assignment["started_at"]) > submitted_at:
                raise AssignmentConflict(
                    "The spunding assignment changed before recording"
                )
            timestamp = at.isoformat()
            confirmed: CarbonationLivePressure = {
                "pressure_bar": pressure_bar,
                "at": timestamp,
            }
            if kind == "setpoint":
                assignment["live_setpoint"] = confirmed
            else:
                assignment["live_reading"] = confirmed
            fact: CarbonationFact = {
                "id": request.fact_id if request is not None else uuid4().hex,
                "kind": "spunding_setting"
                if kind == "setpoint"
                else "pressure_reading",
                "at": timestamp,
                "pressure_bar": pressure_bar,
                "spunding_assignment_id": assignment["id"],
            }
            if (
                request is not None
                and kind == "reading"
                and request.temperature_c is not None
            ):
                fact["temperature_c"] = request.temperature_c
                if request.temperature_assignment_id is not None:
                    active_sensor = next(
                        (
                            row
                            for row in session.get("temperature_assignments", ())
                            if row["id"] == request.temperature_assignment_id
                            and "ended_at" not in row
                            and _instant(row["started_at"]) <= at
                        ),
                        None,
                    )
                    if active_sensor is None:
                        raise AssignmentConflict("The temperature assignment changed")
                    fact["temperature_assignment_id"] = active_sensor["id"]
                    if request.temperature_at is not None:
                        if (
                            not _instant(active_sensor["started_at"])
                            <= _instant(request.temperature_at)
                            <= at
                        ):
                            raise ValueError(
                                "The temperature sample is outside its assignment"
                            )
                        fact["temperature_at"] = request.temperature_at
            facts = session.setdefault("facts", [])
            if any(row["id"] == fact["id"] for row in facts):
                raise ValueError("This pressure fact already exists")
            carbonation_process.bind_live_reading(session, fact, at)
            facts.append(fact)
            self._replace(batch, revision)
            return at

    def save(
        self,
        batch_id: str,
        session_id: str,
        candidate: CarbonationSession | None,
        *,
        expected_revision: int,
        available_valves: set[str] | None = None,
        available_sensors: set[str] | None = None,
        forced_co2_inputs: ForcedCO2RequestInputs | None = None,
    ) -> StoredDocument[Batch]:
        """Replace one session after CAS and global reservation checks."""
        with self._store.transaction():
            batch = self._read_batch(batch_id, expected_revision)
            return self._save(
                batch,
                session_id,
                candidate,
                expected_revision=expected_revision,
                available_valves=available_valves,
                available_sensors=available_sensors,
                forced_co2_inputs=forced_co2_inputs,
            )

    def _read_batch(self, batch_id: str, expected_revision: int) -> Batch:
        document = self._store.read("batch", batch_id)
        if document is None or document.revision != expected_revision:
            raise RevisionConflictError(expected_revision, document)
        return self._loader.batch_payload(document.payload)

    def execute(
        self,
        batch_id: str,
        session_id: str,
        command: str,
        payload: dict[str, object],
        *,
        expected_revision: int,
        confirm_skips: bool = False,
        available_valves: set[str] | None = None,
        available_sensors: set[str] | None = None,
        clock: Callable[[], datetime],
    ) -> StoredDocument[Batch]:
        """Run one transition and validate and commit its effect with one CAS."""
        with self._store.transaction():
            batch = self._read_batch(batch_id, expected_revision)
            original = next(
                (
                    row
                    for row in batch.get("carbonations", ())
                    if row["id"] == session_id
                ),
                None,
            )
            at = clock()
            if original is None:
                raw = payload.get("session")
                if not isinstance(raw, dict):
                    raise ValueError(
                        "A new carbonation process requires session settings"
                    )
                candidate = self._loader.batch_payload(
                    {**batch, "carbonations": [raw]}
                )["carbonations"][0]
                if (
                    candidate.get("id") != session_id
                    or {
                        "ended_at",
                        "process_execution",
                        "final_measurements",
                    }
                    & candidate.keys()
                ):
                    raise ValueError("Invalid new carbonation session")
                if candidate[
                    "method"
                ] == "priming" and "actual_mass_g" in candidate.get("priming", {}):
                    raise ValueError(
                        "Confirm primer addition before recording its mass"
                    )
                candidate.setdefault("started_at", at.isoformat())
                if any("stage_entry_id" in row for row in candidate.get("facts", ())):
                    raise ValueError("A new session has no historical process entries")
                carbonation_process.initialize(
                    candidate,
                    load_carbonation_process(self._loader, candidate["method"]),
                    command,
                    payload,
                    at,
                    legacy=False,
                )
            else:
                candidate = deepcopy(original)
                if "ended_at" in candidate or "started_at" not in candidate:
                    raise ValueError("Only active sessions can execute transitions")
                if "process_execution" in candidate:
                    carbonation_process.apply(
                        candidate, command, payload, at, confirm_skips=confirm_skips
                    )
                else:
                    carbonation_process.initialize(
                        candidate,
                        load_carbonation_process(self._loader, candidate["method"]),
                        command,
                        payload,
                        at,
                        legacy=True,
                    )
            return self._save(
                batch,
                session_id,
                candidate,
                expected_revision=expected_revision,
                available_valves=available_valves,
                available_sensors=available_sensors,
                executing=True,
            )

    def _save(
        self,
        batch: Batch,
        session_id: str,
        candidate: CarbonationSession | None,
        *,
        expected_revision: int,
        available_valves: set[str] | None,
        available_sensors: set[str] | None,
        forced_co2_inputs: ForcedCO2RequestInputs | None = None,
        executing: bool = False,
    ) -> StoredDocument[Batch]:
        if batch_summary(batch)["status"] != "completed":
            raise ValueError("The brew day must be completed")
        sessions = batch.setdefault("carbonations", [])
        previous = next((row for row in sessions if row["id"] == session_id), None)
        if candidate is None:
            if forced_co2_inputs is not None:
                raise ValueError("A CO₂ snapshot requires a forced session")
            if previous is None:
                raise ValueError("The carbonation session does not exist")
            if "process_execution" in previous and "ended_at" not in previous:
                raise ValueError(
                    "Finish the carbonation process before deleting the session"
                )
            sessions.remove(previous)
        else:
            candidate = self._loader.batch_payload(
                {**batch, "carbonations": [candidate]}
            )["carbonations"][0]
            if candidate["id"] != session_id or "started_at" not in candidate:
                raise ValueError("Invalid carbonation session")
            if previous is not None and (
                "started_at" not in previous
                or previous["method"] != candidate["method"]
            ):
                raise ValueError("This existing session cannot be edited")
            if (
                previous is not None
                and "ended_at" in previous
                and "ended_at" not in candidate
            ):
                raise ValueError("A completed session must remain completed")
            basis = self._eligible_basis(batch, candidate)
            if not executing:
                self._preserve_process(previous, candidate)
            self._prepare_candidate(
                batch,
                previous,
                candidate,
                available_valves,
                available_sensors,
                forced_co2_inputs,
                basis=basis,
            )
            if previous is None:
                sessions.append(candidate)
            else:
                sessions[sessions.index(previous)] = candidate
        return self._replace(batch, expected_revision)

    @staticmethod
    def _preserve_process(
        previous: CarbonationSession | None,
        candidate: CarbonationSession,
    ) -> None:
        original_process = previous.get("process_execution") if previous else None
        if candidate.get("process_execution") != original_process:
            raise ValueError("The carbonation process can only change through execute")
        if original_process is not None and previous is not None:
            if any(
                candidate.get(key) != previous.get(key)
                for key in ("started_at", "ended_at")
            ):
                raise ValueError("The process owns the session timeline")
            if "ended_at" not in candidate and "final_measurements" in candidate:
                raise ValueError("An active process has no final measurements")
            if (
                previous["method"] == "priming"
                and original_process["entries"][-1]["stage"] == "adding_primer"
                and candidate.get("priming", {}).get("actual_mass_g")
                != previous.get("priming", {}).get("actual_mass_g")
            ):
                raise ValueError("Confirm primer addition before recording its mass")
            carbonation_process.bind_facts(previous, candidate)
        elif any("stage_entry_id" in row for row in candidate.get("facts", ())):
            raise ValueError("A legacy fact has no process entry")
        if (
            previous is None
            and candidate["method"] in {"forced", "spunding", "priming"}
            and "ended_at" not in candidate
        ):
            raise ValueError("Start the carbonation process through execute")

    @staticmethod
    def _eligible_basis(batch: Batch, candidate: CarbonationSession) -> str:
        basis = water_carbonation_basis(batch)
        if basis != "beer" and (
            candidate["method"] != "forced" or "fermentation_anchor_id" in candidate
        ):
            raise ValueError("Mineral water supports only forced carbonation")
        return basis

    def _prepare_candidate(
        self,
        batch: Batch,
        previous: CarbonationSession | None,
        candidate: CarbonationSession,
        available_valves: set[str] | None,
        available_sensors: set[str] | None,
        forced_co2_inputs: ForcedCO2RequestInputs | None,
        *,
        basis: str,
    ) -> None:
        if (basis == "beer" or candidate["method"] != "forced") and (
            "initial_co2_fraction" in candidate
            or "target_co2_fraction" in candidate
            or "co2_fraction" in candidate.get("final_measurements", {})
        ):
            raise ValueError(
                "Session CO₂ fractions require forced carbonation of water"
            )
        self._validate_fermentation_anchor(batch, previous, candidate)
        self._validate_times(candidate)
        if candidate["method"] == "priming":
            self._prepare_priming(previous, candidate)
        elif "priming" in candidate:
            raise ValueError("Priming evidence requires a priming session")
        self._prepare_forced_co2(previous, candidate, forced_co2_inputs, basis)
        self._validate_sources(previous, candidate, available_valves, available_sensors)
        self._check_availability(batch["id"], candidate["id"], candidate)
        self._preserve_live_values(previous, candidate)

    @staticmethod
    def _validate_fermentation_anchor(
        batch: Batch, previous: CarbonationSession | None, candidate: CarbonationSession
    ) -> None:
        anchor_id = candidate.get("fermentation_anchor_id")
        if previous is not None and anchor_id != previous.get("fermentation_anchor_id"):
            raise ValueError("The session fermentation source cannot be reassigned")
        if anchor_id is not None:
            if candidate["method"] != "spunding":
                raise ValueError("A fermentation source requires a spunding session")
            brew = batch["brew"]
            anchor = (
                next(
                    (
                        row
                        for row in fermentation_anchors(brew)
                        if row["id"] == anchor_id
                    ),
                    None,
                )
                if "recipe" in brew
                else None
            )
            if previous is None and (
                anchor is None
                or not (
                    anchor.get("fermentation_entry_id")
                    or anchor.get("fermentation_device_id")
                )
            ):
                raise ValueError("Expected a linked fermentation of this batch")
            if anchor is not None and _instant(anchor["occurred_at"]) > _instant(
                candidate["started_at"]
            ):
                raise ValueError(
                    "The session cannot start before its fermentation anchor"
                )

    @staticmethod
    def _prepare_priming(
        previous: CarbonationSession | None, candidate: CarbonationSession
    ) -> None:
        priming = candidate.get("priming")
        if priming is None or any(
            key in candidate
            for key in ("facts", "spunding_assignments", "temperature_assignments")
        ):
            raise ValueError("Expected a priming session without pressure history")
        final = candidate.get("final_measurements")
        if final and final.keys() - {"note"}:
            raise ValueError("Priming completion only accepts a note")
        if "source_at" in priming:
            validate_priming_source_time(priming["source_at"], candidate["started_at"])
        if previous is None:
            priming["calculation"] = calculate_priming(
                priming, candidate.get("volume_l"), candidate.get("target_vols")
            )
            return
        original = previous.get("priming")
        if original is None:
            raise ValueError("Legacy priming sessions cannot be edited")
        if any(
            candidate.get(key) != previous.get(key)
            for key in ("volume_l", "target_vols", "started_at", "destination")
        ) or {
            k: v
            for k, v in priming.items()
            if k not in {"actual_mass_g", "calculation"}
        } != {
            k: v
            for k, v in original.items()
            if k not in {"actual_mass_g", "calculation"}
        }:
            raise ValueError("The original priming calculation is immutable")
        calculate_priming(
            priming, candidate.get("volume_l"), candidate.get("target_vols")
        )
        priming.pop("calculation", None)
        if "calculation" in original:
            priming["calculation"] = original["calculation"]

    @staticmethod
    def _prepare_forced_co2(
        previous: CarbonationSession | None,
        candidate: CarbonationSession,
        inputs: ForcedCO2RequestInputs | None,
        basis: str,
    ) -> None:
        snapshot = candidate.pop("forced_co2", None)
        actual = candidate.get("forced_actual_mass_g")
        original = previous.get("forced_co2") if previous else None
        if candidate["method"] != "forced":
            if snapshot is not None or actual is not None or inputs is not None:
                raise ValueError("CO₂ mass requires a forced session")
            return
        if actual is not None and (not 0 <= actual <= float_info.max):
            raise ValueError("Actual CO₂ mass must be finite and nonnegative")
        if inputs is not None:
            if previous is None:
                raise ValueError("Save the forced session before accepting an estimate")
            candidate["forced_co2"] = {
                "inputs": inputs,
                "calculation": forced_co2_preview(inputs, basis),
            }
        elif original is not None:
            candidate["forced_co2"] = original
        if actual is None and previous and "forced_actual_mass_g" in previous:
            candidate["forced_actual_mass_g"] = previous["forced_actual_mass_g"]

    def _replace(self, batch: Batch, revision: int) -> StoredDocument[Batch]:
        updated = self._loader.batch_payload(batch)
        return StoredDocument(
            updated,
            self._store.replace(
                "batch",
                updated["id"],
                updated,
                expected_revision=revision,
                summary=batch_summary(updated),
            ),
        )

    @staticmethod
    def _validate_times(session: CarbonationSession) -> None:
        start = _instant(session["started_at"])
        finish = _instant(session["ended_at"]) if "ended_at" in session else None
        now = datetime.now(UTC)
        if start > now or (finish is not None and not start <= finish <= now):
            raise ValueError("Invalid actual session dates")
        for assignments in (
            session.get("spunding_assignments", ()),
            session.get("temperature_assignments", ()),
        ):
            previous_end: datetime | None = start
            used_ids: set[str] = set()
            for assignment in assignments:
                begin = _instant(assignment["started_at"])
                until = (
                    _instant(assignment["ended_at"])
                    if "ended_at" in assignment
                    else None
                )
                if (
                    assignment["id"] in used_ids
                    or previous_end is None
                    or begin < previous_end
                    or begin > now
                    or (until is not None and not begin <= until <= now)
                    or (finish is not None and (until is None or until > finish))
                ):
                    raise ValueError("Invalid assignment timeline")
                used_ids.add(assignment["id"])
                previous_end = until
        spunding = {
            row["id"]: _interval(row) for row in session.get("spunding_assignments", ())
        }
        temperatures = {
            row["id"]: AssignmentInterval(
                row["source_id"],
                _instant(row["started_at"]),
                _instant(row["ended_at"]) if "ended_at" in row else None,
            )
            for row in session.get("temperature_assignments", ())
        }
        used_facts: set[str] = set()
        for fact in session.get("facts", ()):
            timestamp = _instant(fact["at"])
            if (
                fact["id"] in used_facts
                or not start <= timestamp <= now
                or (finish is not None and timestamp > finish)
            ):
                raise ValueError("Invalid fact timeline")
            used_facts.add(fact["id"])
            if "spunding_assignment_id" in fact:
                interval = spunding.get(fact["spunding_assignment_id"])
                if interval is None or not interval.contains(timestamp):
                    raise ValueError("The pressure fact is outside its assignment")
            if "temperature_at" in fact and (
                "temperature_assignment_id" not in fact or "temperature_c" not in fact
            ):
                raise ValueError("The temperature sample needs a source and value")
            if "temperature_assignment_id" in fact:
                interval = temperatures.get(fact["temperature_assignment_id"])
                sample_at = (
                    _instant(fact["temperature_at"])
                    if "temperature_at" in fact
                    else timestamp
                )
                if (
                    interval is None
                    or sample_at > timestamp
                    or not interval.contains(sample_at)
                    or not interval.contains(timestamp)
                ):
                    raise ValueError("The temperature fact is outside its assignment")
            if fact["kind"] == "gravity_reading" and (
                session["method"] != "spunding"
                or "spunding_assignment_id" in fact
                or "temperature_assignment_id" in fact
            ):
                raise ValueError("Manual gravity belongs to a spunding session")
            if session["method"] == "spunding" and fact["kind"] in {
                "regulator_setting",
                "regulator_disconnected",
                "co2_added",
            }:
                raise ValueError(
                    "Regulator and CO₂ addition facts require forced carbonation"
                )
            _validate_fact_values(fact)

    @staticmethod
    def _validate_sources(
        previous: CarbonationSession | None,
        candidate: CarbonationSession,
        valves: set[str] | None,
        sensors: set[str] | None,
    ) -> None:
        original: CarbonationSession = previous or {"id": "", "method": "forced"}
        pairs = (
            (
                original.get("spunding_assignments", ()),
                candidate.get("spunding_assignments", ()),
                valves,
            ),
            (
                original.get("temperature_assignments", ()),
                candidate.get("temperature_assignments", ()),
                sensors,
            ),
        )
        for before, after, available in pairs:
            if available is None:
                continue
            existing = {(row["id"], row["source_id"]) for row in before}
            if any(
                (row["id"], row["source_id"]) not in existing
                and row["source_id"] not in available
                for row in after
            ):
                raise ValueError("The chosen source is unavailable")

    def _check_availability(
        self, batch_id: str, session_id: str, candidate: CarbonationSession
    ) -> None:
        proposed = [_interval(row) for row in candidate.get("spunding_assignments", ())]
        if not proposed:
            return
        for batch, _ in self._batches():
            for session in batch.get("carbonations", ()):
                if "started_at" not in session or (
                    batch["id"] == batch_id and session["id"] == session_id
                ):
                    continue
                for assignment in session.get("spunding_assignments", ()):
                    if any(span.overlaps(_interval(assignment)) for span in proposed):
                        raise AssignmentConflict(
                            "The spunding device is already assigned"
                        )

    @staticmethod
    def _preserve_live_values(
        previous: CarbonationSession | None, candidate: CarbonationSession
    ) -> None:
        old = {
            (row["id"], row["source_id"]): row
            for row in (previous.get("spunding_assignments", ()) if previous else ())
        }
        for row in candidate.get("spunding_assignments", ()):
            row.pop("live_setpoint", None)
            row.pop("live_reading", None)
            confirmed = old.get((row["id"], row["source_id"]))
            if confirmed is None or "ended_at" in confirmed or "ended_at" in row:
                continue
            if "live_setpoint" in confirmed:
                row["live_setpoint"] = confirmed["live_setpoint"]
            if "live_reading" in confirmed:
                row["live_reading"] = confirmed["live_reading"]
