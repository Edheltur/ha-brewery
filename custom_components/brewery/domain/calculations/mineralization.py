"""Calculate the mineral profile of a prepared vessel of reverse-osmosis water."""

from collections.abc import Mapping
from decimal import ROUND_HALF_UP, Context, Decimal
from math import fsum, isfinite
from typing import TYPE_CHECKING, Literal, NamedTuple

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.ions import Ions
    from custom_components.brewery.models.generated.salts import SaltCatalog

    from ..quantities import Mass, Volume  # noqa: TID252

_SALT_MASS_STEP = Decimal("0.01")
type Ion = Literal[
    "calcium", "magnesium", "sodium", "chloride", "sulfate", "bicarbonate"
]
ION_NAMES: tuple[Ion, ...] = (
    "calcium",
    "magnesium",
    "sodium",
    "chloride",
    "sulfate",
    "bicarbonate",
)


class Mineralization(NamedTuple):
    """Positive weighed masses in g and ion concentrations and deviations in mg/L."""

    masses_g: dict[str, float]
    concentrations_mg_l: Ions
    deviations_mg_l: dict[Ion, float]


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
    contributions: list[tuple[Ions, float]] = []
    dosing = Context(rounding=ROUND_HALF_UP)
    for name, mass in masses.items():
        decimal_grams = mass.decimal_magnitude_in("g")
        if decimal_grams < 0:
            raise ValueError(f"Salt mass cannot be negative: {name}")
        # A mass already expressed in whole hundredths needs no quantization.
        exponent = decimal_grams.as_tuple().exponent
        if isinstance(exponent, int) and exponent < -2:
            decimal_grams = dosing.quantize(decimal_grams, _SALT_MASS_STEP)
        grams = float(decimal_grams)
        if not isfinite(grams):
            raise ValueError(f"Salt mass in grams must be finite: {name}")
        if grams == 0:
            continue
        if name not in salts:
            raise ValueError(f"Unknown salt form: {name}")
        ions = salts[name]
        if ions is None:
            raise ValueError(f"Ion contributions are unknown for salt form: {name}")
        masses_g[name] = grams
        contributions.append((ions["values"], grams))

    def concentration(ion: Ion) -> float:
        return (
            fsum(values.get(ion, 0) * grams for values, grams in contributions) / liters
        )

    concentrations: Ions = {
        "calcium": concentration("calcium"),
        "magnesium": concentration("magnesium"),
        "sodium": concentration("sodium"),
        "chloride": concentration("chloride"),
        "sulfate": concentration("sulfate"),
        "bicarbonate": concentration("bicarbonate"),
    }
    deviations = {
        ion: concentrations[ion] - targets[ion]
        for ion in ION_NAMES
        if targets is not None and ion in targets
    }
    return Mineralization(masses_g, concentrations, deviations)
