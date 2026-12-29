"""Resolve dry sugar inputs for the SMPH kettle balance."""

# ruff: noqa: TID252

from dataclasses import dataclass, field
from decimal import Decimal
from math import fsum, isfinite
from typing import TYPE_CHECKING

from ..density import extract_from_sg
from ..quantities import Mass, is_mass
from ..tempered_volumes import REFERENCE_TEMPERATURE_C, TemperedVolume
from .addition_timing import boil_addition_remaining
from .brew_report import extract_phase
from .extract_yield import (
    extract_after_changes,
    extract_potential_kg,
    wort_extract_kg,
    wort_sg,
)
from .transfer import transfer_pair

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from ...models.generated.brew import StartedBrew
    from ...models.generated.tempered_volume import TemperedVolumeType
    from ...models.generated.vendor.beerjson.fermentable import FermentableAdditionType
    from ...models.generated.vendor.beerjson.recipe import RecipeType
    from .pre_boil_context import Entry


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
    match amount["unit"]:
        case "mg":
            kilograms = float(Decimal(str(amount["value"])).scaleb(-6))
        case "g":
            kilograms = float(Decimal(str(amount["value"])).scaleb(-3))
        case _:
            kilograms = Mass(amount).magnitude_in("kg")
    extract = extract_potential_kg(
        {**ingredient, "amount": {"unit": "kg", "value": kilograms}}
    )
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


def _liters(value: TemperedVolumeType | None) -> float | None:
    if value is None:
        return None
    try:
        liters = TemperedVolume(value).liters_at(REFERENCE_TEMPERATURE_C)
    except ValueError:
        return None
    return liters if isfinite(liters) and liters >= 0 else None


def wort_withdrawals(entries: Sequence[Entry]) -> dict[str, float | None]:
    """Read legacy kettle withdrawals. Fermenter transfers are batch output."""
    return {
        entry["id"]: _liters(transfer_pair(entry))
        for entry in entries
        if entry["type"] == "transfer" and entry["stage"] != "transfer"
    }


def retained_pre_boil_sugar(
    brew: StartedBrew,
    entries: Sequence[Entry],
    losses: Mapping[str, float | None],
    volume_id: str | None,
    volume_l: float | None,
) -> float | None:
    """Track dissolved extract in collected wort around a measured checkpoint."""
    ingredients = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
    events: list[tuple[float | None, float, bool]] = []
    anchor = None
    boiling = False
    for entry in entries:
        if entry["id"] == volume_id:
            anchor = len(events)
        if entry["type"] == "transition" and entry["to"] == "boil":
            boiling = True
        if boiling:
            continue
        if entry["id"] in losses:
            loss = losses[entry["id"]]
            events.append((-loss if loss is not None else None, 0.0, True))
        if entry["type"] == "top_up_water_added":
            events.append((_liters(entry["volume"]), 0.0, False))
        if (
            entry["type"] != "ingredient_added"
            or entry["ingredient_kind"] != "fermentable"
            or entry["amount"]["value"] == 0
        ):
            continue
        index = entry["recipe_addition_index"]
        if not 0 <= index < len(ingredients):
            return None
        dose = dry_sugar({**ingredients[index], "amount": entry["amount"]})
        if dose is None:
            return None
        if dose.extract_kg and entry["stage"] in {"mashing", "lautering"}:
            # Sugar recovery from grain runoff cannot be established from its dose.
            return None
        events.append((dose.liters, dose.extract_kg, False))

    return _sugar_after_withdrawals(events, anchor, volume_l)


def _sugar_after_withdrawals(
    events: Sequence[tuple[float | None, float, bool]],
    anchor: int | None,
    volume_l: float | None,
) -> float | None:
    first = next((i for i, (_, mass, _) in enumerate(events) if mass), len(events))
    if not any(withdrawal and delta != 0 for delta, _, withdrawal in events[first:]):
        return fsum(mass for _, mass, _ in events)
    if volume_l is None or anchor is None:
        return None
    # Reconstruct the volume of the first relevant event from the checkpoint.
    first = min(first, anchor)
    preceding = [delta for delta, _, _ in events[first:anchor]]
    if any(delta is None for delta in preceding):
        return None
    volume = volume_l - fsum(delta for delta in preceding if delta is not None)
    if not isfinite(volume) or volume <= 0:
        return None
    return extract_after_changes(volume, 0.0, events[first:])


@dataclass(frozen=True, slots=True)
class PlannedSugar:
    """Sugar volume changes and extract partition for the authored plan."""

    boil_additions: tuple[tuple[float, float], ...]
    boil_extract_kg: float
    mash_extract_kg: float
    cooling: SugarDose
    late_l: float
    # Authored input identity is separate from the physical kettle balance.
    inputs: tuple[tuple[str, float | None, float, float], ...] = field(compare=False)

    @property
    def terminal_volumes(self) -> tuple[float, ...]:
        """Volume changes that dilute the dissolved components."""
        return tuple(v for v in (self.cooling.liters, self.late_l) if v)

    @property
    def added_during_boil_l(self) -> float:
        """Volume added between the pre- and post-boil checkpoints."""
        return fsum(liters for _, liters in self.boil_additions)


def planned_hot_balance(
    pre_boil_l: float | None, kettle_l: float, sugar: PlannedSugar
) -> tuple[float, float | None]:
    """Recover the end-of-boil volume and loss before cooling additions."""
    post_boil_l = kettle_l - sugar.cooling.liters
    evaporation_l = (
        pre_boil_l + sugar.added_during_boil_l - post_boil_l
        if pre_boil_l is not None
        else None
    )
    return post_boil_l, evaporation_l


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
    if sugar.mash_extract_kg:
        return None
    if not cooling.liters:
        return malt_gravity(post_boil_l, og, sugar.boil_extract_kg)
    if not isfinite(og) or not 1 <= og <= 1.5:
        return None
    total = wort_extract_kg(post_boil_l + cooling.liters, og, extract_from_sg(og))
    return wort_sg(post_boil_l, total - cooling.extract_kg - sugar.boil_extract_kg)


def planned_sugar(
    recipe: RecipeType,
    minutes: float,
    *,
    actual_boil_minutes: Mapping[int, float] | None = None,
) -> PlannedSugar | None:
    """Use the declared boil schedule, with cooling doses at cooling start."""
    inputs = []
    events = []
    boil_extract = []
    mash_extract = []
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
                mash_extract.append(dose.extract_kg)
            case "boil":
                if actual is None:
                    remaining = boil_addition_remaining(recipe, timing)
                    if remaining is None:
                        return None
                    actual = minutes - remaining / 60
                if not isfinite(actual) or not 0 <= actual <= minutes:
                    return None
                events.append((actual, dose.liters))
                boil_extract.append(dose.extract_kg)
            case "cooling":
                cooling.append(dose)
            case "outside":
                late.append(dose.liters)
            case _:
                return None
        inputs.append((phase, actual, dose.liters, dose.extract_kg or 0.0))
    try:
        return PlannedSugar(
            tuple(events),
            fsum(boil_extract),
            fsum(mash_extract),
            SugarDose(
                fsum(dose.liters for dose in cooling),
                fsum(dose.extract_kg for dose in cooling),
            ),
            fsum(late),
            tuple(inputs),
        )
    except OverflowError:
        return None
