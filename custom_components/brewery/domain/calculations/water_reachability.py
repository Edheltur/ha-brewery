"""Diagnose target concentrations with the standard salt forms."""

from json import loads
from pathlib import Path
from typing import TYPE_CHECKING

from ..quantities import Volume  # noqa: TID252
from .mineralization import POTASSIUM_BICARBONATE
from .salt_optimization import suggest_mineralization

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.ions import Ions
    from custom_components.brewery.models.generated.salts import SaltCatalog

    from .mineralization import Mineralization

_REFERENCE_VOLUME = Volume({"value": 10, "unit": "l"})
_STANDARD_FORMS = (
    "calcium_chloride_dihydrate",
    "calcium_sulfate_dihydrate",
    "magnesium_sulfate_heptahydrate",
    "sodium_bicarbonate",
    "sodium_chloride",
)
# Shared with the batch plan presentation, which compares the actual vessel profiles.
_TOLERANCE_MG_L: dict[str, int] = loads(
    Path(__file__).with_name("water_tolerances.json").read_text(encoding="utf-8")
)


def unreachable_ions(
    targets: Ions, catalog: SaltCatalog, volume: Volume = _REFERENCE_VOLUME
) -> Ions:
    """Return calculated concentrations for targets outside tolerance after weighing."""
    forms: tuple[str, ...] = _STANDARD_FORMS
    if "potassium" in targets and any(
        salt["name"] == POTASSIUM_BICARBONATE for salt in catalog["salts"]
    ):
        forms = (*forms, POTASSIUM_BICARBONATE)
    result = suggest_mineralization(
        volume, Volume({"value": 0, "unit": "l"}), targets, forms, catalog
    ).mash
    if result is None:
        raise ValueError("Reachability requires a positive preparation volume")
    return ions_outside_tolerance(result)


def ions_outside_tolerance(result: Mineralization) -> Ions:
    """Find targets missed by the actual rounded mineralization."""
    outside: Ions = {}
    for ion, deviation in result.deviations_mg_l.items():
        if abs(deviation) > _TOLERANCE_MG_L[ion]:
            outside[ion] = result.concentrations_mg_l[ion]
    return outside
