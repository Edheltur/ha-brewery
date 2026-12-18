"""Serialize the read-only report for the requested batch revision."""

# ruff: noqa: TID252
from dataclasses import asdict
from typing import TYPE_CHECKING

from ..domain.efsm.brew_report import calculate_brew_report
from .brew_state import started

if TYPE_CHECKING:
    from datetime import datetime

    from ..domain.storage.sqlite import StoredDocument
    from ..models.generated.batch import Batch


def report_result(
    current: StoredDocument[Batch], observed_at: datetime
) -> dict[str, object]:
    """Project the current stored revision with time and unit metadata."""
    batch = current.payload
    report = calculate_brew_report(batch, started(batch), observed_at)
    payload = asdict(report)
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
    return {
        "batch_id": batch["id"],
        "revision": current.revision,
        "observed_at": observed_at.isoformat(),
        **payload,
    }
