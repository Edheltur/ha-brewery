"""Verify new boundary confirmations against independent kinetic integration."""

import unittest
from dataclasses import replace
from decimal import Decimal
from unittest.mock import patch

from custom_components.brewery.domain.calculations import hop_recommendation as hr
from custom_components.brewery.domain.calculations._smph_model import WorkBudget
from custom_components.brewery.domain.calculations.smph_kinetics import Transition
from custom_components.brewery.domain.calculations.smph_search import (
    Root,
    SearchUnavailable,
)
from scripts import benchmark_smph_grid as bench
from tests.test_smph_kinetics import _reference


def _control_root(context, row, target, step):
    # These four inputs have one addition at minute zero, without withdrawal.
    # RK4 supplies the chemical response and contact time independently of
    # either kinetic grid. Retain the production concentration/IBU model.
    a, b, _, effective = _reference(context.profile, 0, step_limit=step)
    original, *remaining = context.kinetics.boundaries
    boundary = replace(
        original,
        to_end=Transition(a, b),
        effective_minutes=effective,
        time_indicator=0,
    )
    reference = replace(
        context,
        kinetics=replace(context.kinetics, boundaries=(boundary, *remaining)),
    )

    def residual(grams):
        return reference.forecast((replace(row, grams=grams),)).ibu_42 - target

    low, high = 20.0, 45.0
    assert residual(low) < 0 < residual(high)
    for _ in range(52):
        middle = (low + high) / 2
        if residual(middle) < 0:
            low = middle
        else:
            high = middle
    return high, residual(40)


class GridBoundaryTest(unittest.TestCase):
    def test_new_boundary_confirmations_preserve_unrounded_proofs(self):
        data = bench.inputs()
        cases = data["cases"]
        cases["U5"] = (*cases["C1"][:2], data["extra_volumes"][4], *cases["C1"][3:])
        cases["U6"] = (*cases["C1"][:2], data["extra_volumes"][5], *cases["C1"][3:])
        for name in ("B9", "B10", "U5", "U6"):
            with self.subTest(name=name):
                self._check_boundary(data, name)

    def _check_boundary(self, data, name):
        recipe, packages, actual, _ = data["data"](name)
        label = name.startswith("B")
        operation = "P" if label else "R"
        plan = data["context"](name, "P", WorkBudget(12000))
        context = data["context"](name, operation, WorkBudget(12000))
        target = plan.forecast(recipe if label else actual).ibu_42
        (row,) = (
            hr._package_rows(recipe, packages, as_labeled=True) if label else actual
        )
        coarse, _ = _control_root(context, row, target, 0.001)
        mass, cap_residual = _control_root(context, row, target, 0.0005)
        margin = 2e-10
        self.assertLess(abs(coarse - mass), margin)
        self.assertEqual(mass < (40 if label else 30.95), name in ("B9", "U5"))

        results = []
        search = hr.find_closest_hop_scale

        def observe(*args, **kwargs):
            result = search(*args, **kwargs)
            results.append(result)
            return result

        with patch.object(hr, "find_closest_hop_scale", side_effect=observe):
            measured = bench._run(data, name, operation, target)
        root = results[0]
        if name == "B10":
            self.assertEqual(root, SearchUnavailable.UNREACHABLE)
            self.assertLess(cap_residual, 0)
            return

        assert isinstance(root, Root)
        low, high = (
            float(end) * row.grams for end in (root.bracket.low, root.bracket.high)
        )
        self.assertLessEqual(low, mass - margin)
        self.assertGreaterEqual(high, mass + margin)
        self.assertLessEqual(high - low, 0.01)
        self.assertGreaterEqual(root.residual.low, Decimal("-0.01"))
        self.assertLessEqual(root.residual.high, Decimal("0.01"))
        direct = context.forecast((replace(row, grams=root.factor * row.grams),))
        self.assertLessEqual(abs(direct.ibu_42 - target), 0.01)
        self.assertEqual(
            measured["outcome"][-1][0], ({"B9": 40.0, "U5": 30.9, "U6": 31.0}[name],)
        )
