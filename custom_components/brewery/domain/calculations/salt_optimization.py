"""Fit salt doses to target concentrations for reverse-osmosis water."""

from collections.abc import Sequence
from math import isfinite
from typing import TYPE_CHECKING

import daqp  # type: ignore[import-not-found]
import numpy as np
from numpy.typing import NDArray

from .mineralization import (
    ION_NAMES,
    MineralizationPlan,
    calculate_mineralization_plan,
    salt_available,
)

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.ions import Ions
    from custom_components.brewery.models.generated.salts import SaltCatalog

    from ..quantities import Volume  # noqa: TID252

_TARGET_SCALE_FLOOR = 10.0
_SOLVER_TOLERANCE = 1e-10
_OPTIMALITY_TOLERANCE = 1e-8


class SaltOptimizationError(RuntimeError):
    """DAQP did not return a usable optimum for the salt doses."""


def suggest_mineralization(
    mash_volume: Volume,
    sparge_preparation_volume: Volume,
    targets: Ions,
    preferred_forms: Sequence[str],
    catalog: SaltCatalog,
    *,
    sparge_reserve_volume: Volume | None = None,
) -> MineralizationPlan:
    """Fit one dose per salt and calculate both profiles from their weighed masses."""
    doses = _fit_salt_doses(targets, preferred_forms, catalog)

    return calculate_mineralization_plan(
        mash_volume,
        sparge_preparation_volume,
        doses,
        catalog,
        targets,
        sparge_reserve_volume=sparge_reserve_volume,
    )


def _fit_salt_doses(
    targets: Ions, preferred_forms: Sequence[str], catalog: SaltCatalog
) -> dict[str, float]:
    if not targets:
        raise ValueError("At least one ion target is required")
    ions_with_targets = [ion for ion in ION_NAMES if ion in targets]
    target_values = [targets[ion] for ion in ions_with_targets]
    if any(not isfinite(value) or value < 0 for value in target_values):
        raise ValueError("Ion targets must be finite and nonnegative")

    by_name = {salt["name"]: salt for salt in catalog["salts"]}
    selected: dict[str, tuple[str, Ions]] = {}
    for name in preferred_forms:
        if name not in by_name:
            raise ValueError(f"Unknown salt form: {name}")
        salt = by_name[name]
        ions = salt["ions"]
        if ions is not None and salt_available(name, targets):
            selected.setdefault(salt["base_salt_name"], (name, ions["values"]))

    target = np.array(target_values, dtype=np.float64)
    scale = np.maximum(target, _TARGET_SCALE_FLOOR)
    columns = [
        (name, [values.get(ion, 0) for ion in ions_with_targets])
        for name, values in sorted(selected.values())
    ]
    # A salt with no effect on any target can be assigned a zero dose.
    columns = [(name, values) for name, values in columns if any(values)]
    if not columns:
        return {}

    matrix = np.array([values for _, values in columns], dtype=np.float64).T
    matrix = matrix / scale[:, None]
    # Rescale variables to unit peak column contribution without changing the objective.
    column_scale = np.max(matrix, axis=0)
    weights = _solve_doses(matrix / column_scale, target / scale) / column_scale
    if not np.all(np.isfinite(weights)):
        raise SaltOptimizationError("Salt doses are not finite")
    return {
        name: float(weight)
        for (name, _), weight in zip(columns, weights, strict=True)
        if weight > 0
    }


def _solve_doses(
    matrix: NDArray[np.float64], target: NDArray[np.float64]
) -> NDArray[np.float64]:
    size = matrix.shape[1]
    result: tuple[NDArray[np.float64], float, int, object] = daqp.solve(
        2 * (matrix.T @ matrix),
        -2 * (matrix.T @ target),
        np.empty((0, size), dtype=np.float64),
        np.full(size, np.inf, dtype=np.float64),
        np.zeros(size, dtype=np.float64),
        np.zeros(size, dtype=np.intc),
        primal_tol=_SOLVER_TOLERANCE,
        dual_tol=_SOLVER_TOLERANCE,
        eta_prox=_SOLVER_TOLERANCE,
    )
    weights, _, status, _ = result
    if status != 1:
        raise SaltOptimizationError(f"DAQP failed with status {status}")
    if not np.all(np.isfinite(weights)) or np.any(weights < -_SOLVER_TOLERANCE):
        raise SaltOptimizationError("DAQP returned infeasible salt doses")

    weights = np.maximum(weights, 0)
    # Check KKT against the least-squares residual, before rounding any masses.
    residual = matrix @ weights - target
    objective = float(residual @ residual)
    gradient = 2 * (matrix.T @ residual)
    if (
        not isfinite(objective)
        or objective > float(target @ target) + _OPTIMALITY_TOLERANCE
        or np.any(gradient < -_OPTIMALITY_TOLERANCE)
        or np.any(np.abs(weights * gradient) > _OPTIMALITY_TOLERANCE)
    ):
        raise SaltOptimizationError("DAQP did not minimize the salt objective")
    return weights
