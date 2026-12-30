"""Refine a start-plan dose against the resolved pre-boil context."""

# ruff: noqa: TID252
from typing import TYPE_CHECKING

from ..domain.calculations._smph_model import BudgetExhausted, WorkBudget
from ..domain.calculations.hop_recommendation import (
    Dose,
    PlanningForecast,
    Refinement,
    forecast_hop_dose,
    refine_hop_doses,
)
from ..domain.calculations.hot_wort_profile import CoolingMethod, build_hot_profile
from ..domain.calculations.smph_forecast import ForecastUnavailable
from ..domain.calculations.smph_kinetics import prepare_hot_kinetics
from ..domain.calculations.smph_search import SearchUnavailable

if TYPE_CHECKING:
    from collections.abc import Callable

    from ..domain.calculations.hop_recommendation import Masses
    from ..domain.calculations.smph_forecast import HopPortion
    from ..domain.efsm.pre_boil_context import PreBoilContext


def refine_pre_boil_hops(
    context: PreBoilContext,
    accepted: tuple[HopPortion, ...],
    selected: tuple[bool, ...],
    current_grams: Masses,
    *,
    target_ibu_42: float | None,
    budget: int | WorkBudget = 100,
    kinetic_budget: int = 12_000,
    forecast_only: bool = False,
    checkpoint: Callable[[], None] | None = None,
) -> Refinement:
    """Build one profile from projected kettle inputs and compare both doses."""
    current_grams = tuple(
        grams if adjustable else row.grams
        for row, adjustable, grams in zip(
            accepted, selected, current_grams, strict=True
        )
    )
    volume = context.post_boil_volume.value
    sg = (
        context.smph_malt_sg
        if context.smph_malt_sg is not None
        else context.post_boil_density.value
    )
    ph = context.post_boil_ph.value
    minutes = context.boil_minutes
    loss = context.evaporation_l
    if (
        volume is None
        or sg is None
        or ph is None
        or minutes is None
        or loss is None
        or context.chiller is None
    ):
        missing = ForecastUnavailable.MISSING_INPUT
        return Refinement(Dose(current_grams, missing), reason=missing)

    if context.smph_extract_unavailable:
        missing = ForecastUnavailable.MISSING_INPUT
        return Refinement(Dose(current_grams, missing), reason=missing)

    cells = WorkBudget(kinetic_budget, checkpoint=checkpoint)
    try:
        cells.spend(len(accepted) + len(context.smph_boil_additions))
        profile = build_hot_profile(
            boil_minutes=minutes,
            post_boil_l=volume,
            evaporation_l_hour=loss * 60 / minutes if minutes > 0 else -1,
            boiling_c=context.boiling_c if context.boiling_c is not None else 100.0,
            method=CoolingMethod(context.chiller),
            boil_additions=context.smph_boil_additions,
            cooling_start_addition_l=context.smph_cooling_addition_l,
            dilute_malt=bool(context.smph_terminal_volumes),
            event_minutes=tuple(
                row.minute for row in accepted if row.minute is not None
            ),
        )
        kinetics = prepare_hot_kinetics(profile, budget=cells)
    except BudgetExhausted:
        return Refinement(
            Dose(current_grams, SearchUnavailable.BUDGET),
            reason=SearchUnavailable.BUDGET,
        )
    except ValueError, OverflowError:
        outside = ForecastUnavailable.OUTSIDE_MODEL
        return Refinement(Dose(current_grams, outside), reason=outside)

    has_control = (
        context.post_boil_volume.source == "balance"
        or context.post_boil_density.source == "balance"
        or context.post_boil_ph.source == "sample"
    )
    forecast = PlanningForecast(
        profile,
        kinetics,
        sg,
        refine_cells_per_minute=(128, 512),
        post_boil_ph=ph,
        volume_changes_l=context.smph_terminal_volumes,
    )
    if forecast_only:
        return Refinement(forecast_hop_dose(forecast, accepted, current_grams))
    return refine_hop_doses(
        forecast,
        accepted,
        selected,
        current_grams,
        target_ibu_42=target_ibu_42 if has_control else None,
        budget=budget,
        cell_budget=cells,
    )
