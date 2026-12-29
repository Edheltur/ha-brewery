"""Resolve dry sugar inputs for the SMPH kettle balance."""

# ruff: noqa: TID252

from dataclasses import dataclass
from math import fsum, isfinite
from typing import TYPE_CHECKING

from ..density import extract_from_sg
from ..quantities import Mass, is_mass
from .addition_timing import boil_addition_remaining
from .brew_report import extract_phase
from .extract_yield import extract_potential_kg, wort_extract_kg, wort_sg

if TYPE_CHECKING:
    from collections.abc import Mapping

    from ...models.generated.vendor.beerjson.fermentable import FermentableAdditionType
    from ...models.generated.vendor.beerjson.recipe import RecipeType


@dataclass(frozen=True, slots=True)
class SugarDose:
    """Volume at 20 °C and dissolved extract from one dose."""

    liters: float
    extract_kg: float


def dry_sugar(ingredient: FermentableAdditionType) -> SugarDose | None:
    """Use BeerJSON sugar as the declaration of a pure dry product."""
    amount = ingredient["amount"]
    if amount["value"] == 0:
        return SugarDose(0.0, 0.0)
    if ingredient["type"] != "sugar" or not is_mass(amount):
        return None
    kilograms = Mass(amount).magnitude_in("kg")
    extract = extract_potential_kg(ingredient)
    if not isfinite(kilograms) or kilograms <= 0 or extract is None:
        return None
    return SugarDose(0.63 * kilograms, extract)


def malt_gravity(volume_l: float, sg: float, sugar_kg: float) -> float | None:
    """Remove only dissolved sugar extract from a normalized wort state."""
    if sugar_kg == 0:
        return sg
    if not isfinite(sg) or not 1 <= sg <= 1.5:
        return None
    total = wort_extract_kg(volume_l, sg, extract_from_sg(sg))
    return wort_sg(volume_l, total - sugar_kg)


@dataclass(frozen=True, slots=True)
class PlannedSugar:
    """Sugar volume changes and extract partition for the authored plan."""

    boil_additions: tuple[tuple[float, float], ...]
    hot_extract_kg: float
    cooling: SugarDose
    late_l: float

    @property
    def terminal_volumes(self) -> tuple[float, ...]:
        """Volume changes that dilute the dissolved components."""
        return tuple(v for v in (self.cooling.liters, self.late_l) if v)

    @property
    def added_during_boil_l(self) -> float:
        """Volume added between the pre- and post-boil checkpoints."""
        return fsum(liters for _, liters in self.boil_additions)


def hot_gravity(post_boil_l: float, og: float, sugar: PlannedSugar) -> float | None:
    """Project authored total SG back from cooling start to end of boil."""
    cooling = sugar.cooling
    if not cooling.liters:
        return og
    if not isfinite(og) or not 1 <= og <= 1.5:
        return None
    total = wort_extract_kg(post_boil_l + cooling.liters, og, extract_from_sg(og))
    return wort_sg(post_boil_l, total - cooling.extract_kg)


def hot_malt_gravity(
    post_boil_l: float, og: float, sugar: PlannedSugar
) -> float | None:
    """Use authored OG, with cooling sugar present only in its own checkpoint."""
    cooling = sugar.cooling
    if not cooling.liters:
        return malt_gravity(post_boil_l, og, sugar.hot_extract_kg)
    if not isfinite(og) or not 1 <= og <= 1.5:
        return None
    total = wort_extract_kg(post_boil_l + cooling.liters, og, extract_from_sg(og))
    return wort_sg(post_boil_l, total - cooling.extract_kg - sugar.hot_extract_kg)


def planned_sugar(
    recipe: RecipeType,
    minutes: float,
    *,
    actual_boil_minutes: Mapping[int, float] | None = None,
) -> PlannedSugar | None:
    """Use the declared boil schedule, with cooling doses at cooling start."""
    events = []
    hot_extract = []
    cooling = []
    late = []
    for index, ingredient in enumerate(recipe["ingredients"]["fermentable_additions"]):
        if ingredient["type"] == "grain" or ingredient["amount"]["value"] == 0:
            continue
        timing = ingredient.get("timing", {})
        actual = (
            actual_boil_minutes.get(index) if actual_boil_minutes is not None else None
        )
        phase = "boil" if actual is not None else extract_phase(timing)
        dose = dry_sugar(ingredient)
        if dose is None:
            return None
        match phase:
            case "mashing":
                hot_extract.append(dose.extract_kg)
            case "boil":
                if actual is None:
                    remaining = boil_addition_remaining(recipe, timing)
                    if remaining is None:
                        return None
                    actual = minutes - remaining / 60
                if not 0 <= actual <= minutes:
                    return None
                events.append((actual, dose.liters))
                hot_extract.append(dose.extract_kg)
            case "cooling":
                cooling.append(dose)
            case "outside":
                late.append(dose.liters)
            case _:
                return None
    return PlannedSugar(
        tuple(events),
        fsum(hot_extract),
        SugarDose(
            fsum(dose.liters for dose in cooling),
            fsum(dose.extract_kg for dose in cooling),
        ),
        fsum(late),
    )
