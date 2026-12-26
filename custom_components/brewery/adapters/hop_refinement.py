"""Calculate an explicit post-start proposal using the brew's pinned inputs."""

# ruff: noqa: TID252
from dataclasses import asdict, dataclass, replace
from datetime import datetime
from hashlib import sha256
from json import dumps
from math import isfinite
from typing import TYPE_CHECKING, cast
from uuid import uuid4

from ..documents.hop_projection import start_plan
from ..documents.hop_refinement import refine_pre_boil_hops, require_refinement_window
from ..domain.calculations.kettle_volume import planned_post_boil_l
from ..domain.calculations.smph_forecast import BatchForecast
from ..domain.calculations.smph_search import SearchUnavailable
from ..domain.density import gravity_sg
from ..domain.efsm import CommandUnavailable
from ..domain.efsm.addition_timing import duration_seconds
from ..domain.efsm.pre_boil_context import KettlePlan, build_pre_boil_context
from ..domain.quantities import Volume
from .hop_calculation import _chemistry, _forecast, _recipe_portion

if TYPE_CHECKING:
    from ..domain.storage.sqlite import StoredDocument
    from ..models.generated.batch import Batch, HopCorrection, HopRefinementBasis
    from ..models.generated.brew import StartedBrew
    from ..models.generated.hop_plan import HopPlan
    from ..models.generated.websocket import HopRefinementResult


@dataclass(frozen=True, slots=True)
class HopRefinementSnapshot:
    """Detached data for one explicit calculation."""

    document: StoredDocument[Batch]
    brew: StartedBrew
    plan: HopPlan
    observed_at: datetime


def refinement_snapshot(
    document: StoredDocument[Batch], brew: StartedBrew, observed_at: datetime
) -> HopRefinementSnapshot:
    """Check that the start target exists and the correction window is open."""
    require_refinement_window(brew, observed_at)
    plan = start_plan(document.payload)
    if plan is None or "forecast" not in plan:
        raise CommandUnavailable("no_accepted_forecast")
    return HopRefinementSnapshot(document, brew, plan, observed_at)


def calculate_refinement(
    snapshot: HopRefinementSnapshot,
) -> tuple[HopRefinementResult, HopCorrection | None]:
    """Run the bounded search once and prepare a server-owned correction."""
    document, brew, plan = snapshot.document, snapshot.brew, snapshot.plan
    beer = brew["recipe"]["beerjson"]
    conditions = plan["basis"]["conditions"]
    boil = beer.get("boil")
    minutes = duration_seconds(boil["boil_time"]) / 60 if boil else 0
    pre_boil = boil.get("pre_boil_size") if boil else None
    og = beer.get("original_gravity")
    kettle = KettlePlan(
        pre_boil_l=Volume(pre_boil).magnitude_in("l") if pre_boil else None,
        post_boil_l=planned_post_boil_l(
            beer["batch_size"], conditions.get("expected_kettle_residual_volume")
        ),
        post_boil_sg=gravity_sg(og["value"], og["unit"]) if og else None,
        chiller=conditions.get("chiller_type"),
    )
    context = build_pre_boil_context(brew, kettle)
    source = beer["ingredients"].get("hop_additions", [])
    rows = plan["additions"]
    portions = tuple(
        replace(
            _chemistry(plan["packages"].get(row.get("package_id", ""))).portion(
                _recipe_portion(beer, source[row["recipe_addition_index"]], minutes)
            ),
            grams=row.get("grams"),
        )
        for row in rows
    )
    selected = tuple(row["in_correction_group"] for row in rows)
    correction = document.payload.get("hop_correction")
    previous = correction["grams"] if correction is not None else {}
    current = tuple(
        previous.get(str(row["recipe_addition_index"]), row.get("grams"))
        for row in rows
    )
    target = plan["forecast"]["baseline_ibu"]
    basis = cast(
        "HopRefinementBasis",
        {
            key: value
            for key, value in {
                "volume_id": context.volume_id,
                "density_id": context.density_id,
                "ph_id": context.ph_id,
                "post_boil_l": context.post_boil_volume.value,
                "post_boil_sg": context.post_boil_density.value,
                "post_boil_ph": context.post_boil_ph.value,
                "volume_source": context.post_boil_volume.source,
                "density_source": context.post_boil_density.source,
                "ph_source": context.post_boil_ph.source,
                "volume_issue": context.post_boil_volume.issue,
                "density_issue": context.post_boil_density.issue,
                "ph_issue": context.post_boil_ph.issue,
                "evaporation_l": context.evaporation_l,
                "boil_minutes": context.boil_minutes,
                "boiling_c": context.boiling_c,
                "chiller": context.chiller,
            }.items()
            if value is not None
        },
    )
    result = refine_pre_boil_hops(
        context, portions, selected, current, target_ibu_42=target
    )
    response: HopRefinementResult = {
        "batch_id": document.payload["id"],
        "revision": document.revision,
        "basis": basis,
        "target_ibu_42": target,
        "current": {"status": "budget"}
        if result.current.forecast is SearchUnavailable.BUDGET
        else _forecast(result.current.forecast),
        "current_grams": list(result.current.grams),
    }
    if result.reason is not None:
        response["reason"] = result.reason.value
    proposed = result.proposed
    if proposed is None or not isinstance(proposed.forecast, BatchForecast):
        return response, None
    ibu = proposed.forecast.ibu_42
    if not isfinite(ibu) or ibu < 0:
        response["reason"] = "outside_model"
        return response, None
    grams = {
        str(row["recipe_addition_index"]): mass
        for row, adjustable, mass in zip(rows, selected, proposed.grams, strict=True)
        if adjustable and mass is not None
    }
    if not grams:
        response["reason"] = "missing_input"
        return response, None
    digest = sha256(
        dumps([asdict(context), plan, grams], sort_keys=True, allow_nan=False).encode()
    ).hexdigest()
    proposal_id = str(uuid4())
    response["proposal_id"] = proposal_id
    response["proposed_grams"] = list(proposed.grams)
    response["proposed_ibu_42"] = ibu
    return response, {
        "proposal_id": proposal_id,
        "grams": grams,
        "forecast": {
            "baseline_ibu": ibu,
            "model_version": "smph-1",
            "input_basis": digest,
        },
        "basis": basis,
        "calculated_at": snapshot.observed_at.isoformat(),
    }
