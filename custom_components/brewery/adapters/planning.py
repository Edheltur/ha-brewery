"""Present batch planning commands and forms to the card."""

# ruff: noqa: TID252
from datetime import UTC, datetime, timedelta
from math import isfinite
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

from ..documents.batch_planning import (
    BatchPlanning,
    InverseWaterCalculation,
    WaterPlanAcceptance,
    default_mash_ph_target,
    juice_base_status,
    parse_planned_at,
    validate_milling_selection,
)
from ..documents.beerjson_export import is_completed_brew
from ..documents.catalog_projection import (
    batch_summaries,
    recipe_drink_facts,
)
from ..documents.hop_plan import HopPlanStatus, hop_plan_status
from ..documents.hop_projection import effective_hops, effective_plan, project_recipe
from ..documents.instruments import instrument_profiles
from ..documents.process_registry import select_process, supports_planned_cooling
from ..documents.recipe_catalog import RecipeCatalog, RecipeNotFoundError
from ..documents.recipe_water import recipe_targets_mg_l
from ..domain.calculations.brew_context import (
    grain_context,
    grain_mass_kg,
    milling_options,
)
from ..domain.calculations.hop_recommendation import first_correction_group
from ..domain.calculations.kettle_volume import planned_post_boil_l
from ..domain.calculations.preparation import preparation_tasks, suggests_ice
from ..domain.calculations.recipe_scaling import RecipeScalingError
from ..domain.calculations.recipe_style import (
    bjcp_family,
    recipe_style_ranges,
    resolve_bjcp_style,
)
from ..domain.calculations.water_volumes import (
    WaterVolumeDefaults,
    extract_main_water_required,
    liters,
    uses_total_water,
    water_volume_defaults,
)
from ..domain.efsm.addition_timing import boil_addition_remaining, is_cooling_addition
from ..domain.efsm.brew_report import non_grain_planned_ratios
from ..domain.efsm.non_grain import is_non_grain
from ..domain.quantities import Mass, Volume, is_mass
from ..domain.storage.sqlite import RevisionConflictError
from ..domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
)
from .hop_calculation import HopConfirmationStaleError
from .instruments import instrument_field
from .recipe_diagnostics import (
    project_bjcp_style,
    recipe_diagnostics,
    style_diagnostics,
)
from .recipe_glass import beverage_glass

if TYPE_CHECKING:
    from collections.abc import Callable

    from ..documents.batch_planning import (
        WaterPlanPreview as MineralizationPreview,
    )
    from ..documents.schema_loader import DocumentLoader
    from ..domain.calculations.mineralization import Mineralization
    from ..domain.calculations.recipe_style import BjcpFamily
    from ..domain.storage.sqlite import DocumentStore, StoredDocument
    from ..models.generated.batch import Batch, Clarifications, MashPhTarget
    from ..models.generated.beer_glassware import BeerGlass
    from ..models.generated.bjcp import BjcpCatalog, Style
    from ..models.generated.forms import FormDefinition, FormOption, FormSchemaField
    from ..models.generated.hop_plan import HopPlan, HopPlanAddition
    from ..models.generated.recipe import Recipe
    from ..models.generated.websocket import (
        ActiveBrewEntry,
        AuthorMashPhItem,
        BatchCreateForm,
        BatchListEntry,
        BatchPlanningResult,
        BatchResult,
        GrainPreview,
        HopEditorRow,
        Option,
        PreparationTask,
        RecipeListEntry,
        RecipeScalingPreview,
        VesselMineralization,
        WaterPlanPreview,
    )
    from .hop_calculation import HopConfirmation


class BatchNotFoundError(LookupError):
    """The requested batch is absent."""


def _form(
    volumes: tuple[float | None, float | None, float | None],
    planned_at: str | None = None,
    *,
    scaling_available: bool,
    scaling_enabled: bool = False,
    total_water: bool = False,
    soda: bool = False,
    schorle: bool = False,
    clarifications: Clarifications | None = None,
) -> FormDefinition:
    fields: list[FormSchemaField] = [
        {
            "name": "planned_at",
            "label_key": "brew.fields.planned_at",
            "required": True,
            "selector": {"datetime": {}},
        }
    ]
    form: FormDefinition = {"schema": fields, "data": {}}
    if planned_at is not None:
        form["data"]["planned_at"] = planned_at
    if scaling_available or scaling_enabled:
        fields.append(
            {
                "name": "scale_recipe",
                "label_key": "ui.planning.scale_recipe",
                "selector": {"boolean": {}},
            }
        )
        form["data"]["scale_recipe"] = scaling_enabled
    labels = (
        ("main_water_volume", "dilution_water_volume", "reserve_water_volume")
        if total_water
        else WaterVolumeDefaults._fields
    )
    for name, label, value in zip(
        WaterVolumeDefaults._fields, labels, volumes, strict=True
    ):
        hidden_soda_volume = name != "mash_water_volume" and not (
            schorle and name == "sparge_water_reserve_volume"
        )
        if soda and (planned_at is not None or schorle) and hidden_soda_volume:
            form["data"][name] = 0
            continue
        fields.append(
            {
                "name": name,
                "label_key": f"batch.fields.{label}",
                "required": True,
                "selector": {
                    "number": {
                        "mode": "box",
                        "min": 0,
                        "step": "any",
                        "unit_of_measurement": "l",
                        "unit_label_key": "units.volume.l",
                    }
                },
            }
        )
        if value is not None:
            form["data"][name] = value
    if soda:
        return form
    clarifications = clarifications or {}
    chiller_options: list[FormOption] = [
        {"value": "unspecified", "label_key": "ui.planning.chiller_unspecified"},
    ]
    chiller_options.extend(
        {"value": kind, "label_key": f"batch.chiller_types.{kind}.title"}
        for kind in ("immersion", "counterflow", "plate", "none")
    )
    fields.extend(
        [
            {
                "name": "chiller_type",
                "label_key": "batch.fields.chiller_type",
                "selector": {"select": {"options": chiller_options}},
            },
            {
                "name": "use_prechiller",
                "label_key": "batch.fields.use_prechiller",
                "selector": {"boolean": {}},
            },
        ]
    )
    form["data"]["chiller_type"] = clarifications.get("chiller_type", "unspecified")
    form["data"]["use_prechiller"] = suggests_ice(clarifications)
    defaults = default_mash_ph_target()
    target = clarifications.get("mash_ph_target", defaults)
    for name, value, default in (
        ("lower", target["lower"], defaults["lower"]),
        ("upper", target["upper"], defaults["upper"]),
    ):
        key = f"mash_ph_{name}"
        fields.append(
            {
                "name": key,
                "label_key": f"ui.planning.{key}",
                "required": True,
                "selector": {
                    "number": {"mode": "box", "min": 0, "max": 14, "step": "any"}
                },
            }
        )
        form["data"][key] = value
        form["data"][f"{key}_default"] = default
    return form


def _scalable(mash: float | None, sparge: float | None) -> bool:
    return mash is not None and sparge is not None and max(mash, sparge) > 0


def _result(document: StoredDocument[Batch]) -> BatchResult:
    return {"batch": document.payload, "revision": document.revision}


def active_brews(store: DocumentStore) -> list[ActiveBrewEntry]:
    """Read active membership and pinned recipe labels from projections."""
    entries: list[ActiveBrewEntry] = [
        {
            "batch_id": batch_id,
            "recipe_id": summary["recipe_id"],
            "recipe_name": name,
            "started_at": summary["started_at"],
        }
        for batch_id, _, summary, name in batch_summaries(store)
        if summary["status"] == "active"
    ]
    return sorted(
        entries,
        key=lambda entry: (
            parse_planned_at(entry["started_at"]),
            entry["batch_id"],
        ),
    )


def _list(store: DocumentStore) -> list[BatchListEntry]:
    entries: list[BatchListEntry] = []
    for batch_id, revision, summary, name in batch_summaries(store):
        entry: BatchListEntry = {
            "batch_id": batch_id,
            "revision": revision,
            "recipe_id": summary["recipe_id"],
            "recipe_name": name,
            "planned_at": summary["planned_at"],
            "status": summary["status"],
        }
        if summary["status"] != "planned":
            entry["stage"] = summary["stage"]
            entry["started_at"] = summary["started_at"]
            if "ended_at" in summary:
                entry["ended_at"] = summary["ended_at"]
            if "transfers" in summary:
                entry["transfers"] = summary["transfers"]
            if "fermenter_preparations" in summary:
                entry["fermenter_preparations"] = summary["fermenter_preparations"]
        entries.append(entry)

    now = datetime.now(UTC)
    epoch = datetime(1970, 1, 1, tzinfo=UTC)

    def order(entry: BatchListEntry) -> tuple[int, timedelta, str]:
        instant = parse_planned_at(entry["planned_at"])
        elapsed = instant - epoch
        if entry["status"] == "planned" and instant >= now:
            return 0, elapsed, entry["batch_id"]
        return (1 if entry["status"] == "planned" else 2), -elapsed, entry["batch_id"]

    return sorted(entries, key=order)


def _project_process_and_diagnostics(
    loader: DocumentLoader,
    result: BatchPlanningResult,
    original: Recipe,
    recipe_revision: int,
    style: Style | None,
    original_volumes: WaterVolumeDefaults | ValueError | OverflowError,
) -> None:
    selected = select_process(
        loader,
        original,
        recipe_revision,
        result["batch"].get("clarifications", {}).get("process"),
        include_preview=True,
    )
    process = selected.process or selected.preview
    result["process_selection"] = selected.selection
    if uses_total_water(original):
        result["water_scaling_mode"] = "total"
        main = result["batch"].get("water_plan", {}).get("mash_water_volume")
        main_l = (
            TemperedVolume(main).liters_at(REFERENCE_TEMPERATURE_C)
            if main is not None
            else None
        )
        if extract_main_water_required(original, main_l):
            result["extract_main_water_required"] = True
        if status := juice_base_status(
            result["batch"], original, recipe_revision, main_l
        ):
            result["juice_base_status"] = status
    if selected.selection["status"] == "ready":
        result["start_form"] = {
            "schema": [
                *(
                    [
                        instrument_field(
                            instrument_profiles(loader).values(), multiple=True
                        )
                    ]
                    if original["beerjson"]["type"] != "soda"
                    else []
                )
            ],
            "data": {"instruments": []},
        }
    effective = result.get("effective_recipe")
    if effective is None:
        return
    plan = result["batch"].get("water_plan", {})
    if process is not None and effective["beerjson"]["type"] in {"extract", "mead"}:
        main = plan.get("mash_water_volume")
        dilution = plan.get("sparge_water_volume")
        initial, final = non_grain_planned_ratios(
            effective["beerjson"],
            process,
            TemperedVolume(main).liters_at(REFERENCE_TEMPERATURE_C)
            if main is not None
            else None,
            TemperedVolume(dilution).liters_at(REFERENCE_TEMPERATURE_C)
            if dilution is not None
            else None,
        )
        result["non_grain_ratios"] = {"initial": initial, "final": final}
    diagnostics = recipe_diagnostics(
        effective,
        process,
        mode=selected.selection.get("mode"),
        original=original,
        original_volumes=original_volumes,
        saved_volumes=("mash_water_volume" in plan, "sparge_water_volume" in plan),
    )
    result["diagnostics"] = diagnostics + style_diagnostics(
        recipe_style_ranges(effective["beerjson"], style)
    )


def _project_style(
    result: BatchPlanningResult,
    recipe: Recipe | None,
    bjcp_catalog: Callable[[BjcpFamily], BjcpCatalog],
    glassware: Callable[[], dict[str, BeerGlass]],
    *,
    historical: bool,
) -> Style | None:
    if recipe is None:
        return None
    glass, carbonated = beverage_glass(recipe_drink_facts(recipe))
    if glass is not None:
        result["glass"] = glass
    if carbonated is not None:
        result["carbonated"] = carbonated
    beerjson = recipe["beerjson"]
    style = beerjson.get("style")
    if style is None or not (family := bjcp_family(beerjson["type"], style["type"])):
        return None
    catalog = bjcp_catalog(family)
    match, _ = resolve_bjcp_style(catalog, style, family=family)
    if match is None:
        return None
    # For Mead, a distinct author name can only resolve through an explicit
    # unique code in the compatible edition. Beer reports still require the pinned name.
    if (
        historical
        and family == "beer"
        and style["name"].strip().casefold() != match["name"].casefold()
    ):
        return None
    result["bjcp_style"] = project_bjcp_style(match, catalog["edition"], family)
    if family == "beer":
        result["glass"] = glassware()[f"{match['code']}:{match['name']}"]
    return match


def _get(
    store: DocumentStore,
    loader: DocumentLoader,
    planning: BatchPlanning,
    batch_id: str,
    time_zone: str,
    bjcp_catalog: Callable[[BjcpFamily], BjcpCatalog],
    glassware: Callable[[], dict[str, BeerGlass]],
) -> BatchPlanningResult:
    with store.read_transaction():
        if (document := planning.read(batch_id)) is None:
            raise BatchNotFoundError(batch_id)
        batch = document.payload
        brew = batch["brew"]
        recipe = None
        if "recipe_id" in brew:
            recipe = RecipeCatalog(store, loader).read(brew["recipe_id"])
            if recipe is None:
                raise RecipeNotFoundError(brew["recipe_id"])

    result: BatchPlanningResult = {"batch": batch, "revision": document.revision}
    style_recipe = recipe.payload if recipe is not None else brew.get("recipe")
    match = _project_style(
        result, style_recipe, bjcp_catalog, glassware, historical=recipe is None
    )
    if recipe is None and (snapshot := brew.get("recipe")) is not None:
        historical_match = match if "bjcp_style" in result else None
        result["diagnostics"] = style_diagnostics(
            recipe_style_ranges(snapshot["beerjson"], historical_match)
        )
        result["grain_snapshot"] = _grain_view(
            snapshot, batch.get("clarifications", {})
        )
        _project_hops(result, batch, snapshot, snapshot)
        _project_kettle_volumes(result, batch, snapshot)
    if is_completed_brew(batch):
        result["completed_brew"] = True
    if recipe is not None:
        hop_status = hop_plan_status(batch, recipe.payload)
        if "hop_plan" in batch:
            result["hop_plan_outdated"] = hop_status in {
                HopPlanStatus.RECONFIRM,
                HopPlanStatus.REASSIGN,
            }
        plan = batch.get("water_plan", {})
        mash = plan.get("mash_water_volume")
        sparge = plan.get("sparge_water_volume")
        reserve = plan.get("sparge_water_reserve_volume")
        planned_at = parse_planned_at(brew["planned_at"]).astimezone(
            ZoneInfo(time_zone)
        )
        result["recipe_name"] = recipe.payload["beerjson"]["name"]
        result["recipe_revision"] = recipe.revision
        result["author_mash_ph"] = _author_mash_ph(recipe.payload)
        result["water_targets"] = recipe_targets_mg_l(recipe.payload)
        water_error: ValueError | OverflowError | None = None
        try:
            original_volumes = water_volume_defaults(recipe.payload)
        except (ValueError, OverflowError) as error:
            water_error = error
            original_volumes = WaterVolumeDefaults(None, None)
        original_mash, original_sparge, _ = original_volumes
        result["original_water_volumes"] = {
            "mash": original_mash,
            "sparge": original_sparge,
        }
        scaled = planning.checked_effective_recipe(
            batch, recipe.payload, original_volumes=original_volumes
        )
        result["scaling_outdated"] = scaled is None
        if scaled is not None:
            _project_hops(result, batch, recipe.payload, scaled, status=hop_status)
            _project_kettle_volumes(result, batch, scaled)
            result["hop_editor_rows"] = _hop_editor_rows(
                recipe.payload,
                scaled,
                hop_status,
                batch.get("hop_plan"),
            )
        _project_process_and_diagnostics(
            loader,
            result,
            recipe.payload,
            recipe.revision,
            match,
            water_error or original_volumes,
        )
        cooling = supports_planned_cooling(result["process_selection"])
        rows: list[PreparationTask] = []
        for task in preparation_tasks(batch, recipe.payload, cooling=cooling):
            row: PreparationTask = {
                "kind": task.kind,
                "recipe_name": task.recipe_name,
            }
            if task.water_l is not None:
                row["water_l"] = task.water_l
            rows.append(row)
        result["preparation_tasks"] = rows
        result["water_plan_status"] = planning.water_plan_status(
            batch, original=recipe.payload
        ).value
        result["edit_form"] = _form(
            (
                TemperedVolume(mash).liters_at(REFERENCE_TEMPERATURE_C)
                if mash is not None
                else None,
                TemperedVolume(sparge).liters_at(REFERENCE_TEMPERATURE_C)
                if sparge is not None
                else None,
                TemperedVolume(reserve).liters_at(REFERENCE_TEMPERATURE_C)
                if reserve is not None
                else None,
            ),
            planned_at.isoformat(timespec="seconds")[:19],
            scaling_available=_scalable(original_mash, original_sparge),
            scaling_enabled=(
                "recipe_scale" in batch
                if uses_total_water(recipe.payload)
                else batch.get("recipe_scale", 1) != 1
            ),
            total_water=uses_total_water(recipe.payload),
            soda=recipe.payload["beerjson"]["type"] == "soda",
            schorle=recipe.payload["beerjson"]["type"] == "soda"
            and bool(
                recipe.payload["beerjson"]["ingredients"]["fermentable_additions"]
            ),
            clarifications=batch.get("clarifications"),
        )
        if recipe.payload["beerjson"]["type"] != "soda":
            _add_kettle_residual_field(result["edit_form"], batch)
    return result


def _add_kettle_residual_field(form: FormDefinition, batch: Batch) -> None:
    form["schema"].append(
        {
            "name": "expected_kettle_residual_volume",
            "label_key": "ui.planning.expected_kettle_residual_volume",
            "selector": {
                "number": {
                    "mode": "box",
                    "min": 0,
                    "step": "any",
                    "unit_of_measurement": "l",
                    "unit_label_key": "units.volume.l",
                }
            },
        }
    )
    residual = batch.get("clarifications", {}).get("expected_kettle_residual_volume")
    if residual is not None:
        form["data"]["expected_kettle_residual_volume"] = residual["volume"]["value"]


def _project_kettle_volumes(
    result: BatchPlanningResult, batch: Batch, recipe: Recipe
) -> None:
    if recipe["beerjson"]["type"] == "soda":
        return
    target = recipe["beerjson"]["batch_size"]
    residual = batch.get("clarifications", {}).get("expected_kettle_residual_volume")
    try:
        fermenters = Volume(target).magnitude_in("l")
        kettle = planned_post_boil_l(
            target, residual["volume"]["value"] if residual is not None else None
        )
    except ValueError, OverflowError:
        return
    result["fermenter_target_l"] = fermenters
    if isfinite(kettle):
        result["planned_kettle_post_boil_l"] = kettle


def _hop_editor_rows(
    original: Recipe, scaled: Recipe, status: HopPlanStatus, saved: HopPlan | None
) -> list[HopEditorRow]:
    """Describe recipe rows and seed the manual draft from a compatible plan."""
    sources = original["beerjson"]["ingredients"].get("hop_additions", [])
    scaled_hops = scaled["beerjson"]["ingredients"].get("hop_additions", [])
    rows: list[HopEditorRow] = []
    remaining: dict[int, int] = {}
    pinned = (
        saved if status in {HopPlanStatus.CURRENT, HopPlanStatus.RECONFIRM} else None
    )
    for index, (source, addition) in enumerate(zip(sources, scaled_hops, strict=True)):
        timing = source["timing"]
        amount = addition["amount"]
        correctable = (
            is_mass(amount)
            and timing.get("use") == "add_to_boil"
            and not is_cooling_addition(timing)
        )
        previous = pinned["additions"][index] if pinned is not None else None
        dose: HopPlanAddition = {
            "recipe_addition_index": index,
            "variety": previous["variety"] if previous is not None else source["name"],
            "in_correction_group": correctable
            and previous is not None
            and previous["in_correction_group"],
        }
        if previous is not None and "package_id" in previous:
            dose["package_id"] = previous["package_id"]
        original_amount = source["amount"]
        if is_mass(amount):
            dose["grams"] = (
                previous["grams"]
                if previous is not None and "grams" in previous
                else Mass(amount).magnitude_in("g")
            )
            if correctable and dose["grams"] > 0:
                position = boil_addition_remaining(original["beerjson"], timing)
                if position is not None:
                    remaining[index] = position
        elif not is_mass(original_amount):
            dose["unsupported_amount"] = original_amount
        rows.append({"original": addition, "dose": dose, "correctable": correctable})
    if pinned is None:
        selected = first_correction_group(
            tuple(
                -remaining[index] if index in remaining else None
                for index in range(len(rows))
            )
        )
        for row, enabled in zip(rows, selected, strict=True):
            row["dose"]["in_correction_group"] = enabled
    return rows


def _project_hops(
    result: BatchPlanningResult,
    batch: Batch,
    original: Recipe,
    scaled: Recipe,
    *,
    status: HopPlanStatus | None = None,
) -> None:
    plan = effective_plan(batch, original, status=status)
    if plan is None:
        if "recipe_id" in batch["brew"]:
            result["effective_recipe"] = scaled
        return
    brew = batch["brew"]
    extract_route = (
        is_non_grain(brew)
        if "recipe" in brew
        else original["beerjson"]["type"] == "extract"
    )
    if not extract_route and (forecast := plan.get("forecast")) is not None:
        result["effective_hop_ibu"] = forecast["baseline_ibu"]
        if scenario_range := forecast.get("range"):
            result["effective_hop_range"] = scenario_range
    hops = effective_hops(scaled, plan)
    result["effective_recipe"] = project_recipe(scaled, hops)
    result["unknown_hop_aa_indices"] = [hop.index for hop in hops if not hop.aa_known]


def _number(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Expected a JSON number")
    number = float(value)
    if not isfinite(number):
        raise ValueError("Expected a finite number")
    return number


def _calculation(value: dict[str, Any]) -> InverseWaterCalculation:
    return InverseWaterCalculation(value["preferred_forms"])


def _vessel(value: Mineralization | None) -> VesselMineralization | None:
    if value is None:
        return None
    result: VesselMineralization = {
        "masses_g": value.masses_g,
        "concentrations_mg_l": value.concentrations_mg_l,
        "deviations_mg_l": dict(value.deviations_mg_l.items()),
    }
    return result


def _acceptance(value: dict[str, Any] | None) -> WaterPlanAcceptance | None:
    if value is None:
        return None
    return WaterPlanAcceptance(
        _calculation(value["calculation"]), value["confirmation"]
    )


def _water_preview(preview: MineralizationPreview) -> WaterPlanPreview:
    return {
        "confirmation": preview.confirmation,
        "expected_water_plan": preview.water_plan,
        "doses_g_l": preview.mineralization.doses_g_l,
        "mash": _vessel(preview.mineralization.mash),
        "sparge": _vessel(preview.mineralization.sparge),
    }


def _conditioning(value: object) -> float | None:
    if value is None:
        return None
    percentage = _number(value)
    if not 0 <= percentage <= 100:
        raise ValueError("Grain conditioning must be between 0 and 100 percent")
    return percentage


def _grain_clarifications(msg: dict[str, Any]) -> Clarifications:
    result: Clarifications = {}
    if "milling_indices" in msg:
        result["milling_indices"] = msg["milling_indices"]
    if (percentage := _conditioning(msg.get("grain_conditioning"))) is not None:
        result["grain_conditioning"] = {"unit": "%", "value": percentage}
    return result


def _preview_grain(planning: BatchPlanning, msg: dict[str, Any]) -> GrainPreview:
    recipe = planning.milling_recipe(
        msg["recipe_id"],
        msg["expected_recipe_revision"],
        _number(msg.get("recipe_scale", 1)),
    )
    clarifications = _grain_clarifications(msg)
    validate_milling_selection(recipe, clarifications.get("milling_indices", []))
    return _grain_view(recipe, clarifications)


def _grain_view(recipe: Recipe, clarifications: Clarifications) -> GrainPreview:
    options: list[Option] = []
    for index, addition, amount in milling_options(recipe):
        option: Option = {"index": index, "name": addition["name"], "mass": amount}
        if "color" in addition:
            option["color"] = addition["color"]
        options.append(option)
    return {"options": options, "grain": grain_context(recipe, clarifications)}


def _preview_scaling(
    planning: BatchPlanning, msg: dict[str, Any]
) -> RecipeScalingPreview:
    anchor = msg["anchor"]
    reserve = _number(msg["reserve"])
    liters(reserve)
    if anchor not in {"mash", "sparge", "restore", "manual"}:
        raise RecipeScalingError("Unknown water volume field")
    preview = planning.preview_scaling(
        msg["recipe_id"],
        anchor if anchor in {"mash", "sparge"} else None,
        _number(msg["volume"]) if "volume" in msg else None,
        water=(
            _number(msg["mash"]) if "mash" in msg else None,
            _number(msg["sparge"]) if "sparge" in msg else None,
        ),
        enabled=msg["enabled"],
        restore=anchor == "restore",
        batch_id=msg.get("batch_id"),
        expected_revision=msg.get("expected_revision"),
        expected_recipe_revision=msg.get("expected_recipe_revision"),
    )
    result: RecipeScalingPreview = {
        "recipe_revision": preview.recipe_revision,
        "recipe_scale": preview.scale,
        "original": preview.original,
        "effective": preview.effective,
    }
    if preview.volumes is not None:
        mash, sparge = preview.volumes
        result["volumes"] = {"mash": mash, "sparge": sparge}
    else:
        mash = liters(_number(msg["mash"]))["value"] if "mash" in msg else None
        sparge = liters(_number(msg["sparge"]))["value"] if "sparge" in msg else None
    if mash is not None and sparge is not None:
        result["preparation_l"] = liters(mash + sparge + reserve)["value"]
    grain = grain_mass_kg(preview.effective)
    if mash is not None and grain > 0 and isfinite(ratio := mash / grain):
        result["mash_ratio_l_kg"] = ratio
    return result


def _author_mash_ph(recipe: Recipe) -> list[AuthorMashPhItem]:
    mash = recipe["beerjson"].get("mash")
    points: list[AuthorMashPhItem] = []
    for step in mash["mash_steps"] if mash is not None else ():
        if "start_ph" in step:
            points.append(
                {
                    "step": step["name"],
                    "at": "start",
                    "value": step["start_ph"]["value"],
                }
            )
        if "end_ph" in step:
            points.append(
                {"step": step["name"], "at": "end", "value": step["end_ph"]["value"]}
            )
    return points


def _create_form(
    store: DocumentStore,
    loader: DocumentLoader,
    recipe_id: str,
    recipe_heading: Callable[[str, int, Recipe], RecipeListEntry],
) -> BatchCreateForm:
    recipe = RecipeCatalog(store, loader).read(recipe_id)
    if recipe is None:
        raise RecipeNotFoundError(recipe_id)
    defaults = water_volume_defaults(recipe.payload)
    return {
        "form": _form(
            defaults,
            scaling_available=_scalable(*defaults[:2]),
            total_water=uses_total_water(recipe.payload),
            soda=recipe.payload["beerjson"]["type"] == "soda",
            schorle=recipe.payload["beerjson"]["type"] == "soda"
            and bool(
                recipe.payload["beerjson"]["ingredients"]["fermentable_additions"]
            ),
        ),
        "recipe_name": recipe.payload["beerjson"]["name"],
        "recipe_heading": recipe_heading(recipe_id, recipe.revision, recipe.payload),
        "batch_size": recipe.payload["beerjson"]["batch_size"],
        "author_mash_ph": _author_mash_ph(recipe.payload),
        "recipe_revision": recipe.revision,
        "water_targets": recipe_targets_mg_l(recipe.payload),
    }


def _cooling_clarifications(msg: dict[str, Any]) -> Clarifications:
    result: Clarifications = {}
    if "chiller_type" in msg:
        result["chiller_type"] = msg["chiller_type"]
    if "use_prechiller" in msg:
        result["use_prechiller"] = msg["use_prechiller"]
    return result


def _mash_ph_target(value: dict[str, Any]) -> MashPhTarget:
    return {"lower": _number(value["lower"]), "upper": _number(value["upper"])}


def _create(planning: BatchPlanning, msg: dict[str, Any]) -> BatchResult:
    return _result(
        planning.create(
            msg["recipe_id"],
            msg["planned_at"],
            mash_water_volume=_number(msg["mash_water_volume"]),
            sparge_water_volume=_number(msg["sparge_water_volume"]),
            sparge_water_reserve_volume=_number(msg["sparge_water_reserve_volume"]),
            expected_recipe_revision=msg.get("expected_recipe_revision"),
            mineralization=_acceptance(msg.get("mineralization")),
            clarifications={
                **_grain_clarifications(msg),
                **_cooling_clarifications(msg),
                **(
                    {"mash_ph_target": _mash_ph_target(msg["mash_ph_target"])}
                    if "mash_ph_target" in msg
                    else {}
                ),
            },
            recipe_scale=_number(msg["recipe_scale"])
            if "recipe_scale" in msg
            else None,
        )
    )


def run_planning_command(
    store: DocumentStore,
    loader: DocumentLoader,
    msg: dict[str, Any],
    time_zone: str,
    bjcp_catalog: Callable[[BjcpFamily], BjcpCatalog],
    glassware: Callable[[], dict[str, BeerGlass]],
    recipe_heading: Callable[[str, int, Recipe], RecipeListEntry],
    confirmation: HopConfirmation | None = None,
) -> object:
    """Execute a validated planning request on the storage worker."""
    planning = BatchPlanning(store, loader)
    match msg["type"]:
        case "brewery/batches/create_form":
            return _create_form(store, loader, msg["recipe_id"], recipe_heading)
        case "brewery/batches/list":
            return _list(store)
        case "brewery/batches/get":
            return _get(
                store,
                loader,
                planning,
                msg["batch_id"],
                time_zone,
                bjcp_catalog,
                glassware,
            )
        case "brewery/batches/preview_grain":
            return _preview_grain(planning, msg)
        case "brewery/batches/preview_scaling":
            return _preview_scaling(planning, msg)
        case "brewery/batches/preview_draft_water_plan":
            return _water_preview(
                planning.preview_draft_water_plan(
                    msg["recipe_id"],
                    (
                        _number(msg["mash_water_volume"]),
                        _number(msg["sparge_water_volume"]),
                        _number(msg["sparge_water_reserve_volume"]),
                    ),
                    _calculation(msg["calculation"]),
                    expected_recipe_revision=msg["expected_recipe_revision"],
                    batch_id=msg.get("batch_id"),
                    expected_revision=msg.get("expected_revision"),
                )
            )
        case "brewery/batches/save_hop_plan":
            draft = planning.draft_hop_plan(
                msg["batch_id"],
                loader.manual_hop_additions(msg["additions"]),
                expected_revision=msg["expected_revision"],
                expected_recipe_revision=msg["expected_recipe_revision"],
                package_revisions=msg["package_revisions"],
                time_zone=ZoneInfo(time_zone),
            )
            if confirmation is not None:
                return _result(
                    planning.accept_hop_plan(draft, confirm=confirmation.check)
                )
            if msg.get("confirmation_id") is not None:
                raise HopConfirmationStaleError
            return _result(planning.accept_hop_plan(draft))
        case "brewery/batches/create":
            return _create(planning, msg)

    return _update_batch(planning, msg)


def _update_batch(planning: BatchPlanning, msg: dict[str, Any]) -> object:
    batch_id = msg["batch_id"]
    revision = msg["expected_revision"]
    match msg["type"]:
        case "brewery/batches/delete":
            try:
                planning.delete(batch_id, expected_revision=revision)
            except RevisionConflictError as error:
                if error.current is None:
                    raise BatchNotFoundError(batch_id) from error
                raise
            return None
        case "brewery/batches/reschedule":
            return _result(
                planning.reschedule(
                    batch_id, msg["planned_at"], expected_revision=revision
                )
            )
        case "brewery/batches/set_mash_ph_target":
            return _result(
                planning.update_mash_ph_target(
                    batch_id,
                    expected_revision=revision,
                    target=_mash_ph_target(msg["mash_ph_target"]),
                )
            )
        case "brewery/batches/patch_cooling":
            changes = msg["changes"]
            return _result(
                planning.patch_cooling(
                    batch_id,
                    expected_revision=revision,
                    clear_type="chiller_type" in changes
                    and changes["chiller_type"] is None,
                    clear_prechiller="use_prechiller" in changes
                    and changes["use_prechiller"] is None,
                    cooling=_cooling_clarifications(
                        {
                            key: value
                            for key, value in changes.items()
                            if value is not None
                        }
                    ),
                )
            )
        case "brewery/batches/patch_grain":
            changes = msg["changes"]
            return _result(
                planning.patch_milling(
                    batch_id,
                    expected_revision=revision,
                    expected_recipe_revision=msg["expected_recipe_revision"],
                    indices=changes.get("milling_indices"),
                    conditioning_changed="grain_conditioning" in changes,
                    conditioning=_conditioning(changes.get("grain_conditioning")),
                )
            )
        case "brewery/batches/set_cooling":
            return _result(
                planning.update_cooling(
                    batch_id,
                    expected_revision=revision,
                    cooling=_cooling_clarifications(msg),
                )
            )
        case "brewery/batches/set_grain":
            return _result(
                planning.update_milling(
                    batch_id,
                    expected_revision=revision,
                    expected_recipe_revision=msg["expected_recipe_revision"],
                    indices=msg["milling_indices"],
                    conditioning=_conditioning(msg.get("grain_conditioning")),
                )
            )
        case "brewery/batches/confirm_process":
            return _result(
                planning.confirm_process(
                    batch_id,
                    expected_revision=revision,
                    expected_recipe_revision=msg["expected_recipe_revision"],
                    mode=msg["mode"],
                    duration_seconds=msg.get("duration_seconds"),
                    temperature_c=msg.get("temperature_c"),
                    liquid_base_confirmed=msg.get("liquid_base_confirmed", False),
                )
            )
        case "brewery/batches/set_water_volumes":
            return _result(
                planning.update_water_volumes(
                    batch_id,
                    expected_revision=revision,
                    mash_water_volume=_number(msg["mash_water_volume"]),
                    sparge_water_volume=_number(msg["sparge_water_volume"]),
                    sparge_water_reserve_volume=_number(
                        msg["sparge_water_reserve_volume"]
                    ),
                    expected_recipe_revision=msg.get("expected_recipe_revision"),
                    expected_kettle_residual_volume=_number(residual)
                    if (residual := msg.get("expected_kettle_residual_volume"))
                    is not None
                    else None,
                    clear_kettle_residual="expected_kettle_residual_volume" in msg
                    and residual is None,
                    clear_mineralization="mineralization" in msg
                    and msg["mineralization"] is None,
                    mineralization=_acceptance(msg.get("mineralization")),
                    recipe_scale=_number(msg["recipe_scale"])
                    if "recipe_scale" in msg
                    else None,
                )
            )
        case "brewery/batches/preview_water_plan":
            return _water_preview(
                planning.preview_water_plan(
                    batch_id,
                    _calculation(msg["calculation"]),
                    expected_revision=revision,
                )
            )
        case "brewery/batches/accept_water_plan":
            return _result(
                planning.accept_water_plan(
                    batch_id,
                    _calculation(msg["calculation"]),
                    confirmation=msg["confirmation"],
                    expected_revision=revision,
                )
            )
        case "brewery/batches/start":
            return _result(
                planning.start(
                    batch_id,
                    expected_revision=revision,
                    expected_recipe_revision=msg["expected_recipe_revision"],
                    instruments=msg.get("instruments", []),
                    use_recipe_hops=msg.get("use_recipe_hops", False),
                )
            )
    raise AssertionError(f"Unknown planning command {msg['type']}")
