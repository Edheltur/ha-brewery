"""Measure planning CPU and elapsed time on deterministic kernel inputs."""

import argparse
import json
import platform
from dataclasses import replace
from statistics import median
from time import perf_counter, process_time

from custom_components.brewery.domain.calculations.hop_recommendation import (
    PlanningForecast,
    recommend_hop_doses,
)
from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    build_hot_profile,
)
from custom_components.brewery.domain.calculations.smph_kinetics import (
    prepare_hot_kinetics,
)
from tests.test_hop_recommendation import _HOPS, _PACKAGE


def run(case: str, search: bool, budget: int) -> str:
    """Run one kernel workload and report its outcome."""
    recipe = (_HOPS, replace(_HOPS, minute=30, grams=4))
    packages = (_PACKAGE, replace(_PACKAGE, retention=0.85))
    method = CoolingMethod.PLATE
    refinement: tuple[int, ...] = ()
    if case == "many_packages":
        recipe = tuple(replace(_HOPS, minute=minute, grams=3) for minute in range(24))
        packages = tuple(replace(_PACKAGE, retention=0.7 + i / 100) for i in range(24))
    elif case == "saturation":
        recipe = (replace(_HOPS, grams=600), recipe[1])
    elif case == "slow_search":
        recipe = (replace(_HOPS, alpha=0.0001, beta=0),)
        packages = (replace(_PACKAGE, alpha=0.0001, beta=0, retention=0.8),)
        method = CoolingMethod.IMMERSION
        refinement = (512,)
    profile = build_hot_profile(
        boil_minutes=60,
        post_boil_l=25,
        evaporation_l_hour=0,
        method=method,
        event_minutes=tuple(row.minute for row in recipe),
    )
    context = PlanningForecast(
        profile, prepare_hot_kinetics(profile), 1.05, refine_cells_per_minute=refinement
    )
    if not search:
        dose = context.manual(recipe, packages, tuple(row.grams for row in recipe))
        return type(dose.forecast).__name__
    result = recommend_hop_doses(context, recipe, packages, budget=budget)
    return "/".join(
        "absent" if column is None else str(column.reason or "confirmed")
        for column in (result.label, result.aged)
    )


def main() -> None:
    """Print one JSON record per workload and operation."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--budget", type=int, default=200)
    parser.add_argument("--repeats", type=int, default=5)
    options = parser.parse_args()
    if options.budget < 1 or options.repeats < 1:
        parser.error("budget and repeats must be positive")
    print(
        json.dumps({"machine": platform.machine(), "python": platform.python_version()})
    )
    for case in ("ordinary", "many_packages", "saturation", "slow_search"):
        for search in (False, True):
            wall = []
            cpu = []
            for _ in range(options.repeats):
                start_wall, start_cpu = perf_counter(), process_time()
                outcome = run(case, search, options.budget)
                wall.append((perf_counter() - start_wall) * 1000)
                cpu.append((process_time() - start_cpu) * 1000)
            print(
                json.dumps(
                    {
                        "case": case,
                        "operation": "search" if search else "preview",
                        "budget": options.budget,
                        "repeats": options.repeats,
                        "outcome": outcome,
                        "cpu_ms_median": round(median(cpu), 2),
                        "cpu_ms_max": round(max(cpu), 2),
                        "wall_ms_median": round(median(wall), 2),
                        "wall_ms_max": round(max(wall), 2),
                    }
                )
            )


if __name__ == "__main__":
    main()
