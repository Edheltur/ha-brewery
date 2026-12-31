"""Diagnose catalog recipes using the existing planning and report rules."""

from math import isfinite
from typing import TYPE_CHECKING, Literal

from custom_components.brewery.documents.process_registry import supports_start
from custom_components.brewery.domain.calculations.brew_context import (
    grain_preparation_issues,
)
from custom_components.brewery.domain.calculations.recipe_scaling import (
    RecipeScalingError,
    UnscalableIngredientError,
    scalable_ingredients,
    scaled_amount,
    scaling_basis,
)
from custom_components.brewery.domain.calculations.recipe_style import (
    BjcpFamily,
)
from custom_components.brewery.domain.calculations.water_volumes import (
    UnsupportedMashError,
    water_volume_defaults,
)
from custom_components.brewery.domain.efsm.addition_timing import (
    manual_additions,
    non_grain_phase_issues,
    process_boil_time,
    recipe_action_time_plan,
    requires_manual_timing,
)
from custom_components.brewery.domain.efsm.brew_report import (
    extract_phase,
    planned_efficiency,
    planned_liters,
    target_density,
)
from custom_components.brewery.domain.efsm.extract_yield import extract_potential_kg
from custom_components.brewery.domain.quantities import is_mass

if TYPE_CHECKING:
    from collections.abc import Iterable

    from custom_components.brewery.domain.calculations.recipe_composition import (
        RecipeComposition,
    )
    from custom_components.brewery.domain.calculations.recipe_style import StyleRange
    from custom_components.brewery.domain.calculations.water_volumes import (
        WaterVolumeDefaults,
    )
    from custom_components.brewery.domain.efsm.addition_timing import (
        PhaseReason,
        RecipeAddition,
    )
    from custom_components.brewery.models.generated.bjcp import Style
    from custom_components.brewery.models.generated.process import Process
    from custom_components.brewery.models.generated.recipe import Recipe
    from custom_components.brewery.models.generated.vendor.beerjson.recipe import (
        RecipeType,
    )
    from custom_components.brewery.models.generated.websocket import (
        DiagnosticPosition,
        DiagnosticRange,
        RecipeBjcpStyle,
        RecipeDiagnostic,
    )


def _water_issues(
    recipe: Recipe,
    saved_volumes: tuple[bool, bool] | None,
    original_volumes: WaterVolumeDefaults | ValueError | OverflowError | None,
) -> list[RecipeDiagnostic]:
    result: list[RecipeDiagnostic] = []
    try:
        if isinstance(original_volumes, (ValueError, OverflowError)):
            raise original_volumes
        mash, sparge, _ = original_volumes or water_volume_defaults(recipe)
    except UnsupportedMashError as error:
        result.append(
            {
                "code": "unsupported_mash",
                "severity": "error",
                "mash_type": str(error),
                "actions": ["plan" if saved_volumes is None else "start"],
            }
        )
    else:
        missing: list[Literal["mash", "sparge"]] = []
        if mash is None or not isfinite(mash) or mash < 0:
            missing.append("mash")
        if sparge is None or not isfinite(sparge) or sparge < 0:
            missing.append("sparge")
        try:
            scaling_basis(mash, sparge)
        except RecipeScalingError:
            scale_unavailable = True
        else:
            scale_unavailable = False
        if saved_volumes is not None:
            mash_saved, sparge_saved = saved_volumes
            missing = [
                volume
                for volume in missing
                if not (mash_saved if volume == "mash" else sparge_saved)
            ]
        if missing or scale_unavailable:
            result.append(
                {
                    "code": "water_volumes",
                    "severity": "info",
                    "missing_volumes": missing,
                    "scaling_unavailable": scale_unavailable,
                }
            )

    return result


def _ingredient_issues(recipe: Recipe) -> list[RecipeDiagnostic]:
    result: list[RecipeDiagnostic] = []
    invalid_grain: list[DiagnosticPosition] = [
        {
            "array": "fermentable_additions",
            "index": index,
            "name": item["name"],
            "amount": {
                "unit": item["amount"]["unit"],
                "value": item["amount"]["value"],
            },
        }
        for index, item, _ in grain_preparation_issues(recipe)
    ]
    if invalid_grain:
        result.append(
            {
                "code": "invalid_grain",
                "severity": "error",
                "actions": ["start"],
                "positions": invalid_grain,
            }
        )

    unscalable: list[DiagnosticPosition] = []
    for array, index, ingredient in scalable_ingredients(recipe):
        amount = ingredient.get("amount")
        if amount is None:
            continue
        try:
            scaled_amount(amount, 1, ingredient["name"])
        except UnscalableIngredientError:
            unscalable.append(
                {
                    "array": array,
                    "index": index,
                    "name": ingredient["name"],
                    "amount": {"unit": amount["unit"], "value": amount["value"]},
                }
            )
    if unscalable:
        result.append(
            {"code": "ingredient_scaling", "severity": "info", "positions": unscalable}
        )

    return result


def diagnostic_position(addition: RecipeAddition) -> DiagnosticPosition:
    """Preserve the identity and absolute dose of a recipe position."""
    array_name: Literal[
        "fermentable_additions", "hop_additions", "miscellaneous_additions"
    ]
    match addition.kind:
        case "malt" | "fermentable":
            array_name = "fermentable_additions"
        case "hop":
            array_name = "hop_additions"
        case "miscellaneous":
            array_name = "miscellaneous_additions"
    return {
        "array": array_name,
        "index": addition.index,
        "name": addition.name,
        "amount": {"unit": addition.amount["unit"], "value": addition.amount["value"]},
    }


def _manual_issues(
    additions: Iterable[tuple[RecipeAddition, PhaseReason | None]],
) -> list[RecipeDiagnostic]:
    groups: dict[PhaseReason | None, RecipeDiagnostic] = {}
    for addition, reason in additions:
        if addition.amount["value"] == 0:
            continue
        if reason not in groups:
            group: RecipeDiagnostic = {
                "code": "manual_operation",
                "severity": "warning",
                "positions": [],
            }
            if reason is not None:
                group["phase_reason"] = reason
            groups[reason] = group
        groups[reason]["positions"].append(diagnostic_position(addition))
    return list(groups.values())


def _addition_issues(
    beer: RecipeType, process: Process | None, mode: str | None
) -> list[RecipeDiagnostic]:
    if process is None:
        return (
            _manual_issues(non_grain_phase_issues(beer, mode))
            if mode in {"boil", "heat", "mix"} and mode is not None
            else []
        )
    boil_time = process_boil_time(process, beer)
    plan = recipe_action_time_plan(beer, process)
    reasons = {
        (row.addition.kind, row.addition.index): row.phase_reason
        for row in plan
        if row.addition is not None and row.phase_reason is not None
    }
    result = _manual_issues(
        (addition, reasons.get((addition.kind, addition.index)))
        for addition in manual_additions(beer, plan)
    )
    untimed = [
        diagnostic_position(row.addition)
        for row in plan
        if row.addition is not None
        and row.addition.amount["value"] != 0
        and requires_manual_timing(row, boil_time)
    ]
    if untimed:
        result.append(
            {"code": "manual_timing", "severity": "warning", "positions": untimed}
        )

    return result


def _extract_issues(
    beer: RecipeType, process: Process | None
) -> list[RecipeDiagnostic]:
    result: list[RecipeDiagnostic] = []
    potential_groups: dict[tuple[str, ...], RecipeDiagnostic] = {}
    volume_groups: dict[tuple[str, ...], RecipeDiagnostic] = {}
    stages = (
        {stage["name"] for stage in process["stages"]} if process is not None else set()
    )
    non_grain = "mixing" in stages or (
        not stages and beer["type"] in {"extract", "mead"}
    )
    planned = (
        {
            row.addition.index: row.stage
            for row in recipe_action_time_plan(beer, process)
            if row.addition is not None and row.addition.kind == "fermentable"
        }
        if process is not None and non_grain
        else {}
    )
    for index, ingredient in enumerate(beer["ingredients"]["fermentable_additions"]):
        timing = ingredient.get("timing", {})
        phase = extract_phase(timing)
        if phase == "outside":
            continue
        amount = ingredient["amount"]
        grain = ingredient["type"] == "grain"
        volume_grain = grain and not is_mass(amount) and amount["value"] != 0
        points: list[Literal["mash", "boil", "transfer", "final"]] = []
        if amount["value"] > 0 and extract_potential_kg(ingredient) is None:
            if non_grain:
                if "boil" in stages and planned.get(index) in {
                    "mixing",
                    "pre_boil",
                    "boil",
                }:
                    points.append("boil")
                points.append("final")
            elif stages or beer["type"] == "all grain":
                if phase == "mashing" or (
                    phase is None and (not grain or "use" not in timing)
                ):
                    points.append("mash")
                if phase != "cooling":
                    points.append("boil")
                points.append("transfer")
        if not volume_grain and not points:
            continue
        groups = volume_groups if volume_grain else potential_groups
        key = tuple(points)
        if key not in groups:
            groups[key] = {
                "code": "grain_volume" if volume_grain else "extract_potential",
                "severity": "warning" if volume_grain else "info",
                "positions": [],
                "extract_points": points,
            }
        groups[key]["positions"].append(
            {
                "array": "fermentable_additions",
                "index": index,
                "name": ingredient["name"],
                "amount": {"unit": amount["unit"], "value": amount["value"]},
            }
        )
    result.extend(volume_groups.values())
    result.extend(potential_groups.values())

    return result


def _combine_ingredient_issues(
    issues: list[RecipeDiagnostic], beer: RecipeType
) -> list[RecipeDiagnostic]:
    """Keep distinct remedies together when they concern the same dose."""
    combined: dict[tuple[object, ...], RecipeDiagnostic] = {}
    # Volume-based grain owns the preparation consequence and absorbs addition details.
    for group in sorted(issues, key=lambda group: group["code"] == "manual_operation"):
        if group["code"] not in {"invalid_grain", "grain_volume", "manual_operation"}:
            continue
        for position in group["positions"][:]:
            if position["array"] != "fermentable_additions":
                continue
            index = position["index"]
            amount = beer["ingredients"]["fermentable_additions"][index]["amount"]
            joined: RecipeDiagnostic = {**group, "positions": [position]}
            for other in issues:
                if position not in other.get("positions", []):
                    continue
                match group["code"], other["code"]:
                    case "invalid_grain", "ingredient_scaling" if amount["value"] < 0:
                        joined["dose_scaling_limited"] = True
                    case "grain_volume", "manual_operation" | "manual_timing":
                        joined["manual_addition"] = other["code"]
                        if "phase_reason" in other:
                            joined["phase_reason"] = other["phase_reason"]
                    case "manual_operation", "extract_potential" if not is_mass(amount):
                        joined["extract_points"] = other["extract_points"]
                    case _:
                        continue
                other["positions"].remove(position)
            if joined != {**group, "positions": [position]}:
                group["positions"].remove(position)
                key = (
                    joined["code"],
                    joined.get("dose_scaling_limited"),
                    joined.get("manual_addition"),
                    joined.get("phase_reason"),
                    tuple(joined.get("extract_points", [])),
                )
                if key in combined:
                    combined[key]["positions"].append(position)
                else:
                    combined[key] = joined
    return [group for group in issues if group["positions"]] + list(combined.values())


def recipe_diagnostics(
    recipe: Recipe,
    process: Process | None,
    composition: RecipeComposition | None = None,
    *,
    original: Recipe | None = None,
    mode: str | None = None,
    saved_volumes: tuple[bool, bool] | None = None,
    original_volumes: WaterVolumeDefaults | ValueError | OverflowError | None = None,
) -> list[RecipeDiagnostic]:
    """Describe limitations that can be determined before brewing."""
    beer = recipe["beerjson"]
    result = [
        *_water_issues(
            original if original is not None else recipe,
            saved_volumes,
            original_volumes,
        ),
        *_combine_ingredient_issues(
            [
                *_ingredient_issues(recipe),
                *_addition_issues(beer, process, mode),
                *(_extract_issues(beer, process) if beer["type"] != "soda" else []),
            ],
            beer,
        ),
    ]
    stages = (
        {stage["name"] for stage in process["stages"]} if process is not None else set()
    )
    if (
        process is not None
        and "boil" in stages
        and process_boil_time(process, beer) is None
    ):
        result.append({"code": "boil_time", "severity": "info"})
    if beer["type"] != "soda" and target_density(beer) is None:
        result.append({"code": "original_gravity", "severity": "info"})
    if planned_efficiency(beer) is None and "mashing" in stages:
        result.append({"code": "efficiency", "severity": "info"})
    try:
        report_unavailable = planned_liters(beer.get("batch_size")) is None
    except TypeError, ValueError:
        report_unavailable = True
    per_liter_unavailable = composition is not None and composition.invalid_batch_volume
    if report_unavailable or per_liter_unavailable:
        result.append(
            {
                "code": "batch_size",
                "severity": "info",
                "planned_volume_unavailable": report_unavailable,
                "per_liter_unavailable": per_liter_unavailable,
            }
        )
    unmatched = composition.invalid_grain.copy() if composition is not None else set()
    for group in result:
        if group["code"] not in {
            "grain_volume",
            "invalid_grain",
            "manual_operation",
            "manual_timing",
        }:
            continue
        indices = {
            position["index"]
            for position in group["positions"]
            if position["array"] == "fermentable_additions"
        }
        if indices & unmatched:
            group["grain_shares_unavailable"] = True
            unmatched -= indices
    if unmatched or (composition is not None and composition.invalid_grain_total):
        positions: list[DiagnosticPosition] = [
            {
                "array": "fermentable_additions",
                "index": index,
                "name": item["name"],
                "amount": {
                    "unit": item["amount"]["unit"],
                    "value": item["amount"]["value"],
                },
            }
            for index, item in enumerate(beer["ingredients"]["fermentable_additions"])
            if index in unmatched
        ]
        result.append(
            {"code": "grain_total", "severity": "info", "positions": positions}
        )
    recipe_type = beer.get("type")
    if (
        recipe_type is not None
        and recipe_type != "all grain"
        and not supports_start(recipe_type)
    ):
        result.append(
            {"code": "recipe_type", "severity": "warning", "recipe_type": recipe_type}
        )
    return sorted(
        result,
        key=lambda group: {"error": 0, "warning": 1, "info": 2}[group["severity"]],
    )


def project_bjcp_style(
    style: Style, edition: int, family: BjcpFamily
) -> RecipeBjcpStyle:
    """Expose the shared style identity and its factual names."""
    result: RecipeBjcpStyle = {
        "edition": edition,
        "code": style["code"],
        "name": style["name"],
    }
    if family == "mead":
        result["family"] = family
        if "name_ru" in style:
            result["name_ru"] = style["name_ru"]
    return result


def style_diagnostics(ranges: list[StyleRange]) -> list[RecipeDiagnostic]:
    """Describe deviations from the same intervals used for recipe targets."""
    deviations: list[DiagnosticRange] = [
        {
            "metric": interval.metric,
            "min": interval.minimum,
            "max": interval.maximum,
            "value": interval.value,
            "unit": interval.unit,
        }
        for interval in ranges
        if interval.outside
    ]
    return (
        [{"code": "bjcp", "severity": "warning", "ranges": deviations}]
        if deviations
        else []
    )
