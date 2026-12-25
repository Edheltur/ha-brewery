"""Derive preparation data from a started brew's snapshots."""

from copy import deepcopy
from math import fsum
from typing import TYPE_CHECKING, Literal

from ..quantities import Mass, is_mass  # noqa: TID252

if TYPE_CHECKING:
    from collections.abc import Iterator

    from ...models.generated.batch import Batch, Clarifications, WaterPlan  # noqa: TID252
    from ...models.generated.brew_context import (  # noqa: TID252
        BrewContext,
        Grain,
        Item,
        MillingItem,
        SaltAddition,
        Water,
    )
    from ...models.generated.recipe import Recipe  # noqa: TID252
    from ...models.generated.vendor.beerjson.fermentable import (  # noqa: TID252
        FermentableAdditionType,
    )
    from ...models.generated.vendor.beerjson.measureable_units import (  # noqa: TID252
        MassType,
    )


def _grain_additions(
    recipe: Recipe,
) -> Iterator[tuple[int, FermentableAdditionType, MassType]]:
    additions = recipe["beerjson"]["ingredients"]["fermentable_additions"]
    for index, addition in enumerate(additions):
        amount = addition["amount"]
        if addition["type"] == "grain" and is_mass(amount):
            yield index, addition, amount


def grain_mass_kg(recipe: Recipe) -> float:
    """Return the quantity of mass-based grain additions in kilograms."""
    return fsum(
        Mass(amount).magnitude_in("kg") for _, _, amount in _grain_additions(recipe)
    )


def grain_preparation_issues(
    recipe: Recipe,
) -> Iterator[tuple[int, FermentableAdditionType, str]]:
    """Identify the grain entries that cannot be represented in preparation."""
    for index, addition, amount in _grain_additions(recipe):
        name = addition["name"]
        if not name:
            yield (
                index,
                addition,
                f"Fermentable addition #{index + 1}: grain name is empty",
            )
        elif amount["value"] < 0:
            yield (
                index,
                addition,
                (
                    f"Fermentable addition #{index + 1} ({name!r}): grain mass is negative"
                ),
            )


def validate_grain_preparation(recipe: Recipe) -> None:
    """Reject grain entries that cannot be represented in the preparation context."""
    for _, _, message in grain_preparation_issues(recipe):
        raise ValueError(message)


def _eligible_for_milling(addition: FermentableAdditionType) -> bool:
    return addition.get("grain_group") != "flaked"


def milling_options(
    recipe: Recipe,
) -> Iterator[tuple[int, FermentableAdditionType, MassType]]:
    """Yield the indexed grain additions eligible for milling."""
    for index, addition, amount in _grain_additions(recipe):
        if _eligible_for_milling(addition):
            yield index, addition, amount


def grain_context(recipe: Recipe, clarifications: Clarifications) -> Grain:
    """Calculate weighing, milling and conditioning from the effective recipe."""
    selected = clarifications.get("milling_indices")
    indices = set(selected) if selected is not None else None
    items: list[Item] = []
    milling_items: list[MillingItem] = []
    for index, addition, amount in _grain_additions(recipe):
        mill = _eligible_for_milling(addition) and (indices is None or index in indices)
        item: Item = {"name": addition["name"], "mass": amount.copy(), "mill": mill}
        if "color" in addition:
            item["color"] = addition["color"].copy()
        items.append(item)
        if mill:
            milling_items.append({"name": addition["name"], "mass": amount.copy()})

    milling_mass = Mass(
        {
            "unit": "kg",
            "value": fsum(
                Mass(item["mass"]).magnitude_in("kg") for item in milling_items
            ),
        }
    )
    percentage = clarifications.get("grain_conditioning")
    grain: Grain = {
        "items": items,
        "total_mass": {
            "unit": "kg",
            "value": fsum(Mass(item["mass"]).magnitude_in("kg") for item in items),
        },
        "has_grain": bool(items),
        "requires_conditioning": False,
        "milling_items": milling_items,
        "milling_mass": milling_mass.to_dict(),
        "requires_milling": bool(milling_items),
    }
    if milling_items and percentage is not None and percentage["value"] > 0:
        grain["conditioning"] = {
            "percentage": percentage.copy(),
            "water_mass": (
                milling_mass.to("g") * (percentage["value"] / 100)
            ).to_dict(),
        }
        grain["requires_conditioning"] = True
    return grain


def _water_context(plan: WaterPlan) -> Water:
    water: Water = {"has_salt_additions": False}
    if "mash_water_volume" in plan:
        water["mash_volume"] = deepcopy(plan["mash_water_volume"])
    if "sparge_water_volume" in plan:
        water["sparge_volume"] = deepcopy(plan["sparge_water_volume"])
    if "salt_additions" in plan:
        additions: list[SaltAddition] = []
        for salt, doses in sorted(plan["salt_additions"].items()):
            portions: tuple[
                tuple[Literal["mash"], MassType | None],
                tuple[Literal["sparge"], MassType | None],
            ] = (("mash", doses.get("mash")), ("sparge", doses.get("sparge")))
            for vessel, mass in portions:
                if mass is not None and mass["value"] > 0:
                    additions.append(
                        {"salt": salt, "vessel": vessel, "mass": mass.copy()}
                    )
        water["salt_additions"] = additions
        water["has_salt_additions"] = bool(additions)
    return water


def build_brew_context(batch: Batch) -> BrewContext:
    """Project preparation facts from a batch with a frozen recipe."""
    brew = batch["brew"]
    if "recipe" not in brew:
        raise ValueError("Preparation context requires a started brew")
    clarifications = batch.get("clarifications", {})
    return {
        "grain": grain_context(brew["recipe"], clarifications),
        "water": _water_context(batch.get("water_plan", {})),
        "cooling": {
            "uses_immersion_chiller": clarifications.get("chiller_type") == "immersion",
        },
    }
