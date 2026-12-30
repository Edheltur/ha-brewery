"""Calculate an explicit post-start proposal using the brew's pinned inputs."""

# ruff: noqa: TID252
import logging
from dataclasses import asdict, dataclass, replace
from datetime import datetime
from math import isfinite
from typing import TYPE_CHECKING, cast
from uuid import uuid4

from ..documents.fingerprint import json_fingerprint
from ..documents.hop_projection import start_plan
from ..documents.hop_refinement import refine_pre_boil_hops
from ..domain.calculations.kettle_volume import planned_post_boil_l
from ..domain.calculations.smph_forecast import BatchForecast
from ..domain.calculations.smph_search import SearchUnavailable
from ..domain.density import gravity_sg
from ..domain.efsm import CommandUnavailable
from ..domain.efsm.addition_timing import boil_addition_remaining, duration_seconds
from ..domain.efsm.brew_report import extract_phase
from ..domain.efsm.hop_refinement import require_refinement_window
from ..domain.efsm.pre_boil_context import KettlePlan, build_pre_boil_context
from ..domain.efsm.report_measurements import journal_order
from ..domain.efsm.smph_sugar import (
    dry_sugar,
    hot_gravity,
    malt_gravity,
    planned_hot_balance,
    planned_sugar,
    retained_pre_boil_sugar,
    wort_withdrawals,
)
from ..domain.quantities import Volume
from .hop_calculation import _chemistry, _forecast, _recipe_portion

if TYPE_CHECKING:
    from collections.abc import Callable

    from ..domain.calculations.hop_recommendation import Masses
    from ..domain.calculations.smph_forecast import HopPortion
    from ..domain.efsm.pre_boil_context import PreBoilContext
    from ..domain.storage.sqlite import StoredDocument
    from ..models.generated.batch import Batch, HopCorrection, HopRefinementBasis
    from ..models.generated.brew import StartedBrew
    from ..models.generated.hop_plan import HopPlan
    from ..models.generated.vendor.beerjson.fermentable import FermentableAdditionType
    from ..models.generated.websocket import HopRefinementResult


_LOGGER = logging.getLogger(__name__)


type CurrentForecast = Callable[[Callable[[], None]], dict[str, object]]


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


def _context(
    brew: StartedBrew, plan: HopPlan, observed_at: datetime | None = None
) -> PreBoilContext:
    beer = brew["recipe"]["beerjson"]
    conditions = plan["basis"]["conditions"]
    boil = beer.get("boil")
    pre_boil = boil.get("pre_boil_size") if boil else None
    og = beer.get("original_gravity")
    pre_l = Volume(pre_boil).magnitude_in("l") if pre_boil else None
    post_l = planned_post_boil_l(
        beer["batch_size"], conditions.get("expected_kettle_residual_volume")
    )
    sg = gravity_sg(og["value"], og["unit"]) if og else None
    minutes = duration_seconds(boil["boil_time"]) / 60 if boil else 0
    authored = planned_sugar(beer, minutes)
    evaporation = None
    if authored is not None:
        post_l, loss = planned_hot_balance(pre_l, post_l, authored)
        sg = hot_gravity(post_l, sg, authored) if sg is not None else None
        if authored.boil_additions or authored.cooling.liters:
            evaporation = loss

    ingredients = beer["ingredients"]["fermentable_additions"]
    actual_volumes = {}
    doses: dict[int, FermentableAdditionType] = {}
    actual_boil_minutes: dict[int, float] = {}
    boil_start = None
    duplicate_sugar = False
    ordered = tuple(journal_order(brew))
    entries = [
        entry for _, _, entry in ordered if entry["type"] != "fermenter_preparation"
    ]
    withdrawals = wort_withdrawals(entries)
    for time, _, entry in ordered:
        if entry["type"] == "transition" and entry["to"] == "boil":
            boil_start = time
        if (
            entry["type"] != "ingredient_added"
            or entry["ingredient_kind"] != "fermentable"
        ):
            continue
        index = entry["recipe_addition_index"]
        if not 0 <= index < len(ingredients):
            continue
        dose = dry_sugar({**ingredients[index], "amount": entry["amount"]})
        if dose is not None:
            duplicate_sugar |= index in doses
            actual_volumes[entry["id"]] = dose.liters
        timing = ingredients[index].get("timing", {})
        if entry["stage"] == "boil" and boil_start is not None:
            actual_boil_minutes[index] = (time - boil_start).total_seconds() / 60
        elif entry["stage"] in {"mashing", "lautering", "pre_boil"}:
            timing = {"use": "add_to_mash"}
        doses[index] = {
            **ingredients[index],
            "amount": entry["amount"],
            "timing": timing,
        }

    kettle = KettlePlan(
        pre_boil_l=pre_l,
        post_boil_l=post_l,
        post_boil_sg=sg,
        evaporation_l=evaporation,
        actual_extract_volume_l=actual_volumes,
        withdrawals_l=withdrawals,
        planned_extract_volume_l={
            index: dose.liters
            for index, ingredient in enumerate(ingredients)
            if (dose := dry_sugar(ingredient)) is not None
        },
        chiller=conditions.get("chiller_type"),
    )
    context = build_pre_boil_context(brew, kettle)
    projected = (
        planned_sugar(
            {
                **beer,
                "ingredients": {
                    **beer["ingredients"],
                    "fermentable_additions": [
                        doses.get(index, ingredient)
                        for index, ingredient in enumerate(ingredients)
                    ],
                },
            },
            minutes,
            actual_boil_minutes=actual_boil_minutes,
        )
        if doses
        else authored
    )
    elapsed = (
        (observed_at - boil_start).total_seconds() / 60
        if observed_at is not None and boil_start is not None
        else None
    )
    unresolved = False
    for index, ingredient in enumerate(ingredients):
        if (
            index in doses
            or ingredient["type"] != "sugar"
            or ingredient["amount"]["value"] == 0
        ):
            continue
        timing = ingredient.get("timing", {})
        phase = extract_phase(timing)
        remaining = boil_addition_remaining(beer, timing) if phase == "boil" else None
        unresolved |= phase == "mashing" or (
            elapsed is not None
            and remaining is not None
            and elapsed > minutes - remaining / 60
        )
    if projected is None or authored is None or duplicate_sugar or unresolved:
        return replace(context, smph_extract_unavailable=True)
    total_sg = context.post_boil_density.value
    volume = context.post_boil_volume.value
    if total_sg is None or volume is None:
        return context
    if projected != authored and (
        context.post_boil_density.source != "balance"
        or context.post_boil_volume.source != "balance"
    ):
        return replace(context, smph_extract_unavailable=True)
    retained = retained_pre_boil_sugar(
        brew,
        entries,
        withdrawals,
        context.volume_id,
        context.pre_boil_volume_l,
    )
    malt_sg = (
        malt_gravity(volume, total_sg, retained + projected.boil_extract_kg)
        if retained is not None
        else None
    )
    return replace(
        context,
        smph_malt_sg=malt_sg,
        smph_boil_additions=projected.boil_additions,
        smph_cooling_addition_l=projected.cooling.liters,
        smph_terminal_volumes=projected.terminal_volumes,
        smph_extract_unavailable=malt_sg is None,
    )


def _basis(context: PreBoilContext) -> HopRefinementBasis:
    return cast(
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


def project_refinement(
    batch: Batch,
    brew: StartedBrew,
    observed_at: datetime,
    deadline: str | None,
    prepare_current: Callable[[CurrentForecast], None] | None = None,
) -> dict[str, object]:
    """Resolve the offered command's control basis without running the search."""
    plan = start_plan(batch)
    if plan is None or "forecast" not in plan:
        return {
            "reason": "no_accepted_forecast",
            **({"deadline": deadline} if deadline is not None else {}),
        }
    context = _context(brew, plan, observed_at)
    correction = batch.get("hop_correction")
    previous = correction["grams"] if correction is not None else {}
    rows = plan["additions"]
    hops = brew["recipe"]["beerjson"]["ingredients"].get("hop_additions", [])
    result: dict[str, object] = {
        "basis": _basis(context),
        **({"deadline": deadline} if deadline is not None else {}),
        "target_ibu_42": plan["forecast"]["baseline_ibu"],
        "rows": [
            {
                "index": row["recipe_addition_index"],
                "name": row["variety"],
                "timing": hops[row["recipe_addition_index"]]["timing"],
                "grams": previous.get(
                    str(row["recipe_addition_index"]), row.get("grams")
                ),
            }
            for row in rows
        ],
    }
    if not any(row["in_correction_group"] for row in rows):
        result["reason"] = "no_adjustable_hops"
    elif context.chiller is None:
        result["reason"] = "missing_chiller"
    elif context.boil_minutes is None:
        result["reason"] = "missing_boil_time"
    elif context.evaporation_l is None:
        result["reason"] = "missing_evaporation"
    elif any(
        estimate.value is None
        for estimate in (
            context.post_boil_volume,
            context.post_boil_density,
            context.post_boil_ph,
        )
    ):
        result["reason"] = "missing_input"
    elif context.smph_extract_unavailable:
        result["reason"] = "unknown_extract_change"
    elif not (
        context.post_boil_volume.source == "balance"
        or context.post_boil_density.source == "balance"
        or context.post_boil_ph.source == "sample"
    ):
        result["reason"] = "no_control"
    if prepare_current is not None and "reason" not in result:
        try:
            portions, selected, current = _dose_inputs(batch, brew, plan)
        except Exception:
            _LOGGER.exception("Could not prepare the current hop doses")
            return result

        def forecast_current(checkpoint: Callable[[], None]) -> dict[str, object]:
            dose = refine_pre_boil_hops(
                context,
                portions,
                selected,
                current,
                target_ibu_42=None,
                forecast_only=True,
                checkpoint=checkpoint,
            ).current
            return (
                {"status": "budget"}
                if dose.forecast is SearchUnavailable.BUDGET
                else dict(_forecast(dose.forecast))
            )

        prepare_current(forecast_current)
    return result


def _dose_inputs(
    batch: Batch, brew: StartedBrew, plan: HopPlan
) -> tuple[tuple[HopPortion, ...], tuple[bool, ...], Masses]:

    beer = brew["recipe"]["beerjson"]
    boil = beer.get("boil")
    minutes = duration_seconds(boil["boil_time"]) / 60 if boil else 0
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
    correction = batch.get("hop_correction")
    previous = correction["grams"] if correction is not None else {}
    current = tuple(
        previous.get(str(row["recipe_addition_index"]), row.get("grams"))
        for row in rows
    )
    return portions, selected, current


def calculate_refinement(
    snapshot: HopRefinementSnapshot,
) -> tuple[HopRefinementResult, HopCorrection | None]:
    """Run the bounded search once and prepare a server-owned correction."""
    document, brew, plan = snapshot.document, snapshot.brew, snapshot.plan
    context = _context(brew, plan, snapshot.observed_at)
    portions, selected, current = _dose_inputs(document.payload, brew, plan)
    rows = plan["additions"]
    target = plan["forecast"]["baseline_ibu"]
    basis = _basis(context)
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
    digest = json_fingerprint([asdict(context), plan, grams])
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
