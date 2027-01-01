"""Calculate transient SMPH planning results from a detached manual draft."""

# ruff: noqa: TID252
from dataclasses import dataclass, replace
from functools import cache
from math import isfinite
from typing import TYPE_CHECKING, cast

from ..documents.hop_plan import catalog_acid_ranges
from ..documents.hop_projection import effective_hops
from ..domain.calculations._smph_model import BudgetExhausted, WorkBudget
from ..domain.calculations.hop_aging import AcidChoices, Exposure, acid_choices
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
from ..domain.calculations.smph_range import (
    FixedHopPortion,
    IbuRange,
    RangeIncomplete,
    count_ibu_scenarios,
    forecast_ibu_range,
    nominal_range_rows,
)
from ..domain.density import gravity_sg
from ..domain.efsm.addition_timing import (
    boil_addition_remaining,
    duration_seconds,
    is_cooling_addition,
)
from ..domain.efsm.smph_sugar import (
    hot_malt_gravity,
    planned_hot_balance,
    planned_sugar,
)
from ..domain.quantities import Mass, Volume, is_mass

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from ..documents.batch_planning import HopPlanDraft
    from ..domain.calculations.hop_recommendation import (
        Column,
        Forecast,
        Masses,
        Recommendation,
    )
    from ..models.generated.hop_plan import HopPlanPackage, HopPlanRange
    from ..models.generated.recipe import Recipe
    from ..models.generated.vendor.beerjson.hop import HopAdditionType
    from ..models.generated.vendor.beerjson.recipe import RecipeType
    from ..models.generated.websocket import (
        HopCalculation,
        HopCalculationColumn,
        HopCalculationColumnStatus,
        HopCalculationForecast,
        HopCalculationMissingInput,
        HopDoseRecommendation,
        HopDoseRecommendationReason,
        HopScenarioRange,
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


def _forecast(value: Forecast | RangeIncomplete) -> HopCalculationForecast:
    if isinstance(value, BatchForecast):
        ibu = value.ibu_42
        if isfinite(ibu):
            return {"status": "available", "ibu_42": ibu}
        value = ForecastUnavailable.OUTSIDE_MODEL
    if value == RangeIncomplete.BUDGET:
        return {"status": "budget"}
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


def _recommendation(result: Recommendation, grams: Masses) -> HopDoseRecommendation:
    basis = result.preferred_basis
    column = (
        result.label if basis == "label" else result.aged if basis == "aged" else None
    )
    failure = (
        result.label
        if result.label is not None and not result.label.applicable
        else result.aged or result.label
    )
    reason = failure.reason.value if failure and failure.reason else None
    if basis is None or column is None:
        if reason is None:
            target = _forecast(result.target)
            reason = (
                "no_correction_group"
                if target["status"] == "available" and result.limit_grams is None
                else "unconfirmed"
                if target["status"] == "available"
                else target["status"]
            )
        return {
            "status": "unavailable",
            "reason": cast("HopDoseRecommendationReason", reason),
        }

    conditional = basis == "label" and result.direction is None
    actual = _forecast(column.dose.forecast)
    proposal: HopDoseRecommendation = {
        "status": (
            "unchanged"
            if grams == column.dose.grams
            else "conditional"
            if conditional
            else "at_limit"
            if column.improved_at_limit
            else "confirmed"
        ),
        "basis": basis,
        "grams": list(column.dose.grams),
    }
    if not conditional:
        proposal["actual_forecast"] = actual
    if basis == "label":
        proposal["label_forecast"] = _forecast(column.scenario_forecast)
    if conditional and reason is not None:
        proposal["reason"] = cast("HopDoseRecommendationReason", reason)
    if column.improved_at_limit:
        if proposal["status"] == "unchanged":
            proposal["at_limit"] = True
        expected = proposal.get("label_forecast", actual).get("ibu_42")
        target_ibu = _forecast(result.target).get("ibu_42")
        if expected is not None and target_ibu is not None:
            proposal["residual_ibu"] = expected - target_ibu
    return proposal


@dataclass(frozen=True)
class _RangePackage:
    aa0: float | None
    ba: AcidChoices
    loss: AcidChoices
    exposures: tuple[Exposure, ...]


def _range_package(snapshot: HopPlanPackage) -> _RangePackage:
    alpha = snapshot["passport"]["facts"].get("declared_aa_pct")
    pinned = snapshot.get("aging")
    exposures: tuple[Exposure, ...]
    if pinned is None:
        ba, loss = acid_choices(
            *catalog_acid_ranges(snapshot["passport"].get("catalog"))
        )
        exposures = ()
    else:
        ba = AcidChoices(
            pinned["ba"]["base"], tuple(pinned["ba"]["alternatives"]), None
        )
        loss = AcidChoices(
            pinned["loss"]["base"], tuple(pinned["loss"]["alternatives"]), None
        )
        exposures = tuple(
            Exposure(item["retail_c"], item["days"]) for item in pinned["exposures"]
        )
    return _RangePackage(
        alpha / 100 if alpha is not None else None, ba, loss, exposures
    )


def _range_result(value: IbuRange) -> HopScenarioRange:
    total = "?" if value.total is None else str(value.total)
    coverage = f"{value.covered}/{total}"
    result: HopScenarioRange = {"coverage": coverage}
    if value.minimum is not None and value.maximum is not None:
        result["bounds"] = {
            "lower_ibu": value.minimum,
            "upper_ibu": value.maximum,
            "coverage": coverage,
        }
    if value.incomplete is not None:
        result["reason"] = (
            "budget"
            if value.incomplete is RangeIncomplete.BUDGET
            else value.incomplete.value
        )
    return result


def _calculate_ranges(
    result: HopCalculation,
    context: PlanningForecast,
    rows: tuple[HopPortion, ...],
    chemistry: tuple[PackageChemistry, ...],
    grams: tuple[float | None, ...],
    comparison: HopCalculation | None,
    *,
    capture_current_range: Callable[[HopScenarioRange], None] | None,
    checkpoint: Callable[[], None] | None,
) -> None:
    plan = result["draft"]
    packages = {key: _range_package(value) for key, value in plan["packages"].items()}
    package_ids = tuple(row.get("package_id", "") for row in plan["additions"])
    budget = WorkBudget(_SEARCH_EVALUATIONS, checkpoint=checkpoint)

    original_grams = tuple(row.grams for row in rows)
    columns = comparison or result
    label, aged = columns.get("label"), columns.get("aged")
    sets = [(grams, False)]
    if capture_current_range is None:
        sets.append((original_grams, False))
        if label is not None:
            sets.append((tuple(label["grams"]), True))
        if aged is not None:
            sets.append((tuple(aged["grams"]), False))

    @cache
    def direct(portions: tuple[HopPortion, ...]) -> Forecast:
        budget.spend()
        return context.forecast(portions)

    def ordinary(masses: tuple[float | None, ...]) -> Forecast:
        return direct(
            tuple(
                package.portion(replace(row, grams=mass))
                for row, mass, package in zip(rows, masses, chemistry, strict=True)
            )
        )

    result["target"] = _forecast(direct(rows))
    result["current"] = _forecast(ordinary(grams))
    result["original"] = _forecast(ordinary(original_grams))

    @cache
    def prepare(
        masses: tuple[float | None, ...], as_labeled: bool
    ) -> tuple[tuple[FixedHopPortion, ...], Forecast | None]:
        fixed = tuple(
            FixedHopPortion(key, row.use, row.minute, mass, package.form)
            for key, row, mass, package in zip(
                package_ids, rows, masses, chemistry, strict=True
            )
            if mass != 0
        )
        nominal = nominal_range_rows(fixed, packages, as_labeled=as_labeled)
        return fixed, None if nominal is None else direct(nominal)

    for masses, as_labeled in sets:
        prepare(masses, as_labeled)

    @cache
    def evaluate(
        masses: tuple[float | None, ...], *, as_labeled: bool = False
    ) -> IbuRange:
        fixed, base = prepare(masses, as_labeled)
        return forecast_ibu_range(
            context.profile,
            context.kinetics,
            fixed,
            packages,
            og=context.og,
            volume_changes_l=context.volume_changes_l,
            budget=budget,
            as_labeled=as_labeled,
            prepaid_base=base,
        )

    current = evaluate(grams)
    if capture_current_range is not None:
        capture_current_range(_range_result(current))
        return
    original = current if original_grams == grams else evaluate(original_grams)
    result["scenario_ranges"] = {
        "current": _range_result(current),
        "original": _range_result(original),
    }
    if comparison is not None:
        if "direction" in comparison:
            result["direction"] = comparison["direction"]
        if (label := comparison.get("label")) is not None:
            result["label"] = label
            result["scenario_ranges"]["label"] = _range_result(
                evaluate(tuple(label["grams"]), as_labeled=True)
            )
        if (aged := comparison.get("aged")) is not None:
            result["aged"] = aged
            masses = tuple(aged["grams"])
            result["scenario_ranges"]["aged"] = _range_result(
                current if masses == grams else evaluate(masses)
            )


def _empty_ranges(
    result: HopCalculation,
    effective: Recipe,
    *,
    capture_current_range: Callable[[HopScenarioRange], None] | None,
) -> None:
    status = result["current"]["status"]
    if status == "available":
        return
    plan = result["draft"]
    packages = {key: _range_package(value) for key, value in plan["packages"].items()}
    keys = tuple(row.get("package_id", "") for row in plan["additions"])

    def empty(amounts: Sequence[HopAdditionType]) -> HopScenarioRange:
        total = count_ibu_scenarios(
            (
                key
                for key, hop in zip(keys, amounts, strict=True)
                if hop["amount"]["value"] > 0
            ),
            packages,
        )
        return {
            "coverage": f"0/{total if total is not None else '?'}",
            "reason": status,
        }

    current = empty(tuple(hop.addition for hop in effective_hops(effective, plan)))
    if capture_current_range is not None:
        capture_current_range(current)
        return
    result["scenario_ranges"] = {
        "current": current,
        "original": empty(
            effective["beerjson"]["ingredients"].get("hop_additions", [])
        ),
    }


def _preview_range_diagnostic(
    result: HopCalculation, effective: Recipe, search: bool
) -> HopCalculation:
    if not search and not result["draft"]["packages"]:
        _empty_ranges(result, effective, capture_current_range=None)
    return result


def _unavailable_calculation(
    result: HopCalculation,
    effective: Recipe,
    range_requested: bool,
    search: bool,
    *,
    capture_current_range: Callable[[HopScenarioRange], None] | None,
) -> HopCalculation:
    if range_requested:
        _empty_ranges(result, effective, capture_current_range=capture_current_range)
    elif search:
        result["recommendation"] = {
            "status": "unavailable",
            "reason": cast("HopDoseRecommendationReason", result["target"]["status"]),
        }
    return result


def calculate_hop_draft(
    draft: HopPlanDraft,
    search: bool,
    *,
    range_requested: bool = False,
    comparison: HopCalculation | None = None,
    capture_current_range: Callable[[HopScenarioRange], None] | None = None,
    checkpoint: Callable[[], None] | None = None,
) -> HopCalculation:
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
    if recipe["type"] == "extract":
        result["target"] = result["current"] = result["original"] = {
            "status": "outside_model"
        }
        return _unavailable_calculation(
            result,
            effective,
            range_requested,
            search,
            capture_current_range=capture_current_range,
        )
    boil = recipe.get("boil")
    gravity = recipe.get("original_gravity")
    chiller = plan["basis"]["conditions"].get("chiller_type")
    og = gravity_sg(gravity["value"], gravity["unit"]) if gravity is not None else None
    pre = boil.get("pre_boil_size") if boil is not None else None
    minutes = duration_seconds(boil["boil_time"]) / 60 if boil is not None else 0
    sugar = planned_sugar(recipe, minutes)
    extract_contribution = sugar is None
    if (
        og is None
        or boil is None
        or pre is None
        or chiller in (None, "none")
        or sugar is None
    ):
        missing: tuple[tuple[HopCalculationMissingInput, bool], ...] = (
            ("original_gravity", og is None),
            ("boil", boil is None),
            ("pre_boil_volume", pre is None),
            ("chiller", chiller in (None, "none")),
            ("extract_contribution", extract_contribution),
        )
        result["missing_inputs"] = [reason for reason, absent in missing if absent]
        return _unavailable_calculation(
            result,
            effective,
            range_requested,
            search,
            capture_current_range=capture_current_range,
        )
    if sugar.cooling.liters and chiller in ("plate", "counterflow"):
        result["missing_inputs"] = ["cooling_sugar_distribution"]
        return _unavailable_calculation(
            result,
            effective,
            range_requested,
            search,
            capture_current_range=capture_current_range,
        )
    kettle_l = planned_post_boil_l(
        recipe["batch_size"],
        plan["basis"]["conditions"].get("expected_kettle_residual_volume"),
    )
    volume, evaporation = planned_hot_balance(
        Volume(pre).magnitude_in("l"), kettle_l, sugar
    )
    malt_sg = hot_malt_gravity(volume, og, sugar)
    if malt_sg is None or evaporation is None:
        result["missing_inputs"] = ["extract_contribution"]
        return _unavailable_calculation(
            result,
            effective,
            range_requested,
            search,
            capture_current_range=capture_current_range,
        )
    terminal = sugar.terminal_volumes
    rows = tuple(
        _recipe_portion(recipe, row, minutes)
        for row in recipe["ingredients"].get("hop_additions", [])
    )
    if any(row.use != HopUse.BOIL for row in rows):
        result["target"] = result["current"] = result["original"] = {
            "status": "unsupported_addition"
        }
        return _unavailable_calculation(
            result,
            effective,
            range_requested,
            search,
            capture_current_range=capture_current_range,
        )
    additions = plan["additions"]
    grams = tuple(
        Mass(amount).magnitude_in("g") if is_mass(amount) else None
        for hop in effective_hops(effective, plan)
        for amount in (hop.addition["amount"],)
    )
    packages = tuple(
        _chemistry(plan["packages"].get(row.get("package_id", ""))) for row in additions
    )
    budget = WorkBudget(_KINETIC_WORK, checkpoint=checkpoint)
    try:
        # Count input boundaries before building the profile or its integrations.
        budget.spend(len(rows) + len(sugar.boil_additions))
        profile = build_hot_profile(
            boil_minutes=minutes,
            post_boil_l=volume,
            evaporation_l_hour=evaporation * 60 / minutes if minutes > 0 else -1,
            method=CoolingMethod(chiller),
            event_minutes=tuple(row.minute for row in rows if row.minute is not None),
            boil_additions=sugar.boil_additions,
            cooling_start_addition_l=sugar.cooling.liters,
            dilute_malt=bool(terminal),
        )
        kinetics = prepare_hot_kinetics(profile, budget=budget)
    except BudgetExhausted:
        result["target"] = result["current"] = result["original"] = {"status": "budget"}
        return _unavailable_calculation(
            result,
            effective,
            range_requested,
            search,
            capture_current_range=capture_current_range,
        )
    except ValueError, ProfileUnavailable, OverflowError:
        result["target"] = result["current"] = result["original"] = {
            "status": "outside_model"
        }
        return _unavailable_calculation(
            result,
            effective,
            range_requested,
            search,
            capture_current_range=capture_current_range,
        )
    result["post_boil_l"] = volume
    result["evaporation_l"] = evaporation
    if terminal or sugar.boil_additions or sugar.boil_extract_kg:
        result["dry_sugar_basis"] = True
    context = PlanningForecast(
        profile,
        kinetics,
        malt_sg,
        volume_changes_l=terminal,
        refine_cells_per_minute=(128, 512),
    )
    if range_requested:
        _calculate_ranges(
            result,
            context,
            rows,
            packages,
            grams,
            comparison,
            capture_current_range=capture_current_range,
            checkpoint=checkpoint,
        )
        return result
    original_grams = tuple(row.grams for row in rows)
    if search:
        recommendation = recommend_hop_doses(
            context,
            rows,
            packages,
            budget=WorkBudget(_SEARCH_EVALUATIONS),
            cell_budget=budget,
            selected=tuple(row["in_correction_group"] for row in additions),
            draft_grams=grams,
        )
        result["recommendation"] = _recommendation(recommendation, grams)
        result["target"] = _forecast(recommendation.target)
        original_forecast = recommendation.original.forecast
        if recommendation.label is not None:
            result["label"] = _column(recommendation.label)
        if recommendation.aged is not None:
            result["aged"] = _column(recommendation.aged)
        if recommendation.direction is not None:
            result["direction"] = recommendation.direction.value
        result["limit_grams"] = recommendation.limit_grams
    else:
        result["target"] = _forecast(context.forecast(rows))
        original_forecast = context.manual(rows, packages, original_grams).forecast
    current = (
        original_forecast
        if grams == original_grams
        else context.manual(rows, packages, grams).forecast
    )
    result["original"] = _forecast(original_forecast)
    result["current"] = _forecast(current)
    return _preview_range_diagnostic(result, effective, search)


class HopConfirmationStaleError(ValueError):
    """The preview is no longer current or differs from the submitted plan."""


@dataclass
class HopConfirmation:
    """One exact result, scoped to the originating WS session."""

    id: str
    draft: HopPlanDraft
    result: HopCalculation
    session_current: Callable[[], bool]
    active: bool = True
    is_preview: bool = False
    ready_range: tuple[str, HopScenarioRange] | None = None
    selected_range: HopScenarioRange | None = None

    def __call__(self) -> None:
        """Invalidate a confirmation on disconnect, including queued saves."""
        self.active = False

    def is_current(self) -> bool:
        """Check the ticket against the live session context."""
        return self.active and self.session_current()

    def check(
        self, draft: HopPlanDraft
    ) -> tuple[float, str, float | None, HopPlanRange | None] | None:
        """Verify the exact draft, even if it has no forecast to commit."""
        if not self.is_current() or draft != self.draft:
            raise HopConfirmationStaleError
        forecast = self.result["current"]
        if forecast["status"] != "available":
            return None
        scenario_ranges = self.result.get("scenario_ranges")
        accepted_range: HopPlanRange | None = None
        current = self.selected_range
        if current is None and scenario_ranges is not None:
            current = scenario_ranges["current"]
        if current is not None:
            accepted_range = {"coverage": current["coverage"]}
            if (bounds := current.get("bounds")) is not None:
                accepted_range["lower_ibu"] = bounds["lower_ibu"]
                accepted_range["upper_ibu"] = bounds["upper_ibu"]
            if "reason" in current:
                accepted_range["reason"] = current["reason"]
        return (
            forecast["ibu_42"],
            self.result["model"],
            self.result["target"].get("ibu_42"),
            accepted_range,
        )
