"""Project prepared water and reconcile the recipe's water targets."""

# ruff: noqa: TID252
from typing import TYPE_CHECKING, Literal

from ..domain.calculations.mineralization import ION_NAMES, REQUIRED_WATER_IONS
from ..domain.calculations.water_volumes import liters
from ..domain.tempered_volumes import REFERENCE_TEMPERATURE_C, TemperedVolume

if TYPE_CHECKING:
    from collections.abc import Iterator

    from ..domain.efsm.brew_report import VolumeBalance
    from ..models.generated.batch import CalculatedProfilesMgL, WaterPlan
    from ..models.generated.ions import Ions
    from ..models.generated.recipe import RecipeType, WaterAdditionType

type Vessel = Literal["mash", "sparge"]

_SALTS = frozenset(
    {
        "calcium_chloride",
        "calcium_chloride_anhydrous",
        "calcium_chloride_dihydrate",
        "calcium_sulfate",
        "calcium_sulfate_dihydrate",
        "gypsum",
        "magnesium_sulfate",
        "magnesium_sulfate_heptahydrate",
        "epsom_salt",
        "sodium_bicarbonate",
        "baking_soda",
        "sodium_chloride",
        "table_salt",
        "calcium_carbonate",
        "chalk",
        "calcium_carbonate_(chalk)",
        "calcium_chloride,_anhydrous",
        "calcium_sulfate_dihydrate_(gypsum)",
        "sodium_bicarbonate_(baking_soda)",
        "sodium_chloride_(table_salt)",
        "гидрокарбонат_натрия_(пищевая_сода)",
        "карбонат_кальция_(мел)",
        "сульфат_кальция,_двуводный_(гипс)",
        "сульфат_магния,_семиводный",
        "хлорид_кальция,_безводный",
        "хлорид_кальция,_двуводный",
        "хлорид_натрия_(поваренная_соль)",
    }
)

_POTASSIUM_SALTS = frozenset({"potassium_bicarbonate", "гидрокарбонат_калия"})


def ingredient_key(name: str) -> str:
    """Normalize spelling separators for exact ingredient-name matching."""
    return "_".join(name.casefold().replace("_", " ").replace("-", " ").split())


def is_replaced_preparation_salt(name: str, *, potassium_replaced: bool) -> bool:
    """Recognize salts represented by the exported water additions."""
    key = ingredient_key(name)
    return key in _SALTS or (potassium_replaced and key in _POTASSIUM_SALTS)


def _reconcile(targets: Ions, calculated: Ions) -> Ions:
    result = targets.copy()
    for ion in ION_NAMES:
        if ion not in calculated:
            continue
        value = calculated[ion]
        if ion in targets:
            target = targets[ion]
            tolerance = max(1, 0.05 * target)
            if target - tolerance <= value <= target + tolerance:
                continue
        result[ion] = value
    return result


def water_addition(name: str, profile: Ions, volume: float | None) -> WaterAdditionType:
    """Encode a complete profile as a single BeerJSON water addition."""
    result: WaterAdditionType = {
        "name": name,
        "calcium": {"unit": "mg/l", "value": profile["calcium"]},
        "magnesium": {"unit": "mg/l", "value": profile["magnesium"]},
        "sodium": {"unit": "mg/l", "value": profile["sodium"]},
        "chloride": {"unit": "mg/l", "value": profile["chloride"]},
        "sulfate": {"unit": "mg/l", "value": profile["sulfate"]},
        "bicarbonate": {"unit": "mg/l", "value": profile["bicarbonate"]},
    }
    if "potassium" in profile:
        result["potassium"] = {"unit": "mg/l", "value": profile["potassium"]}
    if volume is not None:
        result["amount"] = liters(volume)
    return result


def _planned_volume(plan: WaterPlan, vessel: Vessel) -> float | None:
    reading = (
        plan.get("mash_water_volume")
        if vessel == "mash"
        else plan.get("sparge_water_volume")
    )
    return (
        TemperedVolume(reading).liters_at(REFERENCE_TEMPERATURE_C) if reading else None
    )


def _apply_mash_volume(recipe: RecipeType, vessel: Vessel, volume: float) -> None:
    mash = recipe.get("mash")
    if mash is None:
        return
    steps = [
        step
        for step in mash["mash_steps"]
        if (
            step["type"] == "sparge"
            if vessel == "sparge"
            else step["type"] == "infusion"
            or (step["type"] != "sparge" and "amount" in step)
        )
    ]
    if len(steps) == 1 and steps[0]["type"] != "temperature":
        steps[0]["amount"] = liters(volume)


def project_water(
    recipe: RecipeType,
    targets: Ions,
    plan: WaterPlan | None,
    profiles: CalculatedProfilesMgL | None,
    actual: VolumeBalance | None,
    notes: list[str],
) -> tuple[Ions, bool]:
    """Apply water to the export copy and return local targets and replacement status."""
    if profiles is None and (plan is not None or targets):
        notes.append(
            "Accepted calculated water profile unavailable. Using known recipe targets."
        )
    if profiles is not None:
        notes.append(
            "Calculated water concentrations describe prepared water before acid and grain."
        )
    if plan is None:
        return targets, _apply_catalog_water(recipe, targets, notes)

    additions: list[WaterAdditionType] = []
    selected: list[Ions] = []
    incomplete = False
    unusable_mash_water = actual is not None and actual.mash_water_unusable
    if unusable_mash_water:
        notes.append(
            "Recorded mash water volume unavailable at 20 °C. Original BeerJSON mash water amounts retained."
        )
    for vessel, profile, volume in _vessel_profiles(
        recipe, targets, plan, profiles, actual, notes
    ):
        selected.append(profile)
        if all(ion in profile for ion in REQUIRED_WATER_IONS):
            additions.append(
                water_addition(f"{vessel.capitalize()} water", profile, volume)
            )
        else:
            incomplete = True
    if not selected and targets:
        notes.append(f"Known water targets (mg/L): {_ion_text(targets)}.")
    if incomplete:
        notes.append(
            "Six ion concentrations are required per water addition. Original BeerJSON water retained."
        )
    if profiles is not None:
        _note_salt_doses(plan, notes)
    if selected and any(profile != selected[0] for profile in selected):
        notes.append(
            "Prepared vessels have different profiles. The new recipe retains its original shared targets."
        )
    elif selected and not unusable_mash_water:
        targets = selected[0]
    if additions and not incomplete and not unusable_mash_water:
        recipe["ingredients"]["water_additions"] = additions
        return targets, True
    return targets, False


def project_non_grain_water(
    recipe: RecipeType,
    targets: Ions,
    plan: WaterPlan | None,
    calculated: CalculatedProfilesMgL | None,
    actual: VolumeBalance | None,
    notes: list[str],
) -> tuple[Ions, bool]:
    """Represent only a complete added-water total with a compatible profile."""
    volume, source, vessels = _non_grain_water_basis(plan, actual, notes)
    if volume is None:
        notes.append("Complete added-water plan unavailable. Recipe water retained.")
        return targets, False

    notes.append(f"Total added water at 20 °C: {volume:g} L ({source}).")
    ingredients = recipe["ingredients"]
    if volume > 0 and vessels and calculated is not None and plan is not None:
        additions, complete = _non_grain_profiles(targets, vessels, calculated)
        if additions and (complete or source == "recorded"):
            return _apply_non_grain_profiles(
                recipe,
                targets,
                plan,
                additions,
                complete,
                notes,
                unattributed=actual is not None
                and source == "recorded"
                and actual.has_unattributed_added_water,
            )

    original = ingredients.get("water_additions", [])
    if targets:
        notes.append(f"Known water targets (mg/L): {_ion_text(targets)}.")
    profiles = [entry.copy() for entry in original]
    for entry in profiles:
        entry.pop("amount", None)

    if volume > 0 and source == "recorded":
        notes.append("Used water composition is incomplete. Earlier amounts omitted.")
        if profiles:
            ingredients["water_additions"] = profiles
        return targets, False

    if all(ion in targets for ion in REQUIRED_WATER_IONS):
        ingredients["water_additions"] = [
            water_addition("Recipe water target", targets, volume)
        ]
        return targets, volume > 0
    if profiles and (len(profiles) == 1 or volume == 0):
        for entry in profiles:
            entry["amount"] = liters(volume)
        ingredients["water_additions"] = profiles
        notes.append("Water composition retained from the source recipe.")
        return targets, False
    if profiles:
        ingredients["water_additions"] = profiles
    notes.append(
        "Added-water volume cannot be represented with a complete compatible "
        "BeerJSON profile. Earlier amounts omitted."
    )
    return targets, False


def _non_grain_water_basis(
    plan: WaterPlan | None, actual: VolumeBalance | None, notes: list[str]
) -> tuple[float | None, str, dict[Vessel, float]]:
    if actual is not None and actual.total_water_l is not None:
        return (
            actual.total_water_l,
            "recorded",
            {
                "mash": actual.prepared_main_used_l,
                "sparge": actual.prepared_secondary_used_l,
            },
        )
    if actual is not None:
        notes.append("Complete added-water facts unavailable. Using the water plan.")
    if plan is not None:
        main = _planned_volume(plan, "mash")
        dilution = _planned_volume(plan, "sparge")
        if main is not None and dilution is not None:
            return main + dilution, "plan", {"mash": main, "sparge": dilution}
    return None, "plan", {}


def _non_grain_profiles(
    targets: Ions, used: dict[Vessel, float], calculated: CalculatedProfilesMgL
) -> tuple[list[tuple[WaterAdditionType, Ions]], bool]:
    additions: list[tuple[WaterAdditionType, Ions]] = []
    complete = True
    for vessel, volume in used.items():
        if volume == 0:
            continue
        concentration = (
            calculated.get("mash", {})
            if vessel == "mash"
            else calculated.get("sparge", {})
        )
        if any(ion not in concentration for ion in REQUIRED_WATER_IONS):
            complete = False
            continue
        profile = _reconcile(targets, concentration)
        if "potassium" not in concentration:
            profile.pop("potassium", None)
        name = "Main water" if vessel == "mash" else "Dilution or reserve water"
        additions.append((water_addition(name, profile, volume), profile))
    return additions, complete


def _apply_non_grain_profiles(
    recipe: RecipeType,
    targets: Ions,
    plan: WaterPlan,
    additions: list[tuple[WaterAdditionType, Ions]],
    complete: bool,
    notes: list[str],
    *,
    unattributed: bool,
) -> tuple[Ions, bool]:
    recipe["ingredients"]["water_additions"] = [row for row, _ in additions]
    notes.append(
        "Accepted calculated concentrations describe prepared water before "
        "ingredients and acid."
    )
    if not complete or unattributed:
        for row, _ in additions:
            row.pop("amount", None)
        notes.append("Used water composition is incomplete. Earlier amounts omitted.")
        return targets, False
    _note_salt_doses(plan, notes)
    first = additions[0][1]
    if all(profile == first for _, profile in additions):
        return first, True
    notes.append(
        "Used vessels have different profiles. Shared recipe targets retained."
    )
    return targets, True


def _apply_catalog_water(recipe: RecipeType, targets: Ions, notes: list[str]) -> bool:
    if not targets:
        return False
    notes.append(f"Known water targets (mg/L): {_ion_text(targets)}.")
    ingredients = recipe["ingredients"]
    original = ingredients.get("water_additions", [])
    if any(ion not in targets for ion in REQUIRED_WATER_IONS):
        notes.append(
            "Six ion concentrations are required per water addition. Original BeerJSON water retained."
        )
        return False
    if len(original) > 1:
        notes.append(
            "Original water additions retained because their volumes cannot be assigned to one shared target."
        )
        return False
    addition = water_addition("Recipe water target", targets, None)
    if original and "amount" in original[0]:
        addition["amount"] = original[0]["amount"]
    ingredients["water_additions"] = [addition]
    return True


def _vessel_profiles(
    recipe: RecipeType,
    targets: Ions,
    plan: WaterPlan,
    profiles: CalculatedProfilesMgL | None,
    actual: VolumeBalance | None,
    notes: list[str],
) -> Iterator[tuple[Vessel, Ions, float | None]]:
    calculated: CalculatedProfilesMgL = profiles if profiles is not None else {}
    for vessel in ("mash", "sparge"):
        if vessel == "mash" and actual is not None and actual.mash_water_unusable:
            continue
        planned = _planned_volume(plan, vessel)
        measured = None
        if actual is not None and not (
            vessel == "mash" and actual.mash_water_source == "plan"
        ):
            measured = (
                actual.mash_water_l if vessel == "mash" else actual.sparge_water_l
            )
        volume = planned if measured is None else measured
        if volume is not None:
            source = "plan" if measured is None else "recorded"
            notes.append(
                f"{vessel.capitalize()} water at 20 °C: {volume:g} L ({source})."
            )
            _apply_mash_volume(recipe, vessel, volume)
        elif vessel not in calculated:
            continue
        if volume == 0:
            continue
        concentration = (
            calculated.get("mash", {})
            if vessel == "mash"
            else calculated.get("sparge", {})
        )
        profile = _reconcile(targets, concentration)
        if profile:
            notes.append(
                f"{vessel.capitalize()} export water profile (mg/L): {_ion_text(profile)}."
            )
        yield vessel, profile, volume


def _note_salt_doses(plan: WaterPlan, notes: list[str]) -> None:
    for name, doses in sorted(plan.get("salt_additions", {}).items()):
        for vessel, dose in (
            ("mash", doses.get("mash")),
            ("sparge", doses.get("sparge")),
        ):
            if dose is not None:
                notes.append(
                    f"Original {vessel} salt dose for reference: {name}, {dose['value']:g} {dose['unit']}."
                )


def _ion_text(profile: Ions) -> str:
    return ", ".join(f"{ion} {profile[ion]:g}" for ion in ION_NAMES if ion in profile)
