"""Build and validate a BeerJSON copy of a recipe or a batch."""

# ruff: noqa: TID252
from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from math import floor, fsum
from sys import float_info
from typing import TYPE_CHECKING, TypeGuard

from ..domain.calculations.mineralization import REQUIRED_WATER_IONS
from ..domain.calculations.water_volumes import soda_juice_l, soda_recipe_water_l
from ..domain.efsm.addition_timing import duration_seconds, is_cooling_addition
from ..domain.efsm.brew_report import calculate_brew_report
from ..domain.efsm.journal import restore_stage
from ..domain.efsm.non_grain import is_non_grain
from ..domain.quantities import Mass, Volume, is_mass
from ..domain.tempered_volumes import REFERENCE_TEMPERATURE_C, TemperedVolume
from .actual_smph_context import Issue
from .export_water import (
    ingredient_key,
    is_replaced_preparation_salt,
    project_non_grain_water,
    project_water,
    water_addition,
)
from .factual_ibu import factual_input_basis
from .hop_projection import effective_hops, effective_plan, same_variety
from .process_registry import select_process, supports_planned_cooling
from .recipe_water import recipe_targets_mg_l
from .soda import soda_mixture, soda_water

if TYPE_CHECKING:
    from ..domain.efsm.brew_report import BrewReport, StageDuration
    from ..models.generated.batch import (
        Batch,
        CalculatedProfilesMgL,
        ProcessClarification,
        WaterPlan,
    )
    from ..models.generated.brew import IngredientAdded
    from ..models.generated.hop_plan import HopPlan
    from ..models.generated.ions import Ions
    from ..models.generated.recipe import (
        BoilStepType,
        MiscellaneousAdditionType,
        Recipe,
        RecipeType,
        TargetIons,
    )
    from ..models.generated.vendor.beerjson.beer import BeerJsonDocument
    from ..models.generated.vendor.beerjson.measureable_units import (
        MassType,
        VolumeType,
    )
    from ..models.generated.vendor.beerjson.timing import TimingType
    from .schema_loader import DocumentLoader


@dataclass(frozen=True, slots=True)
class RecipeExport:
    """Validated interchange document and the matching local recipe targets."""

    document: BeerJsonDocument
    target_ions: TargetIons | None
    completed_brew: bool


def export_recipe(recipe: Recipe, *, loader: DocumentLoader) -> RecipeExport:
    """Export a catalog recipe with its current local water targets."""
    return _export(recipe, None, None, None, loader)


def is_completed_brew(batch: Batch) -> bool:
    """Whether the brew has reached its completed stage."""
    brew = batch["brew"]
    return "recipe" in brew and restore_stage(brew).stage == "completed"


def export_batch(
    batch: Batch,
    effective_recipe: Recipe | None,
    *,
    profiles: CalculatedProfilesMgL | None,
    planned_hops: HopPlan | None = None,
    recipe_revision: int | None = None,
    observed_at: datetime,
    loader: DocumentLoader,
) -> RecipeExport:
    """Export resolved planning inputs or the started brew's pinned recipe.

    Before start, pass the effective recipe and profiles derived from the same
    batch and catalog snapshot. Started brews use their pinned recipe and plan.
    """
    brew = batch["brew"]
    report = None
    if "recipe" in brew:
        effective_recipe = brew["recipe"]
        planned_hops = effective_plan(batch, effective_recipe)
        profiles = batch.get("water_plan", {}).get("calculated_profiles_mg_l")
        if is_completed_brew(batch):
            report = calculate_brew_report(batch, brew, observed_at)
    if effective_recipe is None:
        raise ValueError("A planned batch requires its effective recipe")
    return _export(
        effective_recipe, batch, profiles, report, loader, planned_hops, recipe_revision
    )


def _export(
    source: Recipe,
    batch: Batch | None,
    profiles: CalculatedProfilesMgL | None,
    report: BrewReport | None,
    loader: DocumentLoader,
    planned_hops: HopPlan | None = None,
    recipe_revision: int | None = None,
) -> RecipeExport:
    recipe = deepcopy(source["beerjson"])
    origin = (
        "catalog recipe"
        if batch is None
        else ("completed brew" if report else "batch plan")
    )
    notes = [f"HA Brewery — {origin}"]
    plan = batch.get("water_plan") if batch is not None else None
    if plan is None and report is not None:
        plan = {}
    non_grain = False
    if batch is not None:
        brew = batch["brew"]
        non_grain = (
            is_non_grain(brew) if "recipe" in brew else recipe["type"] == "extract"
        )
    targets = recipe_targets_mg_l(source)
    if recipe["type"] == "soda":
        return _export_soda(recipe, targets, plan, notes, loader, batch, report)
    volumes = report.volumes if report is not None else None
    if non_grain:
        targets, replaced = project_non_grain_water(
            recipe, targets, plan, profiles, volumes, notes
        )
    else:
        targets, replaced = project_water(
            recipe, targets, plan, profiles, volumes, notes
        )
    if batch is not None:
        _apply_batch_conditions(
            recipe, source, batch, non_grain, recipe_revision, loader, notes
        )
    if report is not None:
        _apply_report(recipe, report, notes, non_grain=non_grain)
    if batch is not None:
        _apply_hops(recipe, source, planned_hops, report, notes)
        if non_grain:
            notes.append(
                "IBU: author estimate retained. SMPH is not applicable to extract."
                if "ibu_estimate" in recipe
                else "IBU: source recipe has no estimate. SMPH is not applicable to extract."
            )
        else:
            _apply_ibu(recipe, batch, planned_hops, notes, completed=report is not None)
    ingredients = recipe["ingredients"]
    if replaced and "miscellaneous_additions" in ingredients:
        potassium_replaced = all(
            "potassium" in water for water in ingredients["water_additions"]
        )
        ingredients["miscellaneous_additions"] = [
            addition
            for addition in ingredients["miscellaneous_additions"]
            if not (
                addition["type"] == "water agent"
                and is_replaced_preparation_salt(
                    addition["name"], potassium_replaced=potassium_replaced
                )
            )
        ]
    return _finish_export(recipe, targets, notes, loader, report is not None)


def _export_soda(
    recipe: RecipeType,
    targets: Ions,
    plan: WaterPlan | None,
    notes: list[str],
    loader: DocumentLoader,
    batch: Batch | None,
    report: BrewReport | None,
) -> RecipeExport:
    """Export water or juice charges without session-derived targets."""
    schorle = bool(recipe["ingredients"]["fermentable_additions"])
    if schorle and batch is not None:
        water_l = soda_recipe_water_l(recipe)
        if plan is not None and (water := plan.get("mash_water_volume")) is not None:
            water_l = TemperedVolume(water).liters_at(REFERENCE_TEMPERATURE_C)
        if report is not None and "recipe" in (brew := batch["brew"]):
            _apply_additions(recipe, report, None, notes, non_grain=True)
            if (mixture := soda_mixture(brew)) is not None:
                mixture_volume = mixture.to_dict()["volume"]
                notes.append(
                    f"Finished mixture at 20 °C: {mixture_volume['value']} {mixture_volume['unit']}."
                )
            else:
                notes.append(
                    "Finished mixture at 20 °C was not measured; nominal volume retained."
                )
        recipe["batch_size"] = {"unit": "l", "value": water_l + soda_juice_l(recipe)}
        if additions := recipe["ingredients"].get("water_additions"):
            additions[0]["amount"] = {"unit": "l", "value": water_l}
    elif not schorle and batch is not None and report is not None:
        brew = batch["brew"]
        if "recipe" in brew and (reading := soda_water(brew)) is not None:
            measured = reading.to_dict()
            recipe["batch_size"] = measured["volume"]
            temperature = measured["temperature"]
            notes.append(
                f"Prepared water measured at {temperature['value']:g} {temperature['unit']}."
            )
        else:
            notes.append("Prepared-water volume and temperature were not measured.")
    if all(ion in targets for ion in REQUIRED_WATER_IONS):
        additions = recipe["ingredients"].get("water_additions", [])
        original = additions[0] if additions else None
        profile = water_addition(
            original["name"] if original else "Mineral water profile",
            targets,
            None if schorle and batch is None else soda_recipe_water_l(recipe),
        )
        recipe["ingredients"]["water_additions"] = [
            {**original, **profile} if original is not None else profile
        ]
        notes.append("Mineral profile calculated from the recipe targets.")
    if plan is not None and plan.get("salt_additions"):
        notes.append(
            "Water profile records recipe targets. Imported water agents are reference values."
        )
        for name, salt_doses in sorted(plan["salt_additions"].items()):
            if (dose := salt_doses.get("mash")) is not None and dose["value"] > 0:
                notes.append(
                    f"Accepted preparation dose: {name}, {dose['value']:g} {dose['unit']}."
                )
    return _finish_export(recipe, targets, notes, loader, report is not None)


def _finish_export(
    recipe: RecipeType,
    targets: Ions,
    notes: list[str],
    loader: DocumentLoader,
    completed: bool,
) -> RecipeExport:
    original = recipe.get("notes")
    block = "\n".join(notes)
    recipe["notes"] = f"{original}\n\n{block}" if original else block
    validated = loader.beerjson_payload(
        {"beerjson": {"version": 3.0, "recipes": [recipe]}}
    )
    validated["beerjson"]["version"] = 3.0
    return RecipeExport(
        validated,
        {"unit": "mg/l", "values": targets} if targets else None,
        completed,
    )


def _apply_batch_conditions(
    recipe: RecipeType,
    source: Recipe,
    batch: Batch,
    non_grain: bool,
    revision: int | None,
    loader: DocumentLoader,
    notes: list[str],
) -> None:
    clarifications = batch.get("clarifications", {})
    process = clarifications.get("process")
    brew = batch["brew"]
    cooling = True
    if non_grain:
        if "recipe" in brew:
            cooling = any(
                stage["name"] == "cooling" for stage in brew["process"]["stages"]
            )
        elif revision is not None:
            selection = select_process(loader, source, revision, process).selection
            cooling = supports_planned_cooling(selection)
            if (
                selection["status"] != "ready"
                or process is None
                or process["recipe_revision"] != revision
                or process["recipe_id"] != source["id"]
            ):
                process = None
        else:
            cooling = False
            process = None
        _apply_process_plan(recipe, process, notes)
    chiller = clarifications.get("chiller_type")
    if cooling and chiller is not None:
        notes.append(f"Chiller: {chiller}.")
        _apply_chilling_type(recipe, chiller)
    if cooling and "use_prechiller" in clarifications:
        notes.append(
            f"Prechiller: {'yes' if clarifications['use_prechiller'] else 'no'}."
        )
    if "grain_conditioning" in clarifications:
        conditioning = clarifications["grain_conditioning"]
        notes.append(
            f"Grain conditioning: {conditioning['value']:g} {conditioning['unit']}."
        )


def _apply_process_plan(
    recipe: RecipeType, process: ProcessClarification | None, notes: list[str]
) -> None:
    if process is None:
        return
    mode = process["mode"]
    notes.append(f"Saved batch preparation mode: {mode}.")
    authored = recipe.get("boil")
    author_boil = (
        mode == "boil"
        and authored is not None
        and duration_seconds(authored["boil_time"]) > 0
    )
    if not author_boil and (duration := process.get("duration_seconds")) is not None:
        notes.append(f"Planned {mode} duration: {duration:g} s.")
        if mode == "boil":
            if (boil := recipe.get("boil")) is None:
                recipe["boil"] = {"boil_time": {"unit": "sec", "value": duration}}
            elif duration_seconds(boil["boil_time"]) <= 0:
                boil["boil_time"] = {"unit": "sec", "value": duration}
    if mode == "heat" and (temperature := process.get("temperature_c")) is not None:
        notes.append(f"Planned heat temperature: {temperature:g} °C.")


def _apply_ibu(
    recipe: RecipeType,
    batch: Batch,
    plan: HopPlan | None,
    notes: list[str],
    *,
    completed: bool,
) -> None:
    brew = batch["brew"]
    if completed and "recipe" in brew:
        stored = batch.get("factual_ibu")
        reason = "no saved factual forecast"
        if stored is not None:
            notes.append(
                f"SMPH from recorded brew facts ({stored['model_version']}, "
                f"day {stored['age_days']}): {stored['status']}."
            )
            if stored["input_basis"] != factual_input_basis(batch, brew):
                reason = "saved factual forecast is stale"
            else:
                value = stored.get("ibu_42")
                if stored["status"] == "complete" and _exportable_ibu(value):
                    _set_smph_ibu(recipe, value, notes)
                    for name in ("volume", "gravity", "ph", "evaporation"):
                        reading = stored["inputs"][name]
                        source = reading["source"] or "unavailable"
                        issue = f" ({reading['issue']})" if reading["issue"] else ""
                        notes.append(f"SMPH {name} input: {source}{issue}.")
                    for hop in stored["contributions"]:
                        notes.append(
                            f"Hop #{hop['index'] + 1} aging as of {hop['evaluated_on']}: "
                            f"declared AA {hop['aa_pct']:g}%, estimated remaining AA "
                            f"{hop['remaining_aa_pct']:g}%."
                        )
                    _note_plan_aging(
                        plan,
                        notes,
                        contribution_indices={
                            hop["index"] for hop in stored["contributions"]
                        },
                    )
                    return
                reason = stored.get("reason", stored["status"])
                if stored["status"] == "complete":
                    reason = "invalid saved IBU"
                if issues := stored.get("issues"):
                    reason += f" ({', '.join(issues)})"
                    if Issue.HOP_USE in issues:
                        notes.append(
                            "SMPH covers supported boil additions. Hop additions during "
                            "cooling and other unsupported uses are outside the model."
                        )
    elif plan is not None:
        forecast = plan.get("forecast")
        if forecast is not None and _exportable_ibu(value := forecast["baseline_ibu"]):
            origin = (
                "accepted brew-day hop correction"
                if "hop_correction" in batch
                else "accepted hop plan"
            )
            notes.append(
                f"SMPH from the {origin} ({forecast['model_version']}, day 42)."
            )
            _set_smph_ibu(recipe, value, notes)
            _note_plan_aging(plan, notes)
            return
        reason = plan.get("unavailable_reason", "invalid accepted IBU")
    else:
        reason = (
            "saved hop plan is not current or was not pinned"
            if "hop_plan" in batch
            else "no accepted hop plan"
        )

    fallback = (
        "IBU estimate retained from the recipe author."
        if "ibu_estimate" in recipe
        else "The source recipe has no IBU estimate."
    )
    notes.append(f"SMPH export unavailable: {reason}. {fallback}")


def _exportable_ibu(value: float | None) -> TypeGuard[float]:
    return value is not None and 0 <= value <= float_info.max


def _set_smph_ibu(recipe: RecipeType, value: float, notes: list[str]) -> None:
    recipe["ibu_estimate"] = {
        "method": "Other",
        "value": {"value": value, "unit": "IBUs"},
    }
    notes.append(
        "Baseline model estimate at 42 days after yeast pitching, assuming "
        "room-temperature beer storage. Hop aging depends on the pinned package "
        "storage assumptions."
    )


def _note_plan_aging(
    plan: HopPlan | None,
    notes: list[str],
    *,
    contribution_indices: set[int] | None = None,
) -> None:
    if plan is None:
        return
    context = "Planned hop" if contribution_indices is None else "Modeled hop"
    for item in plan["additions"]:
        index = item["recipe_addition_index"]
        if contribution_indices is not None and index not in contribution_indices:
            continue
        if (package_id := item.get("package_id")) is None:
            continue
        package = plan["packages"][package_id]
        label = (
            f"{context} #{index + 1} {item['variety']}, pinned "
            f"package {package_id}, aging {package['aging_version']} "
            f"as of {package['evaluated_on']}"
        )
        if (aging := package.get("aging")) is None:
            notes.append(f"{label}: unavailable ({package['unavailable_reason']}).")
        else:
            notes.append(
                f"{label}: AA retention factor {aging['factor']:g}, "
                f"date basis {aging['start_source']}."
            )
        if "form" not in package["passport"]["facts"]:
            notes.append(
                f"{context} #{index + 1}: package form unknown. SMPH assumes pellets."
            )


def _boil_remaining(boil: StageDuration, instant: str) -> int | None:
    start = datetime.fromisoformat(boil.entered_at)
    elapsed = (datetime.fromisoformat(instant.upper()) - start).total_seconds()
    if 0 <= elapsed <= boil.elapsed_seconds:
        return floor(boil.elapsed_seconds - elapsed)
    return None


def _apply_report(
    recipe: RecipeType, report: BrewReport, notes: list[str], *, non_grain: bool
) -> None:
    volumes, extract = report.volumes, report.extract
    transferred = volumes.transferred_l
    if non_grain:
        if volumes.final_output_l is not None:
            recipe["batch_size"] = {"unit": "l", "value": volumes.final_output_l}
            notes.append(
                f"Recorded final fermenter output at 20 °C: {volumes.final_output_l:g} L."
            )
        else:
            notes.append(
                f"Final fermenter output unavailable ({volumes.final_output_issue}); "
                "planned batch size retained."
            )
    elif transferred is not None:
        recipe["batch_size"] = {"unit": "l", "value": transferred}
    final = extract.fermenters_estimate
    if final.density is not None:
        recipe["original_gravity"] = {"unit": "sg", "value": final.density.sg}
        notes.append(
            "Fermenter OG estimated from comparable pre-fermentation measurements."
            if non_grain
            else "Fermenter OG estimated from the comparable transfer sample."
        )
    else:
        notes.append(
            "Comparable fermenter gravity unavailable. Original gravity retained if present as an unmeasured recipe target."
        )
    if not non_grain and extract.boil_start.efficiency_pct is not None:
        recipe["efficiency"]["mash"] = {
            "unit": "%",
            "value": extract.boil_start.efficiency_pct,
        }
    if not non_grain and transferred and final.efficiency_pct is not None:
        if final.potential_kg == extract.boil_start.potential_kg:
            recipe["efficiency"]["brewhouse"] = {
                "unit": "%",
                "value": final.efficiency_pct,
            }
        else:
            notes.append(
                "Brewhouse efficiency retained from the recipe; the extract potential "
                "at transfer is not comparable to the pre-boil potential."
            )
    boil = next(
        (stage for stage in report.stages if stage.stage == "boil" and stage.finished),
        None,
    )
    if boil is not None and (not non_grain or boil.elapsed_seconds >= 1):
        recipe.setdefault("boil", {"boil_time": {"unit": "sec", "value": 0}})
        recipe["boil"]["boil_time"] = {
            "unit": "sec",
            "value": floor(boil.elapsed_seconds),
        }
    if "boil" in recipe and volumes.boil_start_l is not None:
        recipe["boil"]["pre_boil_size"] = {"unit": "l", "value": volumes.boil_start_l}

    boil_steps = recipe.get("boil", {}).get("boil_steps", [])
    step = _matching_boil_step(boil_steps)
    _apply_boil_gravity(step, report, notes)
    # Stage-level pH has no step checkpoint in the current journal.
    for point in report.ph:
        notes.append(f"Recorded {point.stage} pH: {point.ph:g}.")

    unambiguous_boil = not boil_steps or step is not None
    _apply_additions(
        recipe, report, boil if unambiguous_boil else None, notes, non_grain=non_grain
    )
    for label, value, unit in (
        (
            "Pre-boil volume before heating"
            if report.start_before_heating
            else "Boil start volume",
            volumes.boil_start_l,
            "L",
        ),
        ("Boil end volume", volumes.boil_end_l, "L"),
        (
            "Boil top-up water with unknown mineral composition",
            volumes.boil_top_up_l,
            "L",
        ),
        ("Volume transferred", transferred, "L"),
        ("Transfer residual", volumes.residual_l, "L"),
        ("Evaporation balance", volumes.evaporation_balance_l, "L"),
        ("Kettle efficiency", extract.boil_end.efficiency_pct, "%"),
    ):
        notes.append(
            f"{label}: {value:g} {unit}."
            if value is not None
            else f"{label}: unavailable."
        )
    conditions = sorted(
        {(fact["power_w"], fact["lid_open"]) for fact in report.boil_conditions}
    )
    for power, open_lid in conditions:
        notes.append(
            f"Recorded boil mode: {power:g} W, lid {'open' if open_lid else 'closed'}."
        )
    for group in report.wcf:
        notes.append(
            f"Wort correction factor: mean {group.average:g}, range {group.minimum:g}–{group.maximum:g} ({group.count} pairs)."
        )


def _matching_boil_step(steps: list[BoilStepType]) -> BoilStepType | None:
    candidates = [step for step in steps if "chilling_type" not in step]
    if len(candidates) == 1 and ingredient_key(candidates[0]["name"]) in {
        "boil",
        "boiling",
        "кип",
        "кипячение",
    }:
        return candidates[0]
    return None


def _apply_boil_gravity(
    step: BoilStepType | None,
    report: BrewReport,
    notes: list[str],
) -> None:
    start = report.extract.boil_start.density
    end = report.extract.boil_end.density
    if report.start_before_heating and start is not None:
        notes.append(f"Recorded pre-boil gravity before heating: {start.sg:g} SG.")
        start = None
    if step is not None and start is None and "start_gravity" in step:
        notes.append(
            "Boil step start gravity retained from the recipe without a comparable measurement."
        )
    if step is None:
        if start is not None:
            notes.append(f"Recorded boil start gravity: {start.sg:g} SG.")
        if end is not None:
            notes.append(f"Recorded boil end gravity: {end.sg:g} SG.")
        return
    if start is not None:
        step["start_gravity"] = {"unit": "sg", "value": start.sg}
    if end is not None:
        step["end_gravity"] = {"unit": "sg", "value": end.sg}


def _apply_chilling_type(recipe: RecipeType, chiller: str) -> None:
    steps = recipe.get("boil", {}).get("boil_steps", [])
    chill_steps = [step for step in steps if "chilling_type" in step]
    if len(chill_steps) != 1:
        return
    if chiller == "immersion":
        chill_steps[0]["chilling_type"] = "batch"
    elif chiller in {"counterflow", "plate"}:
        chill_steps[0]["chilling_type"] = "inline"


_ACIDS = {
    "citric_acid": "Citric acid",
    "lactic_acid_80_percent": "Lactic acid 80%",
}
_ACID_NAMES = frozenset(
    {
        "citric_acid",
        "lactic_acid",
        "lactic_acid_80%",
        "lactic_acid_80_%",
        "lactic_acid_80_percent",
        "lactic_acid_(80%)",
        "молочная_кислота_(80%)",
        "лимонная_кислота",
        "молочная_кислота",
        "молочная_кислота_80%",
        "молочная_кислота_80_%",
    }
)


def _apply_additions(
    recipe: RecipeType,
    report: BrewReport,
    boil: StageDuration | None,
    notes: list[str],
    *,
    non_grain: bool,
) -> None:
    ingredients = recipe["ingredients"]
    misc = ingredients.get("miscellaneous_additions", [])
    replaced: set[int] = set()
    actual_acids: list[MiscellaneousAdditionType] = []
    acid_positions = {
        index
        for index, item in enumerate(misc)
        if item["type"] == "water agent" and ingredient_key(item["name"]) in _ACID_NAMES
    }
    confirmed_extract = {
        fact["recipe_addition_index"]
        for fact in report.additions
        if fact["ingredient_kind"] == "fermentable"
    }
    for index, ingredient in enumerate(ingredients["fermentable_additions"]):
        if (
            ingredient["type"] != "grain"
            and index not in confirmed_extract
            and ingredient.get("timing", {}).get("use")
            not in {"add_to_fermentation", "add_to_package"}
        ):
            notes.append(
                f"{ingredient['name']} (fermentable #{index + 1}): no recorded addition; original plan retained."
            )
    dose_groups = _non_grain_dose_groups(report) if non_grain else {}
    ambiguous = False
    for fact in report.additions:
        if fact["ingredient_kind"] == "hop":
            continue
        timing: TimingType = {}
        if fact["stage"] == "boil" and boil is not None:
            remaining = _boil_remaining(boil, fact["occurred_at"])
            if remaining is not None:
                timing = {
                    "use": "add_to_boil",
                    "time": {"unit": "sec", "value": remaining},
                }
        if fact["ingredient_kind"] == "acid":
            position = fact.get("recipe_addition_index")
            if (
                position is not None
                and position < len(misc)
                and misc[position]["type"] == "water agent"
            ):
                replaced.add(position)
            else:
                ambiguous = True
            dose = fact["amount"]
            amount: MassType | VolumeType
            if dose["unit"] == "mg":
                amount = {"unit": "mg", "value": dose["value"]}
            else:
                amount = {"unit": "ml", "value": dose["value"]}
            acid: MiscellaneousAdditionType = {
                "type": "water agent",
                "name": _ACIDS[fact["ingredient"]],
                "amount": amount,
            }
            if timing:
                acid["timing"] = timing
            else:
                notes.append(
                    f"Recorded {acid['name']}: {dose['value']:g} {dose['unit']} in {fact['stage']}. Exact step timing unavailable."
                )
            actual_acids.append(acid)
        elif non_grain and fact["ingredient_kind"] == "fermentable":
            _apply_non_grain_dose(recipe, fact, timing, dose_groups, notes)
        else:
            _apply_recipe_addition(recipe, fact, timing, notes)
    if ambiguous and acid_positions - replaced:
        notes.append(
            "Unlinked acid doses may overlap planned acids. Potentially duplicate planned doses omitted:"
        )
        for index in sorted(acid_positions - replaced):
            item = misc[index]
            planned_dose = item["amount"]
            notes.append(
                f"{item['name']}: {planned_dose['value']:g} {planned_dose['unit']} (plan)."
            )
        replaced.update(acid_positions)
    if actual_acids:
        ingredients["miscellaneous_additions"] = [
            item for index, item in enumerate(misc) if index not in replaced
        ] + actual_acids


def _non_grain_dose_groups(
    report: BrewReport,
) -> dict[int, list[MassType | VolumeType]]:
    result: dict[int, list[MassType | VolumeType]] = defaultdict(list)
    for fact in report.additions:
        if fact["ingredient_kind"] == "fermentable":
            result[fact["recipe_addition_index"]].append(fact["amount"])
    return result


def _apply_non_grain_dose(
    recipe: RecipeType,
    fact: IngredientAdded,
    timing: TimingType,
    dose_groups: dict[int, list[MassType | VolumeType]],
    notes: list[str],
) -> None:
    if fact["ingredient_kind"] != "fermentable":
        return
    index = fact["recipe_addition_index"]
    doses = dose_groups.pop(index, None)
    additions = recipe["ingredients"]["fermentable_additions"]
    if doses is None or not 0 <= index < len(additions):
        return
    addition = additions[index]
    if addition["type"] == "grain":
        return
    dose = _combined_dose(addition["amount"], doses)
    if dose is None:
        notes.append(
            f"{addition['name']} (fermentable #{index + 1}): "
            "recorded doses incompatible with the recipe amount; plan retained."
        )
    elif len(doses) == 1:
        _apply_recipe_addition(recipe, fact, timing, notes)
    else:
        addition["amount"] = dose
        notes.append(
            f"{addition['name']} (fermentable #{index + 1}): "
            "recorded doses combined; recipe timing retained."
        )


def _combined_dose(
    planned: MassType | VolumeType, doses: list[MassType | VolumeType]
) -> MassType | VolumeType | None:
    try:
        if is_mass(planned):
            amounts = [
                Mass(dose).magnitude_in(planned["unit"])
                for dose in doses
                if is_mass(dose)
            ]
            if len(amounts) == len(doses) and all(value >= 0 for value in amounts):
                return {"unit": planned["unit"], "value": fsum(amounts)}
        else:
            volumes = [
                Volume(dose).magnitude_in(planned["unit"])
                for dose in doses
                if not is_mass(dose)
            ]
            if len(volumes) == len(doses) and all(value >= 0 for value in volumes):
                return {"unit": planned["unit"], "value": fsum(volumes)}
    except TypeError, ValueError, OverflowError:
        return None
    return None


def _apply_hops(
    recipe: RecipeType,
    source: Recipe,
    plan: HopPlan | None,
    report: BrewReport | None,
    notes: list[str],
) -> None:
    planned = {hop.index: hop for hop in effective_hops(source, plan)} if plan else {}
    facts = (
        {
            fact["recipe_addition_index"]: fact
            for fact in report.additions
            if fact["ingredient_kind"] == "hop"
        }
        if report
        else {}
    )
    boil_steps = recipe.get("boil", {}).get("boil_steps", [])
    boil = (
        next(
            (
                stage
                for stage in report.stages
                if stage.stage == "boil" and stage.finished
            ),
            None,
        )
        if report and (not boil_steps or _matching_boil_step(boil_steps))
        else None
    )

    hops = recipe["ingredients"].get("hop_additions", [])
    for index, original in enumerate(hops):
        planned_hop = planned.get(index)
        fact = facts.get(index)
        if planned_hop is None and fact is None:
            continue
        if report is not None and fact is None and planned_hop is not None:
            skipped = planned_hop.addition
            skipped_dose = skipped["amount"]
            notes.append(
                f"{skipped['name']} (hop #{index + 1}): no recorded addition; "
                f"planned {skipped_dose['value']:g} {skipped_dose['unit']}. Original recipe position retained."
            )
            continue
        addition = deepcopy(planned_hop.addition) if planned_hop else original
        actual_amount = fact.get("amount") if fact is not None else None
        actual_mass = (
            actual_amount
            if actual_amount is not None
            and is_mass(actual_amount)
            and 0 <= actual_amount["value"] <= float_info.max
            else None
        )
        remaining = (
            _boil_remaining(boil, fact["occurred_at"])
            if boil is not None and fact is not None and fact["stage"] == "boil"
            else None
        )
        aa_known = planned_hop.aa_known if planned_hop else True
        if fact is not None:
            if (actual := fact.get("actual_hop")) is not None:
                # A separately reported identity carries no facts about the planned lot.
                addition = {
                    "name": actual["variety"],
                    "alpha_acid": original["alpha_acid"],
                    "amount": addition["amount"],
                    "timing": original["timing"].copy(),
                }
                aa_known = "declared_aa_pct" in actual
                if "declared_aa_pct" in actual:
                    addition["alpha_acid"] = {
                        "unit": "%",
                        "value": actual["declared_aa_pct"],
                    }
            addition["amount"] = (
                actual_mass if actual_mass is not None else original["amount"]
            )

        if not aa_known:
            name = addition["name"]
            if not same_variety(original["name"], name):
                dose = addition["amount"] if fact is None else actual_mass
                _note_unknown_hop(notes, index, name, dose, remaining)
                continue
            notes.append(
                f"{name} (hop #{index + 1}): package AA unknown; recipe AA retained."
            )
        if fact is not None and actual_mass is None:
            notes.append(
                f"{addition['name']} (hop #{index + 1}): actual mass unavailable; recipe dose retained."
            )
        if fact is not None and fact["stage"] == "boil":
            recorded: TimingType = {}
            if remaining is not None:
                recorded = {
                    "use": "add_to_boil",
                    "time": {"unit": "sec", "value": remaining},
                }
            _apply_addition_timing(
                addition["name"],
                addition["timing"],
                recorded,
                fact["occurred_at"],
                notes,
            )
        hops[index] = addition


def _note_unknown_hop(
    notes: list[str],
    index: int,
    name: str,
    dose: MassType | VolumeType | None,
    remaining: int | None,
) -> None:
    amount = "dose unknown" if dose is None else f"{dose['value']:g} {dose['unit']}"
    timing = ""
    if remaining is not None:
        duration = (
            f"{remaining // 60} min" if remaining % 60 == 0 else f"{remaining} sec"
        )
        timing = f" Recorded {duration} before end of boil."
    notes.append(
        f"{name} (hop #{index + 1}), {amount}: "
        f"AA unknown.{timing} Original recipe position retained."
    )


def _apply_recipe_addition(
    recipe: RecipeType, fact: IngredientAdded, timing: TimingType, notes: list[str]
) -> None:
    ingredients = recipe["ingredients"]
    misc = ingredients.get("miscellaneous_additions", [])
    if fact["ingredient_kind"] == "acid" or fact["ingredient_kind"] == "hop":
        return
    position = fact["recipe_addition_index"]
    actual = fact.get("amount")
    if fact["ingredient_kind"] == "fermentable":
        additions = ingredients["fermentable_additions"]
        if position >= len(additions) or additions[position]["type"] == "grain":
            return
        extract = additions[position]
        extract["amount"] = fact["amount"].copy()
        if fact["stage"] == "boil":
            original = extract.get("timing", {})
            recorded = timing
            if "time" in timing and is_cooling_addition(
                {**original, "time": timing["time"]}
            ):
                recorded = {}
            _apply_addition_timing(
                extract["name"],
                original,
                recorded,
                fact["occurred_at"],
                notes,
            )
        return
    if fact["ingredient_kind"] == "malt":
        grain = ingredients["fermentable_additions"]
        if position < len(grain) and actual is not None:
            source = grain[position]["amount"]
            if actual["unit"] == source["unit"]:
                source["value"] = actual["value"]
    elif position < len(misc) and actual is not None:
        misc[position]["amount"] = actual
    if (
        fact["ingredient_kind"] != "malt"
        and fact["stage"] == "boil"
        and position < len(misc)
    ):
        addition = misc[position]
        _apply_addition_timing(
            addition["name"],
            addition.get("timing", {}),
            timing,
            fact["occurred_at"],
            notes,
        )


def _apply_addition_timing(
    name: str,
    original: TimingType,
    recorded: TimingType,
    occurred_at: str,
    notes: list[str],
) -> None:
    if (
        "time" in recorded
        and original.get("use") == "add_to_boil"
        and not ({"step", "pH", "specific_gravity"} & original.keys())
        and not original.get("continuous")
    ):
        original["time"] = recorded["time"]
    else:
        notes.append(
            f"Recorded {name} addition during boil at {occurred_at}. Exact step timing unavailable."
        )
