"""Calculate the mineral profile of a prepared vessel of reverse-osmosis water."""

from collections.abc import Mapping
from decimal import ROUND_HALF_UP, Decimal
from math import fsum
from typing import TYPE_CHECKING, NamedTuple, cast

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.ions import Ions
    from custom_components.brewery.models.generated.salts import SaltCatalog

    from ..quantities import Mass, Volume  # noqa: TID252

_IONS = ("calcium", "magnesium", "sodium", "chloride", "sulfate", "bicarbonate")
_SALT_MASS_STEP = Decimal("0.01")


class Mineralization(NamedTuple):
    """Positive weighed masses in g and ion concentrations and deviations in mg/L."""

    masses_g: dict[str, float]
    concentrations_mg_l: dict[str, float]
    deviations_mg_l: dict[str, float]


def calculate_mineralization(
    volume: Volume,
    masses: Mapping[str, Mass],
    catalog: SaltCatalog,
    targets: Ions | None = None,
) -> Mineralization | None:
    """Calculate using rounded masses by salt form and the full preparation volume."""
    liters = volume.magnitude_in("l")
    if liters < 0:
        raise ValueError("Preparation volume cannot be negative")
    if liters == 0:
        return None

    salts = {salt["name"]: salt["ions"] for salt in catalog["salts"]}
    masses_g: dict[str, float] = {}
    ion_masses: dict[str, list[float]] = {ion: [] for ion in _IONS}
    for name, mass in masses.items():
        grams = mass.magnitude_in("g")
        if grams < 0:
            raise ValueError(f"Salt mass cannot be negative: {name}")
        decimal_grams = Decimal(str(grams))
        exponent = decimal_grams.as_tuple().exponent
        if isinstance(exponent, int) and exponent < -2:
            grams = float(
                decimal_grams.quantize(_SALT_MASS_STEP, rounding=ROUND_HALF_UP)
            )
        if grams == 0:
            continue
        if name not in salts:
            raise ValueError(f"Unknown salt form: {name}")
        ions = salts[name]
        if ions is None:
            raise ValueError(f"Ion contributions are unknown for salt form: {name}")
        masses_g[name] = grams
        for ion, coefficient in cast("Mapping[str, float]", ions["values"]).items():
            ion_masses[ion].append(coefficient * grams)

    concentrations = {ion: fsum(values) / liters for ion, values in ion_masses.items()}
    target_values = cast("Mapping[str, float]", targets) if targets is not None else {}
    deviations = {
        ion: concentrations[ion] - target for ion, target in target_values.items()
    }
    return Mineralization(masses_g, concentrations, deviations)
