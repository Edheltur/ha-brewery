"""Explain unavailable analytical conclusions using stable domain codes."""

from typing import TYPE_CHECKING, Literal

from .report_measurements import sample_checkpoint_stage, uses_atomic_samples
from .report_models import ConclusionIssue

if TYPE_CHECKING:
    from ...models.generated.brew import StartedBrew  # noqa: TID252
    from ..density_pairs import ProfileWcf  # noqa: TID252
    from .report_measurements import BoilCheckpoint
    from .report_models import (
        Cause,
        Conclusion,
        ExtractBalance,
        Point,
        Reason,
        RecipeExtract,
        StageDuration,
        Subject,
        TemperaturePoint,
        VolumeBalance,
    )


def _reading_metrics(
    brew: StartedBrew, checkpoint: Literal["start", "end"]
) -> set[str]:
    stage = (
        (sample_checkpoint_stage(brew, "start") or "boil")
        if checkpoint == "start"
        else "boil"
    )
    metrics: set[str] = set()
    for entry in brew["journal"]:
        if entry["stage"] != stage or entry.get("checkpoint") != checkpoint:
            continue
        if entry["type"] == "measurement":
            metrics.add(entry["metric"])
        elif entry["type"] == "sample" and (
            "hydrometer" in entry or "refractometer" in entry
        ):
            metrics.add("density")
    return metrics


def _reading_cause(metrics: set[str], checkpoint: Literal["start", "end"]) -> Cause:
    subject: Subject = (
        "boil_start_readings" if checkpoint == "start" else "boil_end_readings"
    )
    return (
        "unusable_pair" if {"volume", "density"} <= metrics else "missing_fact",
        subject,
    )


def _potential_cause(potential: float | None, unconfirmed: bool) -> Cause:
    if unconfirmed:
        return "missing_fact", "fermentable_additions"
    if potential == 0:
        return "zero_denominator", "extract_potential"
    return "missing_characteristics", "extract_potential"


def report_issues(
    brew: StartedBrew,
    current: str,
    checkpoints: tuple[BoilCheckpoint, BoilCheckpoint],
    stages: list[StageDuration],
    volumes: VolumeBalance,
    extract: ExtractBalance,
    recipe: RecipeExtract,
    cooling: list[TemperaturePoint],
    cooling_rate: float | None,
    wcf: tuple[ProfileWcf, ...],
) -> list[ConclusionIssue]:
    """Explain only absent values and defer judgments on unfinished stages."""
    issues: list[ConclusionIssue] = []
    visited = {stage.stage: stage.finished for stage in stages}
    configured = {stage["name"] for stage in brew["process"]["stages"]}

    stages_for_point = {
        "mashing": "mashing",
        "boil_start": sample_checkpoint_stage(brew, "start") or "boil",
        "boil_end": "boil",
        "fermenters": "transfer",
        "cooling": "cooling",
    }

    def add(
        conclusion: Conclusion,
        point: Point,
        available: bool,
        cause: Cause,
        *,
        defer_missing: bool = True,
    ) -> None:
        if available:
            return
        stage = stages_for_point.get(point)
        if cause[0] != "not_applicable" and stage is not None:
            if stage not in configured or (
                stage not in visited and current == "cancelled"
            ):
                cause = "not_applicable", "stage"
            elif stage not in visited:
                cause = "future_stage", "stage"
            elif (
                defer_missing
                and not visited[stage]
                and point != "boil_start"
                and cause[0] == "missing_fact"
            ):
                cause = "stage_in_progress", "stage"
        issues.append(ConclusionIssue(conclusion, point, *cause))

    start = extract.boil_start
    end = extract.boil_end
    final = extract.fermenters_estimate
    start_metrics = _reading_metrics(brew, "start")
    end_metrics = _reading_metrics(brew, "end")
    start_cause = _reading_cause(start_metrics, "start")
    end_cause = _reading_cause(end_metrics, "end")
    density_cause = _fermenter_density_cause(brew, recipe)
    final_cause: Cause = (
        ("missing_fact", "transfer_volume")
        if volumes.transferred_l is None
        else density_cause
    )
    grain_cause: Cause
    if not recipe.grain_applicable:
        grain_cause = "not_applicable", "grist"
    elif recipe.unconfirmed_mash:
        grain_cause = "missing_fact", "grist"
    else:
        grain_cause = "missing_characteristics", "grist"

    later_unconfirmed = recipe.unconfirmed_mash or recipe.unconfirmed_later
    points: tuple[Point, Point, Point] = ("boil_start", "boil_end", "fermenters")
    for point, value, mass_cause, unconfirmed in zip(
        points,
        (start, end, final),
        (start_cause, end_cause, final_cause),
        (recipe.unconfirmed_mash, later_unconfirmed, later_unconfirmed),
        strict=True,
    ):
        add("extract_mass", point, value.mass_kg is not None, mass_cause)
        add(
            "efficiency",
            point,
            value.efficiency_pct is not None,
            mass_cause
            if value.mass_kg is None
            else _potential_cause(value.potential_kg, unconfirmed),
        )
        add(
            "specific_extract_yield",
            point,
            value.extract_kg_per_kg is not None,
            mass_cause
            if recipe.grain_applicable and value.mass_kg is None
            else grain_cause,
        )

    add(
        "final_density",
        "fermenters",
        final.density is not None,
        density_cause,
        defer_missing=False,
    )
    add(
        "density_deviation",
        "fermenters",
        extract.final_density_delta is not None,
        density_cause
        if final.density is None
        else ("missing_characteristics", "original_gravity"),
        defer_missing=False,
    )
    add(
        "efficiency_deviation",
        "fermenters",
        extract.brewhouse_efficiency_delta_pp is not None,
        final_cause
        if final.mass_kg is None
        else (
            _potential_cause(final.potential_kg, later_unconfirmed)
            if final.efficiency_pct is None
            else ("missing_characteristics", "planned_efficiency")
        ),
    )
    evaporation_cause: Cause = (
        "missing_fact",
        "boil_start_volume" if volumes.boil_start_l is None else "boil_end_volume",
    )
    volume_recorded = "volume" in (
        start_metrics if volumes.boil_start_l is None else end_metrics
    )
    add(
        "evaporation_balance",
        "boil_end",
        volumes.evaporation_balance_l is not None,
        evaporation_cause,
        defer_missing=not volume_recorded,
    )
    add(
        "evaporation_rate",
        "boil_end",
        volumes.evaporation_l_per_hour is not None,
        evaporation_cause
        if volumes.evaporation_balance_l is None
        else (
            "zero_denominator" if visited.get("boil") else "stage_in_progress",
            "boil_duration",
        ),
        defer_missing=not volume_recorded,
    )
    mash_water_cause: Cause = ("missing_fact", "mash_water")
    water_cause: Cause = (
        mash_water_cause
        if volumes.mash_water_l is None
        else ("missing_fact", "sparge_water")
    )
    add(
        "mash_water_ratio",
        "mashing",
        volumes.mash_water_l_per_kg is not None,
        mash_water_cause
        if recipe.grain_applicable and volumes.mash_water_l is None
        else grain_cause,
    )
    add("total_water", "boil_end", volumes.total_water_l is not None, water_cause)
    transfer_cause: Cause = (
        ("missing_fact", "transfer_volume")
        if volumes.transferred_l is None
        else ("zero_denominator", "transfer_volume")
    )
    add(
        "water_yield",
        "fermenters",
        volumes.water_yield_pct is not None,
        water_cause
        if volumes.total_water_l is None
        else ("zero_denominator", "recipe_water")
        if volumes.total_water_l == 0
        else transfer_cause,
    )
    add(
        "water_per_transferred_liter",
        "fermenters",
        volumes.water_l_per_transferred_l is not None,
        water_cause if volumes.total_water_l is None else transfer_cause,
    )
    add(
        "pre_boil_water_loss",
        "boil_start",
        extract.estimated_pre_boil_water_loss_kg is not None,
        start_cause if start.mass_kg is None else water_cause,
    )
    add(
        "unrecovered_mash_extract",
        "boil_start",
        extract.unrecovered_mash_extract_kg is not None,
        start_cause
        if start.mass_kg is None
        else _potential_cause(start.potential_kg, recipe.unconfirmed_mash),
    )
    start_checkpoint, end_checkpoint = checkpoints
    boil_added_cause = _potential_cause(None, recipe.unconfirmed_later)
    if start_checkpoint.order is None:
        boil_added_cause = start_cause
    elif end_checkpoint.order is None:
        boil_added_cause = end_cause
    add(
        "boil_added_extract",
        "boil_end",
        extract.boil_added_extract_kg is not None,
        boil_added_cause,
    )
    add(
        "boil_extract_balance",
        "boil_end",
        extract.boil_extract_balance_kg is not None,
        start_cause
        if start.mass_kg is None
        else end_cause
        if end.mass_kg is None
        else boil_added_cause,
    )
    add(
        "extract_left_out",
        "fermenters",
        extract.extract_left_out_of_fermenters_kg is not None,
        end_cause if end.mass_kg is None else final_cause,
    )
    add(
        "cooling_rate",
        "cooling",
        cooling_rate is not None,
        (
            "unusable_pair" if len(cooling) >= 2 else "missing_fact",
            "cooling_temperatures",
        ),
    )

    add("observed_wcf", "wort", bool(wcf), (_wcf_reason(brew), "wcf_samples"))
    return issues


def _fermenter_density_cause(brew: StartedBrew, recipe: RecipeExtract) -> Cause:
    if uses_atomic_samples(brew):
        if any(
            entry["type"] == "sample"
            and entry["stage"] == "transfer"
            and entry.get("checkpoint") == "end"
            and ("hydrometer" in entry or "refractometer" in entry)
            for entry in brew["journal"]
        ):
            return "unusable_pair", "fermenter_density"
        return "missing_fact", "fermenter_density"
    if recipe.changed_after_boil:
        return "wort_changed_after_boil", "fermenter_density"
    return "missing_fact", "boil_end_density"


def _wcf_reason(brew: StartedBrew) -> Reason:
    refractometers = {
        profile["name"]
        for profile in brew["instruments"]
        if profile["principle"] == "refractometer"
    }
    has_optical_reading = has_link = False
    for entry in brew["journal"]:
        if entry["type"] == "measurement" and entry["metric"] == "density":
            has_optical_reading |= entry["instrument"] in refractometers
            has_link |= "paired_with" in entry
        elif entry["type"] == "sample":
            has_optical_reading |= "refractometer" in entry
            has_link |= (
                "refractometer" in entry
                and "hydrometer" in entry
                and not entry.get("wcf_pair_broken", False)
            )
    wcf_reason: Reason = "not_applicable"
    if has_optical_reading:
        wcf_reason = "unusable_pair" if has_link else "missing_fact"
    return wcf_reason
