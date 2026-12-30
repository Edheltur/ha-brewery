"""Independent root-selection controls and integration with the SMPH forecast."""

import unittest
from dataclasses import replace
from decimal import Decimal
from fractions import Fraction
from itertools import pairwise
from unittest.mock import patch

from custom_components.brewery.domain.calculations import smph_search
from custom_components.brewery.domain.calculations._smph_ibu_bounds import (
    Enclosure,
    gravity_bounds,
    prepare_forecast_bounds,
)
from custom_components.brewery.domain.calculations._smph_interval import Interval
from custom_components.brewery.domain.calculations._smph_model import WorkBudget
from custom_components.brewery.domain.calculations.hot_wort_profile import CoolingMethod
from custom_components.brewery.domain.calculations.smph_forecast import HopForm
from custom_components.brewery.domain.calculations.smph_kinetic_bounds import (
    HotKineticBounds,
    prepare_hot_kinetic_bounds,
)
from custom_components.brewery.domain.calculations.smph_search import (
    Root,
    SearchUnavailable,
    find_closest_hop_scale,
    search_closest,
)
from tests.test_smph_forecast import _HOPS, _kettle

P = Interval.point


class SearchTest(unittest.TestCase):
    def search(self, enclose, nominal, **options):
        inputs = {
            "target": 0.0,
            "anchor": 1.0,
            "upper": 2.0,
            "scaled_grams": P(1),
            "budget": 200,
        }
        inputs.update(options)
        return search_closest(enclose, nominal, **inputs)

    def test_inclusive_unrounded_mass_and_residual_limits(self):
        for width, low, high, direct, accepted in (
            ("0.01", "-0.01", "0.01", "0.01", True),
            ("0.01", "-0.01", "0.01", "-0.01", True),
            ("0.01000001", "-0.004", "0.004", "0.004", False),
            ("0.01", "-0.01000001", "0.004", "0.004", False),
            ("0.01", "-0.004", "0.01000001", "-0.004", False),
            ("0.01", "-0.004", "0.004", "0.01000001", False),
            ("0.01", "-0.004", "0.004", "-0.01000001", False),
        ):
            with self.subTest(width=width, low=low, high=high, direct=direct):
                search = smph_search._Search(
                    lambda _: None,
                    lambda _, direct=direct: Fraction(direct),
                    P(0),
                    P(0),
                    P(Decimal(width) * 64),
                    WorkBudget(10),
                    None,
                    None,
                )
                point = Enclosure(Interval(Decimal(low), Decimal(high)), P(1))
                root = search.verify(0, smph_search._Box(0, 1 / 64), point)
                self.assertEqual(root is not None, accepted)

    def test_search_continues_when_rounding_is_ambiguous(self):
        exact = Decimal("30.9501")
        visited = []

        def accepts(root):
            bracket = root.bracket
            visited.append(bracket)
            return bracket.high < Decimal("30.95") or bracket.low >= Decimal("30.95")

        def enclose(k):
            slope = (
                Interval(Decimal("0.8"), Decimal("1.2"))
                if k.high - k.low > Decimal("0.003")
                else P(1)
            )
            return Enclosure(k - P(exact), slope)

        result = self.search(
            enclose,
            lambda k: Fraction(k) - Fraction(exact),
            anchor=30.9,
            upper=62,
            accepts=accepts,
        )
        self.assertIsInstance(result, Root)
        self.assertLessEqual(result.bracket.low, exact)
        self.assertGreaterEqual(result.bracket.high, exact)
        self.assertGreaterEqual(result.bracket.low, Decimal("30.95"))
        self.assertTrue(
            any(bracket.low < Decimal("30.95") <= bracket.high for bracket in visited)
        )

    def test_tolerance_is_not_evidence_of_a_root(self):
        tiny = Decimal(1) / 2048
        self.assertEqual(
            self.search(lambda _: Enclosure(P(tiny), P(0)), lambda _: float(tiny)),
            SearchUnavailable.UNREACHABLE,
        )
        self.assertEqual(
            self.search(
                lambda _: Enclosure(Interval(-tiny, tiny), P(0)),
                lambda _: float(tiny),
                budget=2,
            ),
            SearchUnavailable.BUDGET,
        )

    def test_uncertain_anchor_on_plateau_and_proven_exclusion(self):
        bounds = Interval(Decimal("0.9"), Decimal("1.1"))
        for value, expected in (
            (0, SearchUnavailable.UNCONFIRMED),
            (1, SearchUnavailable.UNREACHABLE),
        ):
            with self.subTest(value=value):
                self.assertEqual(
                    self.search(
                        lambda _, value=value: Enclosure(P(value), P(0)),
                        lambda _, value=value: float(value),
                        anchor_bounds=bounds,
                    ),
                    expected,
                )

    def test_exact_tie(self):
        for orientation in (1, -1):
            with self.subTest(orientation=orientation):

                def enclose(k, orientation=orientation):
                    return Enclosure(
                        (k - P(".75")) * (k - P("1.25")) * P(orientation),
                        (P(2) * k - P(2)) * P(orientation),
                    )

                result = self.search(
                    enclose,
                    lambda k, orientation=orientation: (
                        (k - 0.75) * (k - 1.25) * orientation
                    ),
                )
                assert isinstance(result, Root)
                self.assertEqual(result.factor, 0.75)

    def test_plateau_boundary_and_expansion(self):
        result = self.search(lambda _: Enclosure(P(0), P(0)), lambda _: 0.0)
        assert isinstance(result, Root)
        self.assertEqual(result.factor, 1)
        for root, expand in ((0, False), (2, False), (4, True)):
            result = self.search(
                lambda k, root=root: Enclosure(k - P(root), P(1)),
                lambda k, root=root: k - root,
                expand=expand,
            )
            assert isinstance(result, Root)
            self.assertEqual(result.factor, root)

    def test_tangency_without_sign_evidence_remains_unconfirmed(self):
        def enclosure(k):
            return Enclosure((k - P(".75")) * (k - P(".75")), P(2) * k - P("1.5"))

        result = self.search(enclosure, lambda k: (k - 0.75) ** 2)
        assert isinstance(result, Root)
        self.assertEqual(result.factor, 0.75)
        # Exact zero now proves the sampled tangency. With even a small
        # outward uncertainty at the same point there is no such witness.
        spread = Interval(Decimal("-.000000000001"), Decimal(".000000000001"))
        result = self.search(
            lambda k: Enclosure(enclosure(k).ibu + spread, enclosure(k).slope),
            lambda k: (k - 0.75) ** 2,
        )
        self.assertIn(result, (SearchUnavailable.UNCONFIRMED, SearchUnavailable.BUDGET))

    def test_unresolved_nearer_interval_blocks_farther_root(self):
        calls = []

        def enclose(k):
            calls.append(k)
            if k.low < 1 and k.high <= 1:
                return Enclosure(P(3) * (k - P(".75")), P(3))
            return Enclosure(P("1.75") - k, P(-1))

        def nominal(k):
            return 1.75 - k if k >= 1 else None

        # The farther shell has a genuine root when searched on its own.
        far = self.search(
            lambda k: enclose(k + P(1)),
            lambda k: nominal(k + 1),
            anchor=0,
            upper=1,
        )
        assert isinstance(far, Root)
        self.assertLessEqual(far.bracket.low, Decimal(".75"))
        self.assertGreaterEqual(far.bracket.high, Decimal(".75"))
        calls.clear()
        result = self.search(enclose, nominal, anchor=0.625, upper=1, expand=True)
        self.assertEqual(result, SearchUnavailable.UNCONFIRMED)
        self.assertIn(Interval(Decimal(0), Decimal(1)), calls)
        self.assertTrue(all(k.high <= 1 for k in calls))

    def test_ambiguous_midpoint_preserves_a_monotone_bracket(self):
        from custom_components.brewery.domain.calculations._smph_model import WorkBudget

        root = Decimal(".75")
        spread = Decimal(1) / 2**20
        for direction in (1, -1):
            with self.subTest(direction=direction):
                calls = []
                budget = WorkBudget(8)

                def enclosure(k, calls=calls, direction=direction):
                    calls.append(k)
                    return Enclosure(
                        P(direction) * (k - P(root)) + Interval(-spread, spread),
                        P(direction),
                    )

                def nominal(k, calls=calls, direction=direction):
                    calls.append(k)
                    return direction * (Decimal(k) - root)

                def applicable(k, calls=calls):
                    calls.append(k)
                    return True

                result = self.search(
                    enclosure,
                    nominal,
                    applicable=applicable,
                    anchor=0,
                    upper=1.5,
                    budget=budget,
                )
                assert isinstance(result, Root)
                self.assertLessEqual(result.bracket.low, root - spread)
                self.assertGreaterEqual(result.bracket.high, root + spread)
                self.assertLessEqual(
                    result.bracket.high - result.bracket.low, Decimal(".01")
                )
                self.assertEqual(8 - budget.remaining, len(calls))
                self.assertIn(result.bracket, calls)
                self.assertIn(result.factor, calls)
                self.assertEqual(
                    self.search(
                        enclosure,
                        nominal,
                        applicable=lambda _: False,
                        anchor=0,
                        upper=1.5,
                        budget=100,
                    ),
                    SearchUnavailable.UNCONFIRMED,
                )

    def test_proven_anchor_tangency(self):
        result = self.search(
            lambda k: Enclosure((k - P(1)) * (k - P(1)), P(2) * (k - P(1))),
            lambda k: (k - 1) ** 2,
        )
        assert isinstance(result, Root)
        self.assertEqual(result.factor, 1)

    def test_variable_cooling_refinement_confirms_unrounded_mass(self):
        from custom_components.brewery.domain.calculations.smph_forecast import (
            BatchForecast,
            forecast_batch,
        )
        from custom_components.brewery.domain.calculations.smph_kinetics import (
            prepare_hot_kinetics,
        )

        profile = _kettle()
        forecast = forecast_batch(
            profile, prepare_hot_kinetics(profile), (replace(_HOPS, grams=15),), og=1.05
        )
        assert isinstance(forecast, BatchForecast)
        args = {
            "og": 1.05,
            "target": forecast.ibu_42,
            "anchor": 1,
            "upper": 2,
            "budget": 1500,
        }
        result = find_closest_hop_scale(
            profile, (_HOPS,), (True,), refine_cells_per_minute=(128, 512), **args
        )
        assert isinstance(result, Root)
        self.assertLessEqual(result.bracket.low, Decimal("0.75"))
        self.assertGreaterEqual(result.bracket.high, Decimal("0.75"))
        self.assertLessEqual(
            (result.bracket.high - result.bracket.low) * 20, Decimal(".01")
        )
        self.assertLessEqual(
            max(abs(result.residual.low), abs(result.residual.high)), Decimal(".01")
        )
        recalculated = forecast_batch(
            profile,
            prepare_hot_kinetics(profile),
            (replace(_HOPS, grams=20 * result.factor),),
            og=1.05,
        )
        assert isinstance(recalculated, BatchForecast)
        self.assertLessEqual(abs(recalculated.ibu_42 - forecast.ibu_42), 0.01)

    def test_uncertainty_can_force_search_from_128_to_512(self):
        from custom_components.brewery.domain.calculations.hot_wort_profile import (
            TemperatureSample,
            build_hot_profile,
        )
        from custom_components.brewery.domain.calculations.smph_kinetics import (
            prepare_hot_kinetics,
        )

        profile = build_hot_profile(
            boil_minutes=20,
            post_boil_l=20,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            event_minutes=(10,),
            samples=(TemperatureSample(21, 50),),
        )
        hop = replace(_HOPS, minute=10)
        evaluations, cells = WorkBudget(100), WorkBudget(12_000)
        cells.spend(1)
        kinetics = prepare_hot_kinetics(profile, budget=cells)
        preparation = 12_000 - cells.remaining
        self.assertGreater(preparation, 1)
        cache = {}
        work = []
        charged = []

        def track_bounds(profile, *, cells_per_minute, cell_budget):
            before = cells.remaining
            bounds = prepare_hot_kinetic_bounds(
                profile, cells_per_minute=cells_per_minute, cell_budget=cell_budget
            )
            charged.append(before - cells.remaining)
            return bounds

        def search_on_grid(enclose, nominal, **options):
            self.assertIs(options["budget"], evaluations)
            before = evaluations.remaining
            found = search_closest(enclose, nominal, **options)
            self.assertGreater(before, evaluations.remaining)
            work.append((evaluations.remaining, cells.remaining))
            return found if len(work) >= 3 else SearchUnavailable.UNCONFIRMED

        options = {
            "og": 1.05,
            "target": 0,
            "anchor": 1,
            "upper": 2,
            "kinetics": kinetics,
            "budget": evaluations,
            "cell_budget": cells,
            "kinetic_bounds": cache,
            "refine_cells_per_minute": (128, 512),
        }
        with (
            patch.object(smph_search, "search_closest", side_effect=search_on_grid),
            patch.object(
                smph_search,
                "prepare_hot_kinetic_bounds",
                side_effect=track_bounds,
            ) as prepare,
        ):
            self.assertEqual(
                find_closest_hop_scale(profile, (hop,), (True,), **options),
                SearchUnavailable.UNREACHABLE,
            )
            after_first = cells.remaining
            self.assertEqual(
                find_closest_hop_scale(
                    profile, (replace(hop, retention=0.8),), (True,), **options
                ),
                SearchUnavailable.UNREACHABLE,
            )
        self.assertEqual(
            [call.kwargs["cells_per_minute"] for call in prepare.call_args_list],
            [32, 128, 512],
        )
        for call in prepare.call_args_list:
            self.assertIs(call.kwargs["cell_budget"], cells)
        self.assertEqual(cells.remaining, after_first)
        self.assertEqual(12_000 - after_first, preparation + sum(charged))
        for spent, grid in zip(charged, (32, 128, 512), strict=True):
            self.assertGreaterEqual(spent, grid)
        self.assertGreater(after_first, 0)
        self.assertTrue(all(b[0] < a[0] for a, b in pairwise(work)))
        self.assertGreater(work[0][1], work[1][1])
        self.assertGreater(work[1][1], work[2][1])
        self.assertEqual(work[2][1], work[3][1])
        for counter, allowance in (("cell_budget", 1), ("budget", 1)):
            with self.subTest(counter=counter):
                limits = {
                    **options,
                    "kinetic_bounds": {},
                    "budget": WorkBudget(100),
                    "cell_budget": WorkBudget(12_000),
                }
                limits[counter] = WorkBudget(allowance)
                self.assertEqual(
                    find_closest_hop_scale(profile, (hop,), (True,), **limits),
                    SearchUnavailable.BUDGET,
                )

    def test_group_load_forecast_and_slope_against_exact_added_polyphenols(self):
        profile = _kettle()
        hops = replace(_HOPS, alpha=0, beta=0)
        bounds = prepare_hot_kinetic_bounds(profile)
        assert isinstance(bounds, HotKineticBounds)
        model = prepare_forecast_bounds(profile, bounds, (hops,), (True,), og=1.0)
        assert model is not None
        # Exact model reduces to the polyphenol term.
        slope = (
            Fraction(50)
            / Fraction("69.68")
            * Fraction("0.03066")
            * Fraction("0.0056")
            * 800
        )
        enclosed = model.enclose(Interval(Decimal(0), Decimal(2)))
        assert enclosed is not None
        self.assertLessEqual(enclosed.slope.low, slope)
        self.assertGreaterEqual(enclosed.slope.high, slope)
        self.assertEqual(enclosed.ibu.low, 0)
        target = float(slope) * 0.75
        result = find_closest_hop_scale(
            profile,
            (hops,),
            (True,),
            og=1.0,
            target=target,
            anchor=1,
            upper=2,
            budget=2000,
        )
        assert isinstance(result, Root)
        self.assertLessEqual(abs(result.factor - 0.75) * 20, 0.001)

    def test_gravity_jump_and_cap(self):
        og = P(1.116)
        self.assertEqual(gravity_bounds(P(30), og), P(1))
        ambiguous = gravity_bounds(Interval(Decimal("29.98"), Decimal("30.02")), og)
        self.assertEqual(ambiguous.high, 1)
        self.assertLess(ambiguous.low, Decimal("0.99964"))
        self.assertEqual(gravity_bounds(P(40), og), gravity_bounds(P(50), og))

    def test_saturated_group_against_independent_analytic_derivative(self):
        from math import exp, log

        profile = _kettle(method=CoolingMethod.PLATE)
        kinetics = prepare_hot_kinetic_bounds(profile)
        assert isinstance(kinetics, HotKineticBounds)
        adjustable = replace(_HOPS, grams=100, beta=0, reference_loss=0)
        fixed = replace(adjustable, grams=50, form=HopForm.CONE)
        model = prepare_forecast_bounds(
            profile,
            kinetics,
            (adjustable, fixed),
            (True, False),
            og=1.05,
            post_boil_ph=5.0,
        )
        assert model is not None
        box = model.enclose(Interval(Decimal("0.9"), Decimal("1.1")))
        assert box is not None
        t = kinetics.boundaries[0].transition
        for k in (0.9, 1.0, 1.1):
            # Below saturation H=x; here x=200+400*k and H follows
            # the original exponential law, independent of the recurrence.
            x = 200 + 400 * k
            c = -log(1 - 200 / 580) / 200
            dissolved = 580 * (1 - exp(-c * x))
            dissolved_slope = 580 * c * exp(-c * x) * 400
            scale = 50 / 69.68
            age = 0.65 + 0.35 * exp(-0.073 * 6)
            polyphenols = scale * 0.03066 * 0.0056 / 25
            malt = 19 * 0.05 * (1 + 1.7348 * 0.75 / 0.70)
            # At pH 5 the kettle oAA coefficient is positive; separate
            # the pellet and cone shares and differentiate their quotient.
            fraction = 400 * k / x
            share_slope = 400 * 200 / x**2
            oaa = 0.9155 * 0.51 * (1.178506 * 5 - 5.776411) * 0.85
            iaa = 0.51 * (0.071 * 5 + 0.592) * 0.85
            for reaction in (
                float(t.b.low + t.withdrawn_from_aa.low),
                float(t.b.high + t.withdrawn_from_aa.high),
            ):
                for g in (
                    float(model.groups[0].gravity.low),
                    float(model.groups[0].gravity.high),
                ):
                    coefficient = iaa * reaction + oaa * (0.11 + 0.11 * fraction)
                    ibu = (
                        malt
                        + scale * age * g * dissolved * coefficient
                        + polyphenols * (100000 * k + 50000)
                    )
                    slope = (
                        scale
                        * age
                        * g
                        * (
                            dissolved_slope * coefficient
                            + dissolved * oaa * 0.11 * share_slope
                        )
                        + polyphenols * 100000
                    )
                    self.assertLessEqual(box.ibu.low, ibu)
                    self.assertGreaterEqual(box.ibu.high, ibu)
                    self.assertLessEqual(box.slope.low, slope)
                    self.assertGreaterEqual(box.slope.high, slope)

    def test_archived_near_gravity_profiles_do_not_certify_wide_point(self):
        from math import exp, log
        from unittest.mock import patch

        from custom_components.brewery.domain.calculations._smph_profile_bounds import (
            _exponential,
            exact_temperatures,
        )
        from custom_components.brewery.domain.calculations.hot_wort_profile import (
            TemperatureSpan,
            build_hot_profile,
        )

        for rate in (0.039964463242111004, 0.03996446316218206):
            with self.subTest(rate=rate):
                profile = build_hot_profile(
                    boil_minutes=25,
                    post_boil_l=25,
                    evaporation_l_hour=0,
                    method=CoolingMethod.IMMERSION,
                )
                assert profile.inputs is not None
                boil, _ = exact_temperatures(profile.inputs)
                end = 25 + log(80 / 30) / rate
                cooling = replace(
                    profile.spans[1],
                    temperature=TemperatureSpan(
                        25, end, lambda t, rate=rate: 20 + 80 * exp(-rate * (t - 25))
                    ),
                )
                profile = replace(
                    profile,
                    spans=(profile.spans[0], cooling),
                    boundaries=(0.0, 25.0, end),
                )
                curve = _exponential(P(25), P(100), P(20), P(rate))
                with patch(
                    "custom_components.brewery.domain.calculations.smph_kinetic_bounds.exact_temperatures",
                    return_value=(boil, curve),
                ):
                    kinetics = prepare_hot_kinetic_bounds(profile)
                    assert isinstance(kinetics, HotKineticBounds)
                    time = kinetics.boundaries[0].effective_minutes
                    self.assertLess(time.low, 30)
                    self.assertGreater(time.high, 30)
                    rows = (replace(_HOPS, grams=300, retention=0),)
                    model = prepare_forecast_bounds(
                        profile,
                        kinetics,
                        rows,
                        (True,),
                        og=1.116,
                        post_boil_ph=14,
                    )
                    assert model is not None
                    point = model.enclose(P(1))
                    assert point is not None
                    self.assertGreater(point.ibu.high - point.ibu.low, Decimal(".002"))
                    midpoint = float((point.ibu.high + point.ibu.low) / 2)
                    result = find_closest_hop_scale(
                        profile,
                        rows,
                        (True,),
                        og=1.116,
                        target=midpoint,
                        anchor=1,
                        upper=2,
                        budget=20,
                        post_boil_ph=14,
                    )
                    self.assertEqual(result, SearchUnavailable.BUDGET)

    def test_outside_model_is_distinct_from_unreachable(self):
        from custom_components.brewery.domain.calculations.hot_wort_profile import (
            TemperatureSample,
            build_hot_profile,
        )

        profile = build_hot_profile(
            boil_minutes=60,
            post_boil_l=25,
            evaporation_l_hour=150,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(61, 50),),
        )
        fixed = replace(_HOPS, grams=10_000)
        late = replace(_HOPS, minute=60)
        result = find_closest_hop_scale(
            profile,
            (fixed, late),
            (False, True),
            og=1.05,
            target=0,
            anchor=1,
            upper=2,
            budget=100,
        )
        self.assertEqual(result, SearchUnavailable.OUTSIDE_MODEL)

    def test_selects_nearest_end_of_a_partial_plateau(self):
        def enclose(k):
            low, high = k.low, k.high
            least = max(0, Decimal(".75") - high, low - Decimal("1.25"))
            most = max(0, Decimal(".75") - low, high - Decimal("1.25"))
            if low == high:
                return Enclosure(P(least), Interval(Decimal(-1), Decimal(1)))
            slope = Interval(
                Decimal(-1 if low < Decimal(".75") else int(low >= Decimal("1.25"))),
                Decimal(1 if high > Decimal("1.25") else -int(high <= Decimal(".75"))),
            )
            return Enclosure(Interval(Decimal(least), Decimal(most)), slope)

        result = self.search(enclose, lambda k: max(0, 0.75 - k, k - 1.25), anchor=1.5)
        assert isinstance(result, Root)
        self.assertEqual(result.factor, 1.25)

    def test_nominal_overflow_never_proves_the_target_unreachable(self):
        profile = _kettle()
        hop = replace(_HOPS, alpha=0, beta=0)
        arguments = {"og": 1.05, "target": 0, "anchor": 1, "upper": 2, "budget": 100}
        cases = (
            ((hop,), (True,), (1e308, 1e308), SearchUnavailable.OUTSIDE_MODEL),
            (
                (replace(hop, grams=1e306),),
                (False,),
                (),
                SearchUnavailable.OUTSIDE_MODEL,
            ),
            ((replace(hop, grams=1e305),), (True,), (), SearchUnavailable.UNCONFIRMED),
            (
                (replace(_HOPS, grams=1.5e305, alpha=1),) * 31,
                (False,) * 31,
                (),
                SearchUnavailable.OUTSIDE_MODEL,
            ),
            (
                tuple(replace(_HOPS, grams=1e305, alpha=1, minute=t) for t in (0, 10)),
                (False, False),
                (),
                SearchUnavailable.OUTSIDE_MODEL,
            ),
        )
        for rows, selected, changes, expected in cases:
            # Add a scalable row to keep k meaningful even when the offending
            # load is fixed and hence outside at every k.
            with self.subTest(expected=expected, changes=changes, count=len(rows)):
                result = find_closest_hop_scale(
                    profile,
                    (*rows, hop),
                    (*selected, True),
                    volume_changes_l=changes,
                    **arguments,
                )
                if expected == SearchUnavailable.UNCONFIRMED:
                    self.assertIn(result, (expected, SearchUnavailable.BUDGET))
                else:
                    self.assertEqual(result, expected)

    def test_expansion_interleaves_nearer_shell_with_unresolved_boxes(self):
        def enclose(k):
            if k.low < Decimal(".5"):
                return None
            return Enclosure(k - P("1.25"), P(1))

        result = self.search(enclose, lambda k: k - 1.25, upper=1, expand=True)
        assert isinstance(result, Root)
        self.assertEqual(result.factor, 1.25)

    def test_nearest_edge_with_zero_one_sided_derivative(self):
        def enclose(k):
            low = max(Decimal(0), k.low - Decimal("1.25"))
            high = max(Decimal(0), k.high - Decimal("1.25"))
            return Enclosure(Interval(low**2, high**2), Interval(2 * low, 2 * high))

        result = self.search(
            enclose, lambda k: max(0, k - 1.25) ** 2, anchor=1.5, budget=200
        )
        assert isinstance(result, Root)
        self.assertEqual(result.factor, 1.25)
        self.assertLessEqual(result.bracket.high - result.bracket.low, Decimal(".01"))
        self.assertEqual(result.residual, P(0))

    def test_cell_budget_reserves_nominal_grid_only_for_a_candidate(self):
        from unittest.mock import patch

        from custom_components.brewery.domain.calculations.hot_wort_profile import (
            TemperatureSample,
            build_hot_profile,
        )

        profile = build_hot_profile(
            boil_minutes=0,
            boiling_c=90,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.NONE,
            samples=(TemperatureSample(10, 50),),
        )
        hop = replace(_HOPS, alpha=0, beta=0)
        with (
            patch(
                "custom_components.brewery.domain.calculations.smph_kinetics._midpoint_grid"
            ) as grid,
            patch(
                "custom_components.brewery.domain.calculations.smph_search.prepare_hot_kinetic_bounds",
                wraps=prepare_hot_kinetic_bounds,
            ) as prepare,
        ):
            for budget in (0, 20):
                result = find_closest_hop_scale(
                    profile,
                    (hop,),
                    (True,),
                    og=1,
                    target=0,
                    anchor=0,
                    upper=2,
                    cells_per_minute=1,
                    cell_budget=10,
                    budget=budget,
                )
                self.assertEqual(result, SearchUnavailable.BUDGET)
                grid.assert_not_called()
                self.assertEqual(prepare.call_count, int(budget > 0))

            with patch(
                "custom_components.brewery.domain.calculations.smph_search.search_closest",
                return_value=SearchUnavailable.UNCONFIRMED,
            ) as search:
                self.assertEqual(
                    find_closest_hop_scale(
                        profile,
                        (hop,),
                        (True,),
                        og=1,
                        target=0,
                        anchor=0,
                        upper=2,
                        cells_per_minute=1,
                        refine_cells_per_minute=(2,),
                        cell_budget=20,
                        budget=20,
                    ),
                    SearchUnavailable.BUDGET,
                )
                search.assert_called_once()
                self.assertEqual(prepare.call_args.kwargs["cell_budget"].remaining, 0)
                grid.assert_not_called()

    def test_refinement_shares_cells_evaluations_and_nominal_kinetics(self):
        from unittest.mock import patch

        from custom_components.brewery.domain.calculations import smph_search
        from custom_components.brewery.domain.calculations.smph_forecast import (
            ForecastUnavailable,
        )

        profile = _kettle()
        hop = replace(_HOPS, alpha=0, beta=0)
        arguments = {
            "og": 1,
            "target": 0,
            "anchor": 0,
            "upper": 2,
            "cells_per_minute": 1,
            "refine_cells_per_minute": (2,),
        }
        original = smph_search.forecast_batch
        with (
            patch.object(
                smph_search,
                "prepare_hot_kinetics",
                wraps=smph_search.prepare_hot_kinetics,
            ) as nominal,
            patch.object(
                smph_search,
                "prepare_hot_kinetic_bounds",
                wraps=prepare_hot_kinetic_bounds,
            ) as bounds,
            patch.object(smph_search, "forecast_batch") as forecast,
        ):
            forecast.side_effect = (
                ForecastUnavailable.AMBIGUOUS_GRAVITY,
                original(
                    profile,
                    smph_search.prepare_hot_kinetics(profile),
                    (replace(hop, grams=0),),
                    og=1,
                ),
            )
            nominal.reset_mock()
            result = find_closest_hop_scale(
                profile, (hop,), (True,), budget=4, **arguments
            )
            assert isinstance(result, Root)
            self.assertEqual(nominal.call_count, 1)
            self.assertEqual(bounds.call_count, 2)
            cells = bounds.call_args_list[0].kwargs["cell_budget"]
            self.assertIs(cells, bounds.call_args_list[1].kwargs["cell_budget"])
            self.assertLess(cells.remaining, 100000)

            forecast.side_effect = (ForecastUnavailable.AMBIGUOUS_GRAVITY,)
            self.assertEqual(
                find_closest_hop_scale(profile, (hop,), (True,), budget=2, **arguments),
                SearchUnavailable.BUDGET,
            )

    def test_gravity_preserves_decimal_resolution_at_the_jump(self):
        from decimal import localcontext

        u = Decimal("30.0000000000000001")
        og = P(1.116)
        with localcontext() as context:
            context.prec = 70
            scale = 1 + Decimal(".391") * (u - 30)
            jump = 200 * (-1 / (scale * (og.low - 1))).exp()
        exact = gravity_bounds(P(30), og)
        both = gravity_bounds(Interval(Decimal(30), u), og)
        right = gravity_bounds(P(u), og)
        self.assertEqual(exact, P(1))
        self.assertEqual(both.high, 1)
        self.assertLessEqual(both.low, right.low)
        self.assertLess(right.high, 1)
        difference = P(100) * (P(1) - right)
        self.assertLessEqual(difference.low, jump)
        self.assertGreaterEqual(difference.high, jump)
        self.assertAlmostEqual(float(jump), 0.036067, places=6)

    def test_two_events_with_concentration_change_and_reverse_sensitivity(self):
        from decimal import localcontext

        from custom_components.brewery.domain.calculations._smph_cell_bounds import (
            TransitionBounds,
        )
        from custom_components.brewery.domain.calculations.smph_kinetic_bounds import (
            KineticBounds,
        )

        profile = _kettle(evaporation=10, method=CoolingMethod.PLATE)
        # 35 L initially, 25 L at flameout. Known transitions isolate the
        # IBU recurrence from uncertainty inside the kinetic integrator.
        early = KineticBounds(
            0, 60, TransitionBounds(a=P(".75"), b=P(".125"), d=P(".625")), P(20)
        )
        late = KineticBounds(
            60,
            None,
            TransitionBounds(
                a=P(".5"),
                b=P(".125"),
                d=P(".5"),
                withdrawn_from_aa=P(".125"),
                withdrawn_from_iaa=P(".25"),
            ),
            P(5),
        )
        kinetics = HotKineticBounds((early, late), (early.then(late), late), P(70))
        first = replace(_HOPS, grams=100, alpha=0.125, beta=0, reference_loss=0)
        second = replace(first, grams=40, minute=60)
        model = prepare_forecast_bounds(
            profile,
            kinetics,
            (first, second),
            (True, True),
            og=1,
            post_boil_ph=4,
        )
        assert model is not None
        box = model.enclose(Interval(Decimal(".95"), Decimal("1.05")))
        assert isinstance(box, Enclosure)

        with localcontext() as context:
            context.prec = 70
            d = Decimal
            c = -(1 - d(200) / 580).ln() / 200
            iaa_factor = d(".51") * (d(".071") * 4 + d(".592")) * d(".85")
            mature = d(".65") + d(".35") * d("-.438").exp()
            conversion = d(50) / d("69.68")
            for k in (d(".95"), d(1), d("1.05")):
                x1 = d(12500) / 35 * k
                h1 = 580 * (1 - (-c * x1).exp())
                dh1 = c * (580 - h1) * d(12500) / 35
                y2 = h1 * d(".75") * 35 / 25
                dy2 = dh1 * d(".75") * 35 / 25
                self.assertGreater(y2, 200)
                survival = (-c * 200 * k).exp()
                gain2 = (580 - y2) * (1 - survival)
                dgain2 = c * 200 * (580 - y2) * survival - (1 - survival) * dy2
                self.assertNotEqual(dgain2, c * 200 * (580 - y2) * survival)
                common = conversion * mature * iaa_factor / 25
                polys = conversion * d(".03066") * d(".0056") * 140000 / 25
                ibu = (
                    common * (h1 * 35 * d(".28125") + gain2 * 25 * d(".25")) + polys * k
                )
                slope = (
                    common * (dh1 * 35 * d(".28125") + dgain2 * 25 * d(".25")) + polys
                )
                point = model.enclose(P(k))
                assert isinstance(point, Enclosure)
                for enclosure in (box, point):
                    self.assertLessEqual(enclosure.ibu.low, ibu)
                    self.assertGreaterEqual(enclosure.ibu.high, ibu)
                    self.assertLessEqual(enclosure.slope.low, slope)
                    self.assertGreaterEqual(enclosure.slope.high, slope)
                # The point enclosure must reject omission of the later
                # contribution's dependence on AA from the first event.
                self.assertLess(
                    point.slope.high,
                    slope + common * (1 - survival) * dy2 * 25 * d(".25"),
                )

    def test_exact_residual_cannot_exclude_when_binary64_aa_is_saturated(self):
        from custom_components.brewery.domain.calculations.hot_wort_profile import (
            build_hot_profile,
        )
        from custom_components.brewery.domain.calculations.smph_forecast import (
            ForecastUnavailable,
            forecast_batch,
        )
        from custom_components.brewery.domain.calculations.smph_kinetics import (
            prepare_hot_kinetics,
        )

        tiny = 1e-15
        profile = build_hot_profile(
            boil_minutes=60,
            boiling_c=100,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.IMMERSION,
            event_minutes=(tiny,),
        )
        fixed = replace(_HOPS, grams=500, alpha=1, retention=1)
        variable = replace(_HOPS, minute=tiny, alpha=0, beta=0)
        rows = (fixed, variable)
        kinetics = prepare_hot_kinetics(profile)
        self.assertEqual(
            forecast_batch(profile, kinetics, rows, og=1.05),
            ForecastUnavailable.OUTSIDE_MODEL,
        )
        result = find_closest_hop_scale(
            profile,
            rows,
            (False, True),
            og=1.05,
            target=0,
            anchor=1,
            upper=2,
            budget=200,
        )
        self.assertEqual(result, SearchUnavailable.OUTSIDE_MODEL)

    def test_zero_retention_accepts_finite_huge_root_with_mixed_upper_domain(self):
        from custom_components.brewery.domain.calculations.smph_forecast import (
            BatchForecast,
            ForecastUnavailable,
            forecast_batch,
        )
        from custom_components.brewery.domain.calculations.smph_kinetics import (
            prepare_hot_kinetics,
        )

        profile = _kettle()
        hop = replace(_HOPS, grams=1e305, alpha=0, beta=0)
        changes = (-25, 25)
        kinetics = prepare_hot_kinetics(profile)
        direct = forecast_batch(
            profile, kinetics, (hop,), og=1, volume_changes_l=changes
        )
        assert isinstance(direct, BatchForecast)
        self.assertEqual(direct.ibu_42, 0)
        self.assertEqual(
            forecast_batch(
                profile,
                kinetics,
                (replace(hop, grams=2e305),),
                og=1,
                volume_changes_l=changes,
            ),
            ForecastUnavailable.OUTSIDE_MODEL,
        )
        for upper in (1, 2):
            with self.subTest(upper=upper):
                result = find_closest_hop_scale(
                    profile,
                    (hop,),
                    (True,),
                    og=1,
                    target=0,
                    anchor=1,
                    upper=upper,
                    budget=200,
                    volume_changes_l=changes,
                )
                assert isinstance(result, Root)
                self.assertEqual(result.factor, 1)
                self.assertEqual(result.residual, P(0))

    def test_candidate_inside_domain_cannot_certify_a_root_outside_it(self):
        limit = 0.75 + 4 / 16384
        root = 0.75 + 5 / 16384
        checks = []

        def applicable(box):
            checks.append(box)
            return box.high <= Decimal(limit)

        result = self.search(
            lambda k: Enclosure(k - P(root), P(1)),
            lambda k: k - root if k <= limit else None,
            applicable=applicable,
            anchor=0,
            budget=200,
        )
        self.assertIn(result, (SearchUnavailable.UNCONFIRMED, SearchUnavailable.BUDGET))
        self.assertTrue(any(box.low <= Decimal(limit) < box.high for box in checks))
        exact = self.search(
            lambda k: Enclosure(k - P(limit), P(1)),
            lambda k: k - limit if k <= limit else None,
            applicable=applicable,
            anchor=limit,
            budget=2,
        )
        assert isinstance(exact, Root)
        self.assertEqual(exact.factor, limit)
        from custom_components.brewery.domain.calculations._smph_model import WorkBudget

        calls = []
        allowance = WorkBudget(200)

        def enclose(box):
            calls.append("enclosure")
            return Enclosure(box - P(root), P(1))

        def nominal(k):
            calls.append("nominal")
            return k - root

        def certified(box):
            calls.append("applicability")
            return True

        proved = self.search(
            enclose, nominal, applicable=certified, anchor=0, budget=allowance
        )
        assert isinstance(proved, Root)
        self.assertIn("applicability", calls)
        self.assertEqual(200 - allowance.remaining, len(calls))

    def test_saturated_applicability_enclosure_excludes_the_whole_valid_range(self):
        from custom_components.brewery.domain.calculations.hot_wort_profile import (
            build_hot_profile,
        )

        tiny = 1e-15
        profile = build_hot_profile(
            boil_minutes=60,
            boiling_c=100,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.IMMERSION,
            event_minutes=(tiny,),
        )
        fixed = replace(_HOPS, grams=60, alpha=0.125, retention=1)
        variable = replace(fixed, grams=20)
        late = replace(fixed, minute=tiny, alpha=0, beta=0)
        result = find_closest_hop_scale(
            profile,
            (fixed, variable, late),
            (False, True, False),
            og=1.05,
            target=0,
            anchor=1,
            upper=2,
            budget=3,
        )
        self.assertEqual(result, SearchUnavailable.UNREACHABLE)

    def test_saturated_residual_accepts_mixed_zero_and_positive_later_load(self):
        from custom_components.brewery.domain.calculations.hot_wort_profile import (
            build_hot_profile,
        )

        profile = build_hot_profile(
            boil_minutes=60,
            boiling_c=100,
            post_boil_l=25,
            evaporation_l_hour=0,
            method=CoolingMethod.IMMERSION,
            event_minutes=(1,),
        )
        fixed = replace(_HOPS, grams=60, alpha=0.125, retention=1)
        later = replace(fixed, grams=20, minute=1)
        for budget in (200, 3):
            with self.subTest(budget=budget):
                result = find_closest_hop_scale(
                    profile,
                    (fixed, later),
                    (False, True),
                    og=1.05,
                    target=0,
                    anchor=0,
                    upper=2,
                    budget=budget,
                )
                self.assertEqual(result, SearchUnavailable.UNREACHABLE)

    def test_nominal_fraction_encloses_subnormal_rounding_and_the_knee(self):
        from math import nextafter

        from custom_components.brewery.domain.calculations._smph_binary64 import (
            Binary64,
        )
        from custom_components.brewery.domain.calculations._smph_nominal_domain import (
            _growth_and_fraction,
        )
        from custom_components.brewery.domain.calculations.smph_forecast import (
            _dissolved_growth,
        )

        below = nextafter(200, 0)
        subnormal = 237 * nextafter(0, 1)
        self.assertGreater(_dissolved_growth(200, subnormal) / subnormal, 1)
        for previous in (
            Binary64(below, below),
            Binary64(200, 200),
            Binary64(below, 200),
        ):
            for load in (
                Binary64(0, 0),
                Binary64(0, subnormal),
                Binary64(subnormal, 2 * subnormal),
                Binary64(0, 300),
                Binary64(100, 300),
            ):
                growth, fraction = _growth_and_fraction(previous, load)
                for y in (previous.low, previous.high):
                    for x in (load.low, load.high, subnormal):
                        if load.low <= x <= load.high:
                            actual_growth = _dissolved_growth(y, x)
                            actual_fraction = actual_growth / x if x else 0
                            self.assertLessEqual(growth.low, actual_growth)
                            self.assertGreaterEqual(growth.high, actual_growth)
                            self.assertLessEqual(fraction.low, actual_fraction)
                            self.assertGreaterEqual(fraction.high, actual_fraction)
