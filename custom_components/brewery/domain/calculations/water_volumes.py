"""Calculate water volume suggestions and validate explicit volumes."""

from math import fsum
from typing import TYPE_CHECKING, NamedTuple

from ..quantities import Volume  # noqa: TID252

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.recipe import Recipe
    from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
        VolumeType,
    )


class UnsupportedMashError(ValueError):
    """The recipe contains a mash step unsupported by batch planning."""


class WaterVolumeDefaults(NamedTuple):
    """Suggested volumes in liters, with None for missing recipe values."""

    mash_water_volume: float | None
    sparge_water_volume: float | None
    sparge_water_reserve_volume: float = 2


def water_volume_defaults(recipe: Recipe) -> WaterVolumeDefaults:
    """Derive complete volume suggestions from supported BeerJSON mash steps."""
    mash = recipe["beerjson"].get("mash")
    mash_amounts: list[float] = []
    sparge_amounts: list[float] = []
    mash_incomplete = sparge_incomplete = False
    for step in mash["mash_steps"] if mash is not None else ():
        kind = step["type"]
        if kind not in {"infusion", "temperature", "sparge"}:
            raise UnsupportedMashError(kind)
        amount = step.get("amount")
        if amount is None:
            mash_incomplete |= kind == "infusion"
            sparge_incomplete |= kind == "sparge"
        else:
            amounts = sparge_amounts if kind == "sparge" else mash_amounts
            amounts.append(Volume(amount).magnitude_in("l"))
    return WaterVolumeDefaults(
        fsum(mash_amounts) if mash_amounts and not mash_incomplete else None,
        fsum(sparge_amounts) if sparge_amounts and not sparge_incomplete else None,
    )


def liters(value: float) -> VolumeType:
    """Validate an explicit nonnegative volume in liters."""
    try:
        volume = Volume({"unit": "l", "value": value})
    except (TypeError, ValueError) as error:
        raise ValueError("Expected a finite nonnegative volume in liters") from error
    if value < 0:
        raise ValueError("Expected a finite nonnegative volume in liters")
    return volume.to_dict()
