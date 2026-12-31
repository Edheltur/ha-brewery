"""Serialize the read-only report for the requested batch revision."""

# ruff: noqa: TID252
from dataclasses import asdict
from typing import TYPE_CHECKING, cast

from ..documents.factual_ibu import project_factual_ibu
from ..documents.soda import soda_mixture, soda_water
from ..domain.efsm.brew_report import calculate_brew_report
from ..domain.efsm.journal import restore_stage
from ..domain.efsm.non_grain import is_non_grain
from .brew_state import started

if TYPE_CHECKING:
    from datetime import datetime

    from ..domain.storage.sqlite import StoredDocument
    from ..models.generated.batch import Batch
    from ..models.generated.brew import StartedBrew


def report_result(
    current: StoredDocument[Batch], observed_at: datetime
) -> dict[str, object]:
    """Project the current stored revision with time and unit metadata."""
    batch = current.payload
    brew = started(batch)
    report = calculate_brew_report(batch, brew, observed_at)
    payload = asdict(report)
    for field in (
        "prepared_main_used_l",
        "prepared_secondary_used_l",
        "has_unattributed_added_water",
    ):
        del payload["volumes"][field]
    if brew["recipe"]["beerjson"]["type"] == "soda":
        juice = bool(brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"])
        reading = soda_mixture(brew) if juice else soda_water(brew)
        payload["soda_mixture" if juice else "soda_water"] = (
            reading.to_dict() if reading is not None else None
        )
    elif not is_non_grain(brew):
        for field in (
            "thermal_stage",
            "has_transfer",
            "final_output_l",
            "final_output_issue",
            "planned_output_l",
            "output_delta_l",
            "initial_ratio_l_per_kg",
            "planned_initial_ratio_l_per_kg",
            "final_ratio_l_per_kg",
            "planned_final_ratio_l_per_kg",
        ):
            del payload["volumes"][field]
        payload["factual_ibu"] = project_factual_ibu(
            batch,
            cast("StartedBrew", batch["brew"]),
            restore_stage(brew).stage,
            observed_at=observed_at,
        )
    if report.mixed_series is None:
        del payload["mixed_series"]
    del payload["volumes"]["mash_water_unusable"]
    if report.volumes.mash_water_source is None:
        del payload["volumes"]["mash_water_source"]
    payload["wcf"] = [
        {
            **asdict(group),
            "samples": [asdict(sample) for sample in group.samples],
            "count": group.count,
            "average": group.average,
            "delta": group.delta,
            "minimum": group.minimum,
            "maximum": group.maximum,
        }
        for group in report.wcf
    ]
    if batch.get("hop_plan_at_start") == "plan":
        payload["planned_hops"] = [
            {"index": index, "name": hop["name"], "amount": hop["amount"]}
            for index, hop in enumerate(
                brew["recipe"]["beerjson"]["ingredients"].get("hop_additions", [])
            )
        ]
    return {
        "batch_id": batch["id"],
        "revision": current.revision,
        "observed_at": observed_at.isoformat(),
        **payload,
    }
