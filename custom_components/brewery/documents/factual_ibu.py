"""Versioned factual SMPH calculation using only pinned batch inputs."""

# ruff: noqa: TID252
import logging
from dataclasses import asdict
from hashlib import sha256
from json import dumps
from math import isfinite
from typing import TYPE_CHECKING, Any

from ..domain.calculations._smph_model import BudgetExhausted, WorkBudget
from ..domain.calculations.smph_forecast import ForecastUnavailable, forecast_batch
from ..domain.calculations.smph_kinetics import prepare_hot_kinetics
from ..domain.efsm.brew_report import extract_phase
from ..domain.efsm.journal import restore_stage
from ..domain.efsm.pre_boil_context import KettlePlan
from ..domain.quantities import Volume
from .actual_smph_context import Issue, build_actual_smph_context
from .hop_projection import effective_plan

if TYPE_CHECKING:
    from ..models.generated.batch import Batch, FactualIbu
    from ..models.generated.brew import StartedBrew
    from .actual_smph_context import ActualSmphContext

MODEL_VERSION = "smph-1"
KINETICS_BUDGET = 250_000
_LOGGER = logging.getLogger(__name__)


def _facts(brew: StartedBrew) -> list[object]:
    return [
        {key: value for key, value in entry.items() if key != "text"}
        for entry in brew["journal"]
        if entry["type"] != "note"
    ]


def _context(batch: Batch, brew: StartedBrew) -> ActualSmphContext:
    beer = brew["recipe"]["beerjson"]
    boil = beer.get("boil")
    evaporation = None
    planned_extract = any(
        item["type"] != "grain"
        and item["amount"]["value"] > 0
        and extract_phase(item.get("timing", {})) in {"boil", None}
        for item in beer["ingredients"]["fermentable_additions"]
    )
    if boil and "pre_boil_size" in boil and not planned_extract:
        before = Volume(boil["pre_boil_size"]).magnitude_in("l")
        after = Volume(beer["batch_size"]).magnitude_in("l")
        if isfinite(before - after) and before >= after > 0:
            evaporation = before - after

    return build_actual_smph_context(
        brew,
        KettlePlan(
            evaporation_l=evaporation,
            chiller=batch.get("clarifications", {}).get("chiller_type"),
        ),
        pinned_plan=effective_plan(batch, brew["recipe"]),
    )


def calculate_factual_ibu(batch: Batch, brew: StartedBrew) -> dict[str, Any]:
    """Return one versioned result with explicit scope and failure reason."""
    basis = {
        "facts": _facts(brew),
        "recipe": brew["recipe"],
        "instruments": brew["instruments"],
        "process": brew["process"],
        "plan": effective_plan(batch, brew["recipe"]),
        "chiller": batch.get("clarifications", {}).get("chiller_type"),
    }
    result: dict[str, Any] = {
        "basis_version": 1,
        "input_basis": sha256(
            dumps(basis, sort_keys=True, allow_nan=False).encode()
        ).hexdigest(),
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
        if Issue.HOP_PACKAGE in issues or Issue.HOP_COMPOSITION in issues:
            return {
                **result,
                "status": "unavailable",
                "reason": "missing_pinned_hop_inputs",
            }
        if (
            context.profile is None
            or context.gravity.value is None
            or (not context.complete and not context.modeled_portions)
        ):
            return {**result, "status": "unavailable", "reason": "insufficient_inputs"}
        kinetics = prepare_hot_kinetics(
            context.profile, budget=WorkBudget(KINETICS_BUDGET)
        )
        estimate = forecast_batch(
            context.profile,
            kinetics,
            context.modeled_portions,
            og=context.gravity.value,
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
    if restore_stage(brew).stage != "completed":
        return None
    if restore_stage(previous).stage == "completed" and _facts(previous) == _facts(
        brew
    ):
        return None
    return calculate_factual_ibu(batch, brew)


def project_factual_ibu(batch: Batch, brew: StartedBrew, stage: str) -> dict[str, Any]:
    """Read archived values as stored and derive a live estimate for active brews."""
    plan = effective_plan(batch, brew["recipe"])
    original = plan.get("forecast") if plan else None
    actual: dict[str, Any] | FactualIbu | None
    if stage == "completed":
        actual = batch.get("factual_ibu")
    elif stage == "cancelled":
        actual = None
    else:
        actual = calculate_factual_ibu(batch, brew)
    payload: dict[str, Any] = {"actual": actual, "accepted": original}
    if not original:
        payload["comparison_reason"] = (
            plan.get("unavailable_reason", "no_accepted_forecast")
            if plan
            else "no_accepted_forecast"
        )
    elif actual is None or actual["status"] != "complete":
        payload["comparison_reason"] = "no_complete_factual_forecast"
    elif original["model_version"] != actual["model_version"]:
        payload["comparison_reason"] = "incompatible_model_versions"
    return payload
