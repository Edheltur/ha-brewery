"""Derive preparation data from a started brew's snapshots."""

from math import fsum
from typing import TYPE_CHECKING, Literal, TypeIs, get_args

from ...models.generated.vendor.beerjson.measureable_units import (  # noqa: TID252
    MassUnitType,
)
from ..quantities import Mass  # noqa: TID252

if TYPE_CHECKING:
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
    from ...models.generated.vendor.beerjson.measureable_units import (  # noqa: TID252
        MassType,
        VolumeType,
    )

_MASS_UNITS = frozenset(get_args(MassUnitType.__value__))


def _is_mass(amount: MassType | VolumeType) -> TypeIs[MassType]:
    return amount["unit"] in _MASS_UNITS


def _grain_context(recipe: Recipe, clarifications: Clarifications) -> Grain:
    additions = recipe["beerjson"]["ingredients"]["fermentable_additions"]
    selected = clarifications.get("milling_indices")
    indices = set(selected) if selected is not None else None
    items: list[Item] = []
    milling_items: list[MillingItem] = []
    for index, addition in enumerate(additions):
        amount = addition["amount"]
        if addition["type"] != "grain" or not _is_mass(amount):
            continue
        items.append({"name": addition["name"], "mass": amount.copy()})
        if addition.get("grain_group") != "flaked" and (
            indices is None or index in indices
        ):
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
        water["mash_volume"] = plan["mash_water_volume"].copy()
    if "sparge_water_volume" in plan:
        water["sparge_volume"] = plan["sparge_water_volume"].copy()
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
        "grain": _grain_context(brew["recipe"], clarifications),
        "water": _water_context(batch.get("water_plan", {})),
        "cooling": {
            "uses_immersion_chiller": clarifications.get("chiller_type") == "immersion",
        },
    }
