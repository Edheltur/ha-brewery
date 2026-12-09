"""Diagnostic summaries of a six-ion water profile in mg/L."""

from math import isfinite
from typing import TYPE_CHECKING

from typing_extensions import TypedDict

if TYPE_CHECKING:
    from ...models.generated.ions import Ions  # noqa: TID252


class WaterDiagnostics(TypedDict, total=False, closed=True):
    """Metrics available from the known concentrations."""

    total: float
    ratio: float
    alkalinity: float
    chloride_sulfate: float


def water_diagnostics(values: Ions) -> WaterDiagnostics:
    """Calculate mineral totals, sulfate-to-chloride ratio and Kolbach RA."""
    result: WaterDiagnostics = {}
    calcium, magnesium = values.get("calcium"), values.get("magnesium")
    sodium, bicarbonate = values.get("sodium"), values.get("bicarbonate")
    chloride, sulfate = values.get("chloride"), values.get("sulfate")
    known = [
        value
        for value in (calcium, magnesium, sodium, chloride, sulfate, bicarbonate)
        if value is not None
    ]
    if len(known) == 6 and isfinite(total := sum(known)):
        result["total"] = total

    if chloride is not None and sulfate is not None:
        if isfinite(combined := chloride + sulfate):
            result["chloride_sulfate"] = combined
        if chloride > 0 and isfinite(ratio := sulfate / chloride):
            result["ratio"] = ratio

    if calcium is not None and magnesium is not None and bicarbonate is not None:
        # Convert bicarbonate and hardness to CaCO₃ equivalents before Kolbach's correction.
        alkalinity = (
            bicarbonate * (50 / 61)
            - calcium * (50 / (20.04 * 3.5))
            - magnesium * (50 / (12.15 * 7))
        )
        if isfinite(alkalinity):
            result["alkalinity"] = alkalinity
    return result
