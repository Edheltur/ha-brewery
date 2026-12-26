"""Plan kettle volume from the fermenter target and absolute V20 residue."""

# Relative imports also work in the release ZIP.
# ruff: noqa: TID252
from typing import TYPE_CHECKING

from ..quantities import Volume

if TYPE_CHECKING:
    from ...models.generated.vendor.beerjson.measureable_units import VolumeType


def planned_post_boil_l(
    scaled_batch_size: VolumeType, residual_l: float | None
) -> float:
    """Return the plan's post-boil liters using the already scaled target."""
    target = Volume(scaled_batch_size).magnitude_in("l")
    return target if residual_l is None else target + residual_l
