"""Domain values calculated for the actual brew report."""

from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

if TYPE_CHECKING:
    from ...models.generated.brew import BoilConditions, IngredientAdded  # noqa: TID252
    from ..density_pairs import ProfileWcf  # noqa: TID252
    from .final_volume import VolumeIssue


Conclusion = Literal[
    "extract_mass",
    "extract_potential",
    "efficiency",
    "specific_extract_yield",
    "final_density",
    "physical_transfer",
    "initial_hydromodule",
    "density_deviation",
    "efficiency_deviation",
    "evaporation_balance",
    "evaporation_rate",
    "pre_boil_water_loss",
    "mash_water_ratio",
    "total_water",
    "water_yield",
    "water_per_transferred_liter",
    "unrecovered_mash_extract",
    "boil_added_extract",
    "boil_extract_balance",
    "extract_left_out",
    "cooling_rate",
    "observed_wcf",
]
Reason = Literal[
    "not_applicable",
    "future_stage",
    "stage_in_progress",
    "missing_fact",
    "unusable_pair",
    "wort_changed_after_boil",
    "missing_characteristics",
    "zero_denominator",
]
Subject = Literal[
    "stage",
    "boil_start_readings",
    "heat_start_volume",
    "heat_end_volume",
    "thermal_volume_pair",
    "thermal_duration",
    "initial_ingredient_mass",
    "boil_end_readings",
    "boil_start_volume",
    "boil_end_volume",
    "boil_end_density",
    "transfer_volume",
    "final_wort_volume",
    "confirmed_og_basis",
    "separate_portion_gravities",
    "added_water",
    "fermenter_density",
    "extract_potential",
    "fermentable_additions",
    "grist",
    "original_gravity",
    "planned_efficiency",
    "boil_duration",
    "recipe_water",
    "mash_water",
    "sparge_water",
    "cooling_temperatures",
    "wcf_samples",
]
Point = Literal["mashing", "boil_start", "boil_end", "fermenters", "cooling", "wort"]
Cause = tuple[Reason, Subject]


@dataclass(frozen=True, slots=True)
class ConclusionIssue:
    """Unavailable result and the prerequisite that prevents it."""

    conclusion: Conclusion
    point: Point
    reason: Reason
    subject: Subject


@dataclass(frozen=True, slots=True)
class VolumeBalance:
    """Measured volumes in liters at 20 °C and their derived ratios."""

    mash_water_l: float | None
    sparge_water_l: float | None
    boil_top_up_l: float | None
    total_water_l: float | None
    boil_start_l: float | None
    planned_boil_start_l: float | None
    boil_start_delta_l: float | None
    boil_end_l: float | None
    transferred_l: float | None
    residual_l: float | None
    planned_transfer_l: float | None
    transfer_delta_l: float | None
    water_yield_pct: float | None
    mash_water_l_per_kg: float | None
    water_l_per_transferred_l: float | None
    pre_boil_volume_difference_l: float | None
    post_boil_volume_difference_l: float | None
    transferred_wort_pct: float | None
    evaporation_balance_l: float | None
    evaporation_l_per_hour: float | None
    evaporation_pct_per_hour: float | None
    mash_water_source: Literal["plan", "recorded"] | None = None
    mash_water_unusable: bool = False
    has_transfer: bool = False
    thermal_stage: Literal["boil", "heating"] | None = None
    final_output_l: float | None = None
    final_output_issue: VolumeIssue | None = None
    planned_output_l: float | None = None
    output_delta_l: float | None = None
    prepared_main_used_l: float = 0
    prepared_secondary_used_l: float = 0
    has_unattributed_added_water: bool = False
    initial_ratio_l_per_kg: float | None = None
    planned_initial_ratio_l_per_kg: float | None = None
    final_ratio_l_per_kg: float | None = None
    planned_final_ratio_l_per_kg: float | None = None


@dataclass(frozen=True, slots=True)
class Density:
    """Comparable SG 20/20 and degrees Plato."""

    sg: float
    plato: float


@dataclass(frozen=True, slots=True)
class ExtractPoint:
    """Extract derived from a compatible pair or homogeneous-wort estimate."""

    density: Density | None
    mass_kg: float | None
    potential_kg: float | None
    efficiency_pct: float | None
    extract_kg_per_kg: float | None


@dataclass(frozen=True, slots=True)
class ExtractBalance:
    """Water losses and extract quantities derived from measured wort."""

    boil_start: ExtractPoint
    boil_end: ExtractPoint
    fermenters_estimate: ExtractPoint
    grain_kg: float | None
    estimated_pre_boil_water_loss_kg: float | None
    estimated_pre_boil_water_loss_kg_per_kg: float | None
    unrecovered_mash_extract_kg: float | None
    pre_boil_extract_kg_per_kg: float | None
    boil_added_extract_kg: float | None
    boil_extract_balance_kg: float | None
    extract_left_out_of_fermenters_kg: float | None
    target_density: Density | None
    final_density_delta: Density | None
    planned_brewhouse_efficiency_pct: float | None
    brewhouse_efficiency_delta_pp: float | None


@dataclass(frozen=True, slots=True)
class StageDuration:
    """Actual elapsed time and the pinned plan, when available."""

    stage: str
    entered_at: str
    elapsed_seconds: float
    finished: bool
    planned_seconds: int | None
    delta_seconds: float | None


@dataclass(frozen=True, slots=True)
class TemperaturePoint:
    """A cooling temperature at the recorded observation time."""

    occurred_at: str
    temperature_c: float


@dataclass(frozen=True, slots=True)
class PhPoint:
    """An actual pH observation."""

    occurred_at: str
    stage: str
    ph: float


@dataclass(frozen=True, slots=True)
class DensityPoint:
    """An observation with an independently normalized result."""

    occurred_at: str
    stage: str
    density: Density | None


@dataclass(frozen=True, slots=True)
class BrewReport:
    """Actual balances, observations and time series for one brew revision."""

    stage: str
    elapsed_seconds: float
    stages: list[StageDuration]
    volumes: VolumeBalance
    extract: ExtractBalance
    use_prechiller: bool | None
    chiller_type: Literal["immersion", "counterflow", "plate", "none"] | None
    cooling_target_c: float | None
    cooling_c_per_minute: float | None
    cooling: list[TemperaturePoint]
    ph: list[PhPoint]
    density: list[DensityPoint]
    additions: list[IngredientAdded]
    boil_conditions: list[BoilConditions]
    wcf: tuple[ProfileWcf, ...]
    conclusion_issues: list[ConclusionIssue]
    start_before_heating: bool
    mixed_series: list[str] | None = None


@dataclass(frozen=True, slots=True)
class RecipeExtract:
    """Known recipe extract inputs and relevant unconfirmed additions."""

    grain_kg: float | None
    mash_potential_kg: float | None
    kettle_potential_kg: float | None
    transferred_potential_kg: float | None
    boil_added_kg: float | None
    unconfirmed_mash: bool
    unconfirmed_later: bool
    grain_applicable: bool
    post_boil_added_kg: float | None
    pre_boil_added_material: bool
    final_scope_changed: bool
