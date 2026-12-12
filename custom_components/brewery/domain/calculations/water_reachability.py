"""Diagnose target concentrations with the standard salt forms."""

from typing import TYPE_CHECKING

from ..quantities import Volume  # noqa: TID252
from .salt_optimization import suggest_mineralization

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.ions import Ions
    from custom_components.brewery.models.generated.salts import SaltCatalog

_REFERENCE_VOLUME = Volume({"value": 10, "unit": "l"})
_STANDARD_FORMS = (
    "calcium_chloride_dihydrate",
    "calcium_sulfate_dihydrate",
    "magnesium_sulfate_heptahydrate",
    "sodium_bicarbonate",
    "sodium_chloride",
)
_TOLERANCE_MG_L = {
    "calcium": 5,
    "magnesium": 2,
    "sodium": 5,
    "chloride": 5,
    "sulfate": 5,
    "bicarbonate": 10,
}


def unreachable_ions(
    targets: Ions, catalog: SaltCatalog, volume: Volume = _REFERENCE_VOLUME
) -> Ions:
    """Return calculated concentrations for targets outside tolerance after weighing."""
    result = suggest_mineralization(
        volume, Volume({"value": 0, "unit": "l"}), targets, _STANDARD_FORMS, catalog
    ).mash
    if result is None:
        raise ValueError("Reachability requires a positive preparation volume")
    outside: Ions = {}
    for ion, deviation in result.deviations_mg_l.items():
        if abs(deviation) > _TOLERANCE_MG_L[ion]:
            outside[ion] = result.concentrations_mg_l[ion]
    return outside
