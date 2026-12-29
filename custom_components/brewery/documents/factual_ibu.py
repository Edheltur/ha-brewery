"""Versioned factual SMPH calculation using only pinned batch inputs."""

# ruff: noqa: TID252
import logging
from dataclasses import asdict
from datetime import UTC, datetime
from math import isfinite
from typing import TYPE_CHECKING, Any

from ..domain.calculations._smph_model import BudgetExhausted, WorkBudget
from ..domain.calculations.kettle_volume import planned_post_boil_l
from ..domain.calculations.smph_forecast import (
    BEER_AGE_LIMIT_DAYS,
    ForecastUnavailable,
    forecast_batch,
    smph_1_ibu_at_age,
)
from ..domain.calculations.smph_kinetics import prepare_hot_kinetics
from ..domain.efsm import CommandUnavailable
from ..domain.efsm.addition_timing import duration_seconds
from ..domain.efsm.journal import restore_stage
from ..domain.efsm.non_grain import is_non_grain
from ..domain.efsm.pre_boil_context import KettlePlan
from ..domain.efsm.smph_sugar import (
    planned_hot_balance,
    planned_sugar,
    wort_withdrawals,
)
from ..domain.efsm.transfer import transfers
from ..domain.quantities import Volume
from .actual_smph_context import (
    Issue,
    build_actual_smph_context,
    unconfirmed_extract,
)
from .fingerprint import json_fingerprint
from .hop_projection import effective_plan, start_plan

if TYPE_CHECKING:
    from ..models.generated.batch import Batch, FactualIbu
    from ..models.generated.brew import StartedBrew
    from .actual_smph_context import ActualSmphContext

MODEL_VERSION = "smph-1"
KINETICS_BUDGET = 250_000
_LOGGER = logging.getLogger(__name__)


_TRANSFER_INPUTS = {
    "id",
    "type",
    "stage",
    "occurred_at",
    "volume",
    "measured_volume",
    "temperature",
}


def _facts(brew: StartedBrew) -> list[object]:
    return [
        {
            key: value
            for key, value in entry.items()
            if key != "text"
            and (entry["type"] != "transfer" or key in _TRANSFER_INPUTS)
        }
        for entry in brew["journal"]
        if entry["type"] not in {"note", "fermenter_preparation"}
    ]


def _context(
    batch: Batch, brew: StartedBrew, *, prepare_profile: bool = True
) -> ActualSmphContext:
    beer = brew["recipe"]["beerjson"]
    boil = beer.get("boil")
    evaporation = None
    minutes = duration_seconds(boil["boil_time"]) / 60 if boil else 0
    sugar = planned_sugar(beer, minutes)
    if (
        boil
        and "pre_boil_size" in boil
        and sugar is not None
        and not unconfirmed_extract(brew, {"boil", None})
    ):
        before = Volume(boil["pre_boil_size"]).magnitude_in("l")
        residual = batch.get("clarifications", {}).get(
            "expected_kettle_residual_volume"
        )
        kettle_l = planned_post_boil_l(
            beer["batch_size"],
            residual["volume"]["value"] if residual is not None else None,
        )
        after, planned_evaporation = planned_hot_balance(before, kettle_l, sugar)
        if (
            after > 0
            and planned_evaporation is not None
            and isfinite(planned_evaporation)
            and planned_evaporation >= 0
        ):
            evaporation = planned_evaporation

    return build_actual_smph_context(
        brew,
        KettlePlan(
            evaporation_l=evaporation,
            chiller=batch.get("clarifications", {}).get("chiller_type"),
        ),
        pinned_plan=effective_plan(batch, brew["recipe"]),
        losses_l=wort_withdrawals(
            [
                entry
                for entry in brew["journal"]
                if entry["type"] != "fermenter_preparation"
            ]
        ),
        prepare_profile=prepare_profile,
    )


def _input_rejection(context: ActualSmphContext) -> str | None:
    if any(
        hop.issue in (Issue.HOP_PACKAGE, Issue.HOP_COMPOSITION) for hop in context.hops
    ):
        return "missing_pinned_hop_inputs"
    if (
        context.profile_issue is not None
        or context.gravity.value is None
        or (not context.modeled_portions and any(hop.issue for hop in context.hops))
    ):
        return "insufficient_inputs"
    return None


def _structural_rejection(batch: Batch, brew: StartedBrew) -> str | None:
    try:
        return _input_rejection(_context(batch, brew, prepare_profile=False))
    except ValueError, ArithmeticError:
        return "insufficient_inputs"


def factual_input_basis(batch: Batch, brew: StartedBrew) -> str:
    """Fingerprint the archived v1 inputs without preparing the model."""
    basis: dict[str, object] = {
        "facts": _facts(brew),
        "recipe": brew["recipe"],
        "instruments": brew["instruments"],
        "process": brew["process"],
        "plan": effective_plan(batch, brew["recipe"]),
        "chiller": batch.get("clarifications", {}).get("chiller_type"),
    }
    if (
        residual := batch.get("clarifications", {}).get(
            "expected_kettle_residual_volume"
        )
    ) is not None:
        basis["expected_kettle_residual_volume"] = residual
    return json_fingerprint(basis)


def calculate_factual_ibu(
    batch: Batch, brew: StartedBrew, *, explicit: bool = False
) -> dict[str, Any]:
    """Return a versioned result, rejecting incomplete inputs of explicit commands."""
    if is_non_grain(brew):
        raise CommandUnavailable("insufficient_inputs")
    if explicit and (reason := _structural_rejection(batch, brew)):
        raise CommandUnavailable(reason)

    result: dict[str, Any] = {
        "basis_version": 1,
        "input_basis": factual_input_basis(batch, brew),
        "model_version": MODEL_VERSION,
        "age_days": 42,
    }
    try:
        context = _context(batch, brew)
        result["inputs"] = {
            "volume": asdict(context.post_boil_volume),
            "gravity": asdict(context.gravity),
            "ph": asdict(context.ph),
            "evaporation": asdict(context.evaporation),
        }
        issues = sorted(
            {
                issue
                for issue in (
                    context.profile_issue,
                    context.gravity.issue,
                    *(hop.issue for hop in context.hops),
                )
                if issue is not None
            }
        )
        result["issues"] = issues
        if reason := _input_rejection(context):
            return {**result, "status": "unavailable", "reason": reason}
        if context.profile is None:
            raise RuntimeError("The hot profile is missing after preparation")
        kinetics = prepare_hot_kinetics(
            context.profile, budget=WorkBudget(KINETICS_BUDGET)
        )
        estimate = forecast_batch(
            context.profile,
            kinetics,
            context.modeled_portions,
            og=context.malt_sg,
            post_boil_ph=context.ph.value,
            volume_changes_l=context.volume_changes_l,
        )
        if isinstance(estimate, ForecastUnavailable):
            return {**result, "status": "unavailable", "reason": estimate.value}
        if not all(
            isfinite(value)
            for value in (estimate.malt_ibu, *(p.ibu_42 for p in estimate.portions))
        ):
            return {**result, "status": "unavailable", "reason": "outside_model"}
        portions = []
        modeled = (hop for hop in context.hops if hop.portion is not None)
        for hop, contribution in zip(modeled, estimate.portions, strict=True):
            portion = hop.portion
            if (
                portion is None
                or portion.alpha is None
                or portion.retention is None
                or hop.grams is None
                or hop.minute is None
                or hop.fact_id is None
                or hop.evaluated_on is None
            ):
                raise ValueError("A modeled addition must have complete pinned inputs")
            portions.append(
                {
                    "index": hop.index,
                    "ibu": contribution.ibu_42,
                    "grams": hop.grams,
                    "minute": hop.minute,
                    "fact_id": hop.fact_id,
                    "evaluated_on": hop.evaluated_on,
                    "aa_pct": portion.alpha * 100,
                    "remaining_aa_pct": portion.alpha * portion.retention * 100,
                }
            )
        return {
            **result,
            "status": "complete" if context.complete else "partial",
            "ibu_42": estimate.ibu_42,
            "age_a": estimate.age_a,
            "age_b": estimate.age_b,
            "malt_ibu": estimate.malt_ibu,
            "contributions": portions,
        }
    except BudgetExhausted:
        return {**result, "status": "retryable", "reason": "budget"}
    except ArithmeticError:
        return {**result, "status": "unavailable", "reason": "outside_model"}
    except Exception:
        _LOGGER.exception("Factual SMPH calculation failed for batch %s", batch["id"])
        return {**result, "status": "retryable", "reason": "calculation_failed"}


def completed_ibu_update(
    batch: Batch, previous: StartedBrew, brew: StartedBrew
) -> dict[str, Any] | None:
    """Calculate once for completion and for a subsequent change of facts."""
    if is_non_grain(brew) or restore_stage(brew).stage != "completed":
        return None
    if restore_stage(previous).stage == "completed" and _facts(previous) == _facts(
        brew
    ):
        return None
    return calculate_factual_ibu(batch, brew)


def _calculation_availability(
    batch: Batch, brew: StartedBrew, stored: FactualIbu | None
) -> dict[str, str | None]:
    if stored is not None and stored["status"] != "retryable":
        return {"action": None, "reason": stored.get("reason", "already_calculated")}

    if rejection := _structural_rejection(batch, brew):
        return {"action": None, "reason": rejection}
    return {"action": "first" if stored is None else "retry"}


def _pitch_age(timestamp: str | None, observed_at: datetime) -> float | None:
    if timestamp is None:
        return None
    try:
        pitched_at = datetime.fromisoformat(timestamp.upper())
    except ValueError:
        return None
    if pitched_at.utcoffset() is None or pitched_at > observed_at:
        return None
    return (observed_at - pitched_at.astimezone(UTC)).total_seconds() / 86_400


def _fermenter_forecasts(
    brew: StartedBrew, stored: FactualIbu | None, observed_at: datetime
) -> list[dict[str, Any]]:
    compatible = (
        stored is not None
        and stored["model_version"] == "smph-1"
        and stored["status"] in {"complete", "partial"}
    )
    age_a = stored.get("age_a") if compatible and stored is not None else None
    age_b = stored.get("age_b") if compatible and stored is not None else None
    rows = []
    for transfer in transfers(brew):
        row: dict[str, Any] = {"id": transfer["id"]}
        if "name" in transfer:
            row["name"] = transfer["name"]
        age = _pitch_age(transfer.get("yeast_occurred_at"), observed_at)
        if age is not None and age_a is not None and age_b is not None:
            today = smph_1_ibu_at_age(age_a, age_b, age)
            later = smph_1_ibu_at_age(age_a, age_b, age + 30)
            if isfinite(today) and isfinite(later):
                row["today_ibu"] = today
                if age < BEER_AGE_LIMIT_DAYS:
                    row["in_30_days_ibu"] = later
        rows.append(row)
    return rows


def project_factual_ibu(
    batch: Batch, brew: StartedBrew, stage: str, *, observed_at: datetime | None = None
) -> dict[str, Any]:
    """Read archived values as stored and derive a live estimate for active brews."""
    plan = effective_plan(batch, brew["recipe"])
    accepted = plan.get("forecast") if plan else None
    actual: dict[str, Any] | FactualIbu | None
    if stage == "completed":
        actual = batch.get("factual_ibu")
    elif stage == "cancelled":
        actual = None
    else:
        actual = calculate_factual_ibu(batch, brew)
    payload: dict[str, Any] = {"actual": actual, "accepted": accepted}
    if "hop_correction" in batch and (initial := start_plan(batch)) is not None:
        payload["at_start"] = initial["forecast"]
    if stage == "completed":
        stored = batch.get("factual_ibu")
        payload["calculation"] = _calculation_availability(batch, brew, stored)
        if observed_at is not None:
            payload["fermenters"] = _fermenter_forecasts(brew, stored, observed_at)
    if not accepted:
        payload["comparison_reason"] = (
            plan.get("unavailable_reason", "no_accepted_forecast")
            if plan
            else "no_accepted_forecast"
        )
    elif actual is None or actual["status"] != "complete":
        payload["comparison_reason"] = "no_complete_factual_forecast"
    elif accepted["model_version"] != actual["model_version"]:
        payload["comparison_reason"] = (
            "incompatible_model_versions_without_pinned_forecast_inputs"
        )
    return payload
