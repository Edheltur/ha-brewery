"""Calculate the mineral profile of a prepared vessel of reverse-osmosis water."""

from collections.abc import Mapping
from decimal import ROUND_HALF_UP, Context, Decimal
from math import fsum, isfinite
from typing import TYPE_CHECKING, Literal, NamedTuple

from ..quantities import Mass  # noqa: TID252

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.ions import Ions
    from custom_components.brewery.models.generated.salts import SaltCatalog

    from ..quantities import Volume  # noqa: TID252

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


class MineralizationPlan(NamedTuple):
    """Doses in g/L and profiles from the rounded masses for both vessels."""

    mash: Mineralization | None
    sparge: Mineralization | None
    doses_g_l: dict[str, float]


def calculate_mineralization_plan(
    mash_volume: Volume,
    sparge_preparation_volume: Volume,
    doses: Mapping[str, float],
    catalog: SaltCatalog,
    targets: Ions | None = None,
) -> MineralizationPlan:
    """Apply the same doses per liter to each vessel and round by vessel."""
    available = {salt["name"] for salt in catalog["salts"] if salt["ions"] is not None}
    for name, dose in doses.items():
        if name not in available:
            raise ValueError(f"No ion contributions for salt form: {name}")
        if not isfinite(dose) or dose < 0:
            raise ValueError(
                f"Expected a finite nonnegative dose for salt form: {name}"
            )

    def prepare(volume: Volume) -> Mineralization | None:
        liters = volume.magnitude_in("l")
        return calculate_mineralization(
            volume,
            {
                name: Mass({"value": dose * liters, "unit": "g"})
                for name, dose in doses.items()
            },
            catalog,
            targets,
        )

    return MineralizationPlan(
        prepare(mash_volume), prepare(sparge_preparation_volume), dict(doses)
    )
