"""Calculate the mineral profile of a prepared vessel of reverse-osmosis water."""

from collections.abc import Mapping
from decimal import ROUND_HALF_UP, Context, Decimal
from math import fsum, isfinite
from typing import TYPE_CHECKING, Literal, NamedTuple

if TYPE_CHECKING:
    from collections.abc import Iterable

    from custom_components.brewery.models.generated.ions import Ions
    from custom_components.brewery.models.generated.salts import SaltCatalog

    from ..quantities import Volume  # noqa: TID252

_SALT_MASS_STEP = Decimal("0.01")
type Ion = Literal[
    "calcium", "magnesium", "sodium", "chloride", "sulfate", "bicarbonate", "potassium"
]
REQUIRED_WATER_IONS: tuple[Ion, ...] = (
    "calcium",
    "magnesium",
    "sodium",
    "chloride",
    "sulfate",
    "bicarbonate",
)

ION_NAMES: tuple[Ion, ...] = (*REQUIRED_WATER_IONS, "potassium")
POTASSIUM_BICARBONATE = "potassium_bicarbonate"


def salt_available(name: str, targets: Ions | None) -> bool:
    """Only enable potassium bicarbonate for a declared potassium target."""
    return name != POTASSIUM_BICARBONATE or (
        targets is not None and "potassium" in targets
    )


class Mineralization(NamedTuple):
    """Positive weighed masses in g and ion concentrations and deviations in mg/L."""

    masses_g: dict[str, float]
    concentrations_mg_l: Ions
    deviations_mg_l: dict[Ion, float]


def _calculate_mineralization(
    liters: float,
    decimal_masses_g: Iterable[tuple[str, Decimal]],
    catalog: SaltCatalog,
    targets: Ions | None,
) -> Mineralization | None:
    if liters < 0:
        raise ValueError("Preparation volume cannot be negative")
    if liters == 0:
        return None

    salts = {salt["name"]: salt["ions"] for salt in catalog["salts"]}
    masses_g: dict[str, float] = {}
    contributions: list[tuple[Ions, float]] = []
    dosing = Context(rounding=ROUND_HALF_UP)
    for name, decimal_grams in decimal_masses_g:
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
    if targets is not None and "potassium" in targets:
        concentrations["potassium"] = concentration("potassium")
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
    *,
    sparge_reserve_volume: Volume | None = None,
) -> MineralizationPlan:
    """Apply the same doses per liter to each vessel and round by vessel."""
    available = {salt["name"] for salt in catalog["salts"] if salt["ions"] is not None}
    for name, dose in doses.items():
        if name not in available or not salt_available(name, targets):
            raise ValueError(f"No ion contributions for salt form: {name}")
        if not isfinite(dose) or dose < 0:
            raise ValueError(
                f"Expected a finite nonnegative dose for salt form: {name}"
            )

    # Keep the sparge sum and dose product decimal until the masses are rounded.
    arithmetic = Context(prec=36)
    mash_liters = Decimal(str(mash_volume.magnitude_in("l")))
    sparge_liters = Decimal(str(sparge_preparation_volume.magnitude_in("l")))
    if sparge_reserve_volume is not None:
        reserve_liters = Decimal(str(sparge_reserve_volume.magnitude_in("l")))
        sparge_liters = arithmetic.add(sparge_liters, reserve_liters)

    def prepare(decimal_liters: Decimal) -> Mineralization | None:
        liters = float(decimal_liters)
        if not isfinite(liters):
            raise ValueError("Preparation volume must be finite")
        return _calculate_mineralization(
            liters,
            (
                (name, arithmetic.multiply(Decimal(str(float(dose))), decimal_liters))
                for name, dose in doses.items()
            ),
            catalog,
            targets,
        )

    return MineralizationPlan(prepare(mash_liters), prepare(sparge_liters), dict(doses))
