"""Measure the 82 archived SMPH inputs against the current production kernel."""

import json
import sys
from dataclasses import replace
from pathlib import Path
from time import perf_counter_ns, process_time_ns

from custom_components.brewery.domain.calculations import hop_recommendation as hr
from custom_components.brewery.domain.calculations._smph_model import WorkBudget
from custom_components.brewery.domain.calculations.hot_wort_profile import (
    CoolingMethod,
    build_hot_profile,
)
from custom_components.brewery.domain.calculations.smph_forecast import (
    HopForm,
    HopPortion,
    HopUse,
)
from custom_components.brewery.domain.calculations.smph_kinetics import (
    prepare_hot_kinetics,
)


def inputs():
    """Read only the data and input construction from the historical stand."""
    source = Path("docs/hops/smph-grid-bench.md").read_text()
    boilerplate = source.split("\nC = ", 1)[1].split("\n\ndef pinned", 1)[0]
    namespace = {
        "hr": hr,
        "HopForm": HopForm,
        "HopPortion": HopPortion,
        "HopUse": HopUse,
        "CoolingMethod": CoolingMethod,
        "build_hot_profile": build_hot_profile,
        "prepare_hot_kinetics": prepare_hot_kinetics,
    }
    exec("C = " + boilerplate, namespace)  # noqa: S102 (local checked-in input definitions)
    return namespace


def _dose(value):
    return value.grams, getattr(value.forecast, "ibu_42", value.forecast)


def _column(value):
    if value is None:
        return None
    return value.reason, value.applicable, _dose(value.dose), value.scenario_forecast


def _run(data, name, operation, target):
    recipe, packages, actual, selected = data["data"](name)
    evaluations, cells = WorkBudget(100), WorkBudget(12000)
    wall, cpu = perf_counter_ns(), process_time_ns()
    context = data["context"](name, operation, cells)
    context = replace(context, refine_cells_per_minute=(128, 512))
    if operation == "P":
        result = hr.recommend_hop_doses(
            context, recipe, packages, budget=evaluations, cell_budget=cells
        )
        output = (
            result.direction,
            result.preferred_basis,
            result.target,
            _column(result.label),
            _column(result.aged),
            _dose(result.suggested),
        )
    else:
        result = hr.refine_hop_doses(
            context,
            actual,
            selected,
            tuple(row.grams for row in actual),
            target_ibu_42=target,
            budget=evaluations,
            cell_budget=cells,
        )
        output = result.reason, _dose(result.proposed or result.current)
    return {
        "name": name,
        "operation": operation,
        "cpu_ms": (process_time_ns() - cpu) / 1e6,
        "wall_ms": (perf_counter_ns() - wall) / 1e6,
        "evaluations": 100 - evaluations.remaining,
        "cells": 12000 - cells.remaining,
        "outcome": output,
    }


def _main():
    data = inputs()
    cases = data["cases"]
    operations = [(name, op) for name in cases for op in ("P", "R")]
    for index, volume in enumerate(data["extra_volumes"], 1):
        name = f"U{index}"
        base = cases["C1"]
        cases[name] = (*base[:2], volume, *base[3:])
        operations.append((name, "R"))
    targets = {
        name: data["context"](name, "P", WorkBudget(12000))
        .forecast(data["data"](name)[2])
        .ibu_42
        for name in cases
    }
    for turn in range(int(sys.argv[1]) if len(sys.argv) > 1 else 4):
        for name, operation in operations if turn % 2 == 0 else reversed(operations):
            row = _run(data, name, operation, targets[name])
            print(json.dumps({"turn": turn, **row}, default=str), flush=True)


if __name__ == "__main__":
    _main()
