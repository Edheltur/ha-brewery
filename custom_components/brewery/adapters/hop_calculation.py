"""Calculate transient SMPH planning results from a detached manual draft."""

# ruff: noqa: TID252
from dataclasses import dataclass
from math import isfinite
from time import monotonic
from typing import TYPE_CHECKING, cast

from ..documents.hop_plan import catalog_acid_ranges
from ..documents.hop_projection import effective_hops
from ..domain.calculations._smph_model import BudgetExhausted, WorkBudget
from ..domain.calculations.hop_aging import acid_choices
from ..domain.calculations.hop_recommendation import (
    PackageChemistry,
    PlanningForecast,
    recommend_hop_doses,
)
from ..domain.calculations.hot_wort_profile import (
    CoolingMethod,
    ProfileUnavailable,
    build_hot_profile,
)
from ..domain.calculations.kettle_volume import planned_post_boil_l
from ..domain.calculations.recipe_scaling import scale_recipe
from ..domain.calculations.smph_forecast import (
    BatchForecast,
    ForecastUnavailable,
    HopForm,
    HopPortion,
    HopUse,
)
from ..domain.calculations.smph_kinetics import prepare_hot_kinetics
from ..domain.density import gravity_sg
from ..domain.efsm.addition_timing import (
    boil_addition_remaining,
    duration_seconds,
    is_cooling_addition,
)
from ..domain.efsm.brew_report import extract_phase
from ..domain.quantities import Mass, Volume, is_mass

if TYPE_CHECKING:
    from collections.abc import Callable

    from ..documents.batch_planning import HopPlanDraft
    from ..domain.calculations.hop_recommendation import Column, Forecast
    from ..models.generated.hop_plan import HopPlanPackage
    from ..models.generated.vendor.beerjson.hop import HopAdditionType
    from ..models.generated.vendor.beerjson.recipe import RecipeType
    from ..models.generated.websocket import (
        HopCalculation,
        HopCalculationColumn,
        HopCalculationColumnStatus,
        HopCalculationForecast,
        HopCalculationMissingInput,
    )

_SEARCH_EVALUATIONS = 100
_KINETIC_WORK = 12_000
_FALLBACK_BA, _FALLBACK_LOSS = acid_choices(None, None)


def _recipe_portion(
    recipe: RecipeType, hop: HopAdditionType, minutes: float
) -> HopPortion:
    timing = hop["timing"]
    use = HopUse.DRY
    minute = None
    if timing.get("use") == "add_to_boil":
        if is_cooling_addition(timing):
            use = HopUse.WHIRLPOOL
        else:
            use = HopUse.BOIL
            remaining = boil_addition_remaining(recipe, timing)
            if remaining is not None:
                minute = minutes - remaining / 60
    amount = hop["amount"]
    form = hop.get("form", "pellet")
    return HopPortion(
        use,
        minute,
        Mass(amount).magnitude_in("g") if is_mass(amount) else None,
        hop["alpha_acid"]["value"] / 100,
        hop["beta_acid"]["value"] / 100 if "beta_acid" in hop else _FALLBACK_BA.base,
        1,
        _FALLBACK_LOSS.base,
        HopForm.PELLET
        if form == "pellet"
        else HopForm.CONE
        if form == "leaf"
        else None,
    )


def _chemistry(snapshot: HopPlanPackage | None) -> PackageChemistry:
    if snapshot is None:
        return PackageChemistry(None, None, None, None, None)
    facts, aging = snapshot["passport"]["facts"], snapshot.get("aging")
    form = facts.get("form")
    alpha = facts.get("declared_aa_pct")
    if aging is None:
        ba, loss = acid_choices(
            *catalog_acid_ranges(snapshot["passport"].get("catalog"))
        )
        beta, reference_loss = ba.base, loss.base
    else:
        beta, reference_loss = aging["ba"]["base"], aging["loss"]["base"]
    return PackageChemistry(
        alpha / 100 if alpha is not None else None,
        beta,
        reference_loss,
        aging["factor"] if aging else None,
        HopForm.PELLET
        if form is None
        else (HopForm(form["kind"]) if form["kind"] != "unsupported" else None),
    )


def _forecast(value: Forecast) -> HopCalculationForecast:
    if isinstance(value, BatchForecast):
        ibu = value.ibu_42
        if isfinite(ibu):
            return {"status": "available", "ibu_42": ibu}
        value = ForecastUnavailable.OUTSIDE_MODEL
    return {"status": value.value}


def _column(value: Column) -> HopCalculationColumn:
    status = cast(
        "HopCalculationColumnStatus",
        value.reason.value if value.reason is not None else "confirmed",
    )
    return {
        "status": status,
        "factor": value.factor,
        "grams": list(value.dose.grams),
        "forecast": _forecast(value.dose.forecast),
        "scenario_forecast": _forecast(value.scenario_forecast),
        "improved_at_limit": value.improved_at_limit,
    }


def calculate_hop_draft(draft: HopPlanDraft, search: bool) -> HopCalculation:
    """Return read-only results. The manual draft remains independently saveable."""
    original = draft.original_recipe
    if original is None or draft.recipe_revision is None:
        raise ValueError("Calculation requires a revisioned recipe snapshot")
    plan = draft.plan
    scale = plan["basis"]["scale"]
    effective = original if scale == 1 else scale_recipe(original, scale)
    recipe = effective["beerjson"]
    result: HopCalculation = {
        "draft": plan,
        "batch_id": draft.batch_id,
        "batch_revision": draft.revision,
        "recipe_revision": draft.recipe_revision,
        "model": "smph-1",
        "target": {"status": "missing_input"},
        "current": {"status": "missing_input"},
        "original": {"status": "missing_input"},
    }
    boil = recipe.get("boil")
    gravity = recipe.get("original_gravity")
    chiller = plan["basis"]["conditions"].get("chiller_type")
    og = gravity_sg(gravity["value"], gravity["unit"]) if gravity is not None else None
    pre = boil.get("pre_boil_size") if boil is not None else None
    # Two volume checkpoints alone cannot distinguish evaporation from an
    # unquantified extract contribution during that interval.
    extract_contribution = any(
        item["type"] != "grain"
        and item["amount"]["value"] != 0
        and extract_phase(item.get("timing", {}))
        not in {"mashing", "cooling", "outside"}
        for item in recipe["ingredients"]["fermentable_additions"]
    )
    if (
        og is None
        or boil is None
        or pre is None
        or chiller in (None, "none")
        or extract_contribution
    ):
        missing: tuple[tuple[HopCalculationMissingInput, bool], ...] = (
            ("original_gravity", og is None),
            ("boil", boil is None),
            ("pre_boil_volume", pre is None),
            ("chiller", chiller in (None, "none")),
            ("extract_contribution", extract_contribution),
        )
        result["missing_inputs"] = [reason for reason, absent in missing if absent]
        return result
    minutes = duration_seconds(boil["boil_time"]) / 60
    volume = planned_post_boil_l(
        recipe["batch_size"],
        plan["basis"]["conditions"].get("expected_kettle_residual_volume"),
    )
    evaporation = Volume(pre).magnitude_in("l") - volume
    rows = tuple(
        _recipe_portion(recipe, row, minutes)
        for row in recipe["ingredients"].get("hop_additions", [])
    )
    if any(row.use != HopUse.BOIL for row in rows):
        result["target"] = result["current"] = result["original"] = {
            "status": "unsupported_addition"
        }
        return result
    additions = plan["additions"]
    grams = tuple(
        Mass(amount).magnitude_in("g") if is_mass(amount) else None
        for hop in effective_hops(effective, plan)
        for amount in (hop.addition["amount"],)
    )
    packages = tuple(
        _chemistry(plan["packages"].get(row.get("package_id", ""))) for row in additions
    )
    budget = WorkBudget(_KINETIC_WORK)
    try:
        # Count input boundaries before building the profile or its integrations.
        budget.spend(len(rows))
        profile = build_hot_profile(
            boil_minutes=minutes,
            post_boil_l=volume,
            evaporation_l_hour=evaporation * 60 / minutes if minutes > 0 else -1,
            method=CoolingMethod(chiller),
            event_minutes=tuple(row.minute for row in rows if row.minute is not None),
        )
        kinetics = prepare_hot_kinetics(profile, budget=budget)
    except BudgetExhausted:
        result["target"] = result["current"] = result["original"] = {"status": "budget"}
        return result
    except ValueError, ProfileUnavailable, OverflowError:
        result["target"] = result["current"] = result["original"] = {
            "status": "outside_model"
        }
        return result
    result["post_boil_l"] = volume
    result["evaporation_l"] = evaporation
    context = PlanningForecast(
        profile, kinetics, og, refine_cells_per_minute=(128, 512)
    )
    result["current"] = _forecast(context.manual(rows, packages, grams).forecast)
    if search:
        recommendation = recommend_hop_doses(
            context,
            rows,
            packages,
            budget=WorkBudget(_SEARCH_EVALUATIONS),
            cell_budget=budget,
            selected=tuple(row["in_correction_group"] for row in additions),
        )
        result["target"] = _forecast(recommendation.target)
        result["original"] = _forecast(recommendation.original.forecast)
        if recommendation.label is not None:
            result["label"] = _column(recommendation.label)
        if recommendation.aged is not None:
            result["aged"] = _column(recommendation.aged)
        if recommendation.direction is not None:
            result["direction"] = recommendation.direction.value
        result["limit_grams"] = recommendation.limit_grams
    else:
        result["target"] = _forecast(context.forecast(rows))
        result["original"] = _forecast(
            context.manual(rows, packages, tuple(row.grams for row in rows)).forecast
        )
    return result


class HopConfirmationStaleError(ValueError):
    """The preview is expired or differs from the submitted plan."""


@dataclass
class HopConfirmation:
    """One exact result, scoped to the originating WS session."""

    id: str
    expires: float
    draft: HopPlanDraft
    result: HopCalculation
    session_current: Callable[[], bool]

    def __call__(self) -> None:
        """Expire a confirmation on disconnect, including queued saves."""
        self.expires = 0

    def is_current(self) -> bool:
        """Check the ticket lifetime and live session context."""
        return monotonic() < self.expires and self.session_current()

    def check(self, draft: HopPlanDraft) -> tuple[float, str, float | None]:
        """Verify the exact validated inputs before committing the forecast."""
        forecast = self.result["current"]
        if (
            not self.is_current()
            or draft != self.draft
            or forecast["status"] != "available"
        ):
            raise HopConfirmationStaleError
        return (
            forecast["ibu_42"],
            self.result["model"],
            self.result["target"].get("ibu_42"),
        )
