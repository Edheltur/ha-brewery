"""Budgeted closest-root search using outward SMPH forecast enclosures."""

from collections.abc import Callable, Iterator
from dataclasses import dataclass, field, replace
from decimal import Decimal, DecimalException
from enum import StrEnum
from fractions import Fraction
from functools import partial
from heapq import heappop, heappush
from math import inf, isfinite, nextafter

from ._smph_ibu_bounds import (
    Enclosure,
    EnclosureFailure,
    ForecastBounds,
    prepare_forecast_bounds,
)
from ._smph_interval import Interval
from ._smph_model import BudgetExhausted, WorkBudget
from ._smph_nominal_domain import NominalDomain
from .hot_wort_profile import HotProfile
from .smph_forecast import Flocculation, ForecastUnavailable, HopPortion, forecast_batch
from .smph_kinetic_bounds import (
    BoundsFailure,
    HotKineticBounds,
    prepare_hot_kinetic_bounds,
    supports_tight_immersion,
)
from .smph_kinetics import HotKinetics, prepare_hot_kinetics

P = Interval.point
_LIMIT = Decimal("0.01")


class SearchUnavailable(StrEnum):
    """Distinct reasons a scale could not be certified."""

    MISSING_INPUT = "missing_input"
    OUTSIDE_MODEL = "outside_model"
    UNREACHABLE = "unreachable"
    UNCONFIRMED = "unconfirmed"
    BUDGET = "budget"


@dataclass(frozen=True, slots=True)
class Root:
    """A certified localization and the unrounded representative factor."""

    factor: float
    bracket: Interval
    residual: Interval
    narrow: Callable[[], Root | None] | None = field(
        default=None, compare=False, repr=False
    )

    regrid: Callable[[Root, int], Root | None] | None = field(
        default=None, compare=False, repr=False
    )


@dataclass(frozen=True, slots=True)
class _Box:
    low: float
    high: float

    @property
    def interval(self) -> Interval:
        return Interval(Decimal(self.low), Decimal(self.high))

    def distances(self, anchor: Interval) -> tuple[Fraction, Fraction]:
        a = Fraction(self.low) - Fraction(anchor.high)
        b = Fraction(self.high) - Fraction(anchor.low)
        return (Fraction(0) if a <= 0 <= b else min(abs(a), abs(b))), max(
            abs(a), abs(b)
        )


def _sign(bounds: Interval) -> int | None:
    if bounds.low > 0:
        return 1
    if bounds.high < 0:
        return -1
    return 0 if bounds == P(0) else None


def search_closest(
    enclose: Callable[[Interval], Enclosure | EnclosureFailure | None],
    nominal_residual: Callable[[float], float | Fraction | None],
    *,
    target: float,
    anchor: float,
    upper: float,
    scaled_grams: Interval,
    budget: int | WorkBudget,
    expand: bool = False,
    applicable: Callable[[Interval], bool | EnclosureFailure] | None = None,
    anchor_bounds: Interval | None = None,
    accepts: Callable[[Root], bool] | None = None,
    narrow_anchor: Callable[[], Interval | None] | None = None,
    accepts_choice: Callable[[Root], bool] | None = None,
) -> Root | SearchUnavailable:
    """Search [0, upper] for a root nearest throughout the anchor bounds."""
    if not (
        isfinite(upper)
        and isfinite(anchor)
        and isfinite(target)
        and 0 <= anchor <= upper
        and scaled_grams.low >= 0
    ):
        raise ValueError("Invalid root search inputs")
    anchors = P(anchor) if anchor_bounds is None else anchor_bounds
    if not 0 <= anchors.low <= Decimal(anchor) <= anchors.high <= Decimal(upper):
        raise ValueError("Invalid root anchor bounds")
    if scaled_grams.high == 0:
        return SearchUnavailable.OUTSIDE_MODEL

    allowance = WorkBudget(budget) if isinstance(budget, int) else budget
    search = _Search(
        enclose,
        nominal_residual,
        P(target),
        anchors,
        scaled_grams,
        allowance,
        applicable,
        accepts,
    )
    try:
        if anchors.low == anchors.high:
            anchor_box = _Box(anchor, anchor)
            at_anchor = search.evaluate(anchor_box)
            if isinstance(at_anchor, Enclosure) and _sign(at_anchor.ibu) == 0:
                return (
                    root
                    if (root := search.verify(anchor, anchor_box, at_anchor))
                    is not None
                    and (accepts_choice is None or accepts_choice(root))
                    else SearchUnavailable.UNCONFIRMED
                )
        if search.visit(upper, expand):
            return SearchUnavailable.OUTSIDE_MODEL
        prefer_candidates = False
        while True:
            result = search.finish(expand)
            rejected = (
                isinstance(result, Root)
                and accepts_choice is not None
                and not accepts_choice(result)
            )
            if result != SearchUnavailable.UNCONFIRMED and not rejected:
                return result
            if prefer_candidates and search.narrow_candidates():
                continue
            if (
                narrow_anchor is not None
                and search.roots
                and (narrowed := narrow_anchor()) is not None
            ):
                if (
                    search.anchor.low
                    <= narrowed.low
                    <= narrowed.high
                    <= search.anchor.high
                    and narrowed != search.anchor
                ):
                    search.anchor = narrowed
                    prefer_candidates = True
                    continue
            if prefer_candidates or not search.narrow_candidates():
                return SearchUnavailable.UNCONFIRMED
    except BudgetExhausted:
        return SearchUnavailable.BUDGET


def _shells(upper: float, expand: bool) -> Iterator[_Box]:
    yield _Box(0, upper)
    end = upper
    while expand:
        next_end = max(1.0, end * 2)
        if not isfinite(next_end):
            return
        yield _Box(end, next_end)
        end = next_end


class _Search:
    def __init__(
        self,
        enclosure: Callable[[Interval], Enclosure | EnclosureFailure | None],
        nominal: Callable[[float], float | Fraction | None],
        target: Interval,
        anchor: Interval,
        scaled_grams: Interval,
        budget: WorkBudget,
        applicable: Callable[[Interval], bool | EnclosureFailure] | None,
        accepts: Callable[[Root], bool] | None,
    ) -> None:
        self.enclosure = enclosure
        self.nominal = nominal
        self.target = target
        self.anchor = anchor
        self.scaled_grams = scaled_grams
        self.budget = budget
        self.applicable = applicable
        self.accepts = accepts
        self.points: dict[float, Enclosure | EnclosureFailure | None] = {}
        self.roots: dict[_Box, Root] = {}
        self.unresolved: list[_Box] = []

    def evaluate(self, box: _Box) -> Enclosure | EnclosureFailure | None:
        point = box.low == box.high
        if point and box.low in self.points:
            return self.points[box.low]
        self.budget.spend()
        found = self.enclosure(box.interval)
        result = (
            Enclosure(found.ibu - self.target, found.slope)
            if isinstance(found, Enclosure)
            else found
        )
        if point:
            self.points[box.low] = result
        return result

    def verify(
        self, factor: float, box: _Box, point: Enclosure | EnclosureFailure | None
    ) -> Root | None:
        if (
            not isinstance(point, Enclosure)
            or point.ibu.low < -_LIMIT
            or point.ibu.high > _LIMIT
        ):
            return None
        width = P(box.high) - P(box.low)
        if (width * self.scaled_grams).high > _LIMIT:
            return None
        root = Root(factor, box.interval, point.ibu)
        if self.accepts is not None and not self.accepts(root):
            return None
        if box.low != box.high and self.certify_applicability(box) is not True:
            return None
        self.budget.spend()
        nominal = self.nominal(factor)
        if (
            nominal is None
            or not isfinite(nominal)
            or abs(Fraction(nominal)) > Fraction(_LIMIT)
        ):
            return None
        return root

    def point_root(self, factor: float, exact: Enclosure) -> None:
        point = _Box(factor, factor)
        if root := self.verify(factor, point, exact):
            self.roots[point] = root
        else:
            self.unresolved.append(point)

    def plateau(self, box: _Box, exact: Enclosure) -> None:
        low = min(Decimal(box.high), max(Decimal(box.low), self.anchor.low))
        high = min(Decimal(box.high), max(Decimal(box.low), self.anchor.high))
        if low == high:
            self.point_root(float(low), exact)
        else:
            self.unresolved.append(box)

    def best_distance(self) -> Fraction | None:
        return min((box.distances(self.anchor)[1] for box in self.roots), default=None)

    def certify_applicability(self, box: _Box) -> bool | EnclosureFailure:
        if self.applicable is None:
            return True
        self.budget.spend()
        return self.applicable(box.interval)

    def resolve(
        self, box: _Box, mid: float, whole: Enclosure
    ) -> bool | _Box | EnclosureFailure:
        sign = _sign(whole.ibu)
        if sign in (-1, 1):
            return self.certify_applicability(box)
        if sign == 0:
            self.plateau(box, whole)
            return True
        left = self.evaluate(_Box(box.low, box.low))
        right = self.evaluate(_Box(box.high, box.high))
        if not isinstance(left, Enclosure) or not isinstance(right, Enclosure):
            return False
        a, b = _sign(left.ibu), _sign(right.ibu)
        width = Interval(Decimal(0), (P(box.high) - P(box.low)).high)
        forward = left.ibu + whole.slope * width
        backward = right.ibu - whole.slope * width
        if max(forward.low, backward.low) > 0 or min(forward.high, backward.high) < 0:
            return self.certify_applicability(box)
        monotone = whole.slope.low >= 0 or whole.slope.high <= 0
        if monotone and a == b:
            if a == 0:
                self.plateau(box, Enclosure(P(0), P(0)))
                return True
            if a in (-1, 1):
                return self.certify_applicability(box)
        strict = whole.slope.low > 0 or whole.slope.high < 0
        if monotone and (a == 0 or b == 0):
            factor, exact = (box.low, left) if a == 0 else (box.high, right)
            return self.resolve_zero_edge(box, factor, exact, strict=strict)
        if a is not None and b is not None and a * b == -1:
            if strict:
                return self.bisect(box, mid, a, whole.slope)
            if (
                self.anchor.low == self.anchor.high
                and ((P(box.high) - P(box.low)) * self.scaled_grams).high <= _LIMIT
            ):
                if root := self.verify(mid, box, self.evaluate(_Box(mid, mid))):
                    self.roots[box] = root
                    return True
        return False

    def resolve_zero_edge(
        self, box: _Box, factor: float, exact: Enclosure, *, strict: bool
    ) -> bool:
        edge = Decimal(factor)
        fixed = (
            self.anchor.high <= edge if factor == box.low else self.anchor.low >= edge
        )
        if strict or fixed:
            self.point_root(factor, exact)
            return True
        if self.anchor.low == self.anchor.high:
            if root := self.verify(factor, box, exact):
                self.roots[box] = root
                return True
        return False

    def _localized(self, root: Root, slope: Interval) -> Root:
        if root.bracket.low == root.bracket.high:
            return root
        return replace(root, narrow=lambda: self.narrow_root(root, slope))

    def narrow_root(self, root: Root, slope: Interval) -> Root | None:
        # The root remains in the prior bracket and the strict slope enclosure
        # applies throughout it. No endpoint sign is inferred by intersection.
        bound = P(root.factor) - root.residual / slope
        low = max(float(root.bracket.low), nextafter(float(bound.low), -inf))
        high = min(float(root.bracket.high), nextafter(float(bound.high), inf))
        prior = _Box(float(root.bracket.low), float(root.bracket.high))
        if low > high:
            return None
        box = _Box(low, high)
        if box == prior:
            point = self.evaluate(_Box(root.factor, root.factor))
            if isinstance(point, Enclosure) and _sign(point.ibu) == 0:
                return self.verify(root.factor, _Box(root.factor, root.factor), point)
            box = self.contract(prior, root.factor, point, -1 if slope.low > 0 else 1)
            if box == prior:
                return None
        low, high = box.low, box.high
        mid = low + (high - low) / 2
        candidate = self.verify(mid, box, self.evaluate(_Box(mid, mid)))
        return self._localized(candidate, slope) if candidate is not None else None

    def narrow_on_grid(self, root: Root) -> Root | None:
        """Contract an already-proven localization with finer enclosures."""
        box = _Box(float(root.bracket.low), float(root.bracket.high))
        whole = self.evaluate(box)
        if not isinstance(whole, Enclosure) or whole.slope.low <= 0 <= whole.slope.high:
            return None
        point = self.evaluate(_Box(root.factor, root.factor))
        if not isinstance(point, Enclosure):
            return None
        return self.narrow_root(replace(root, residual=point.ibu), whole.slope)

    def narrow_candidates(self) -> bool:
        progressed = False
        for box, root in tuple(self.roots.items()):
            if root.narrow is not None and (narrowed := root.narrow()) is not None:
                del self.roots[box]
                self.roots[
                    _Box(float(narrowed.bracket.low), float(narrowed.bracket.high))
                ] = narrowed
                progressed = True
        return progressed

    def bisect(
        self, box: _Box, mid: float, left_sign: int, slope: Interval
    ) -> bool | _Box:
        """Contract proven signs, then requeue at the contracted distance."""
        point = self.evaluate(_Box(mid, mid))
        if isinstance(point, Enclosure) and _sign(point.ibu) == 0:
            self.point_root(mid, point)
            return True
        if root := self.verify(mid, box, point):
            self.roots[box] = self._localized(root, slope)
            return True
        if isinstance(point, Enclosure):
            tentative = Root(mid, box.interval, point.ibu)
            if root := self.narrow_root(tentative, slope):
                bracket = _Box(float(root.bracket.low), float(root.bracket.high))
                self.roots[bracket] = root
                return True
        narrower = self.contract(box, mid, point, left_sign)
        if narrower == box:
            self.unresolved.append(box)
            return True
        return narrower

    def contract(
        self,
        box: _Box,
        mid: float,
        point: Enclosure | EnclosureFailure | None,
        left_sign: int,
    ) -> _Box:
        sign = _sign(point.ibu) if isinstance(point, Enclosure) else None
        if sign == left_sign:
            return _Box(mid, box.high)
        if sign == -left_sign:
            return _Box(box.low, mid)
        # When the midpoint sign is unknown, retain a sound bracket and
        # try quarter points. Neither ambiguity nor a small residual is a sign.
        low = box.low + (mid - box.low) / 2
        high = mid + (box.high - mid) / 2
        left = self.evaluate(_Box(low, low))
        right = self.evaluate(_Box(high, high))
        return _Box(
            low
            if isinstance(left, Enclosure) and _sign(left.ibu) == left_sign
            else box.low,
            high
            if isinstance(right, Enclosure) and _sign(right.ibu) == -left_sign
            else box.high,
        )

    def visit(self, upper: float, expand: bool) -> bool:
        shells = _shells(upper, expand)
        shell = next(shells, None)
        queue: list[tuple[Fraction, float, float]] = []

        def push(box: _Box) -> None:
            heappush(queue, (box.distances(self.anchor)[0], box.low, box.high))

        while queue or shell is not None:
            best = self.best_distance()
            if shell is not None:
                distance = shell.distances(self.anchor)[0]
                if not queue or distance <= queue[0][0]:
                    if best is not None and distance > best:
                        break
                    push(shell)
                    shell = next(shells, None)
            distance, low, high = heappop(queue)
            if best is not None and distance > best:
                break
            # At the anchor nearest an unresolved box, every remaining box
            # is at least this far away. Further work cannot certify a
            # strictly closer root there. Let the caller refine the bounds.
            if not self.roots and any(
                box.distances(self.anchor)[0] <= distance for box in self.unresolved
            ):
                break
            box = _Box(low, high)
            whole = self.evaluate(box)
            mid = low + (high - low) / 2
            if whole == EnclosureFailure.OUTSIDE_MODEL:
                self.unresolved.append(box)
                if not expand and box == _Box(0, upper):
                    return True
                continue
            resolved = (
                self.resolve(box, mid, whole) if isinstance(whole, Enclosure) else False
            )
            if resolved == EnclosureFailure.OUTSIDE_MODEL:
                self.unresolved.append(box)
                if not expand and box == _Box(0, upper):
                    return True
            elif isinstance(resolved, _Box):
                push(resolved)
            elif not resolved:
                if mid in (low, high):
                    self.unresolved.append(box)
                else:
                    push(_Box(low, mid))
                    push(_Box(mid, high))
        return False

    def precedes(self, chosen: _Box, other: _Box, *, tie: bool = False) -> bool:
        # The far distance to chosen is convex. The near distance to other is
        # affine between its endpoints, so only those breakpoints and the
        # ends of the anchor range can maximize their difference.
        anchors = [self.anchor.low, self.anchor.high]
        for edge in (Decimal(other.low), Decimal(other.high)):
            if self.anchor.low < edge < self.anchor.high:
                anchors.append(edge)
        for anchor in anchors:
            point = P(anchor)
            _, far = chosen.distances(point)
            near, other_far = other.distances(point)
            if near > far or (
                tie and near == other_far == far and chosen.high <= other.low
            ):
                continue
            return False
        return True

    def finish(self, expand: bool) -> Root | SearchUnavailable:
        if not self.roots:
            return (
                SearchUnavailable.UNCONFIRMED
                if self.unresolved or expand
                else SearchUnavailable.UNREACHABLE
            )
        boundary_witnesses = {
            root.factor for box, root in self.roots.items() if box.low != box.high
        }
        candidates = {
            box: root
            for box, root in self.roots.items()
            if box.low != box.high or root.factor not in boundary_witnesses
        }
        chosen = min(
            candidates, key=lambda box: (box.distances(self.anchor)[1], box.low)
        )
        if any(not self.precedes(chosen, box) for box in self.unresolved):
            return SearchUnavailable.UNCONFIRMED
        for other in candidates:
            if other != chosen and not self.precedes(chosen, other, tie=True):
                return SearchUnavailable.UNCONFIRMED
        return self.roots[chosen]


def _nominal_callbacks(
    domain: NominalDomain,
    cells: WorkBudget,
    target: float,
    kinetics: HotKinetics | None,
) -> tuple[
    Callable[[float], Fraction | None], Callable[[Interval], bool | EnclosureFailure]
]:
    def nominal_kinetics() -> HotKinetics:
        nonlocal kinetics
        if kinetics is None:
            kinetics = prepare_hot_kinetics(domain.profile, budget=cells)
        return kinetics

    def nominal(factor: float) -> Fraction | None:
        try:
            result = forecast_batch(
                domain.profile,
                nominal_kinetics(),
                domain.portions_at(factor),
                og=domain.og,
                post_boil_ph=domain.post_boil_ph,
                pre_boil_ph=domain.pre_boil_ph,
                flocculation=domain.flocculation,
                volume_changes_l=domain.volume_changes_l,
            )
        except OverflowError, ValueError:
            return None
        return (
            None
            if isinstance(result, ForecastUnavailable)
            else Fraction(result.ibu_42) - Fraction(target)
        )

    def applicable(factor: Interval) -> bool | EnclosureFailure:
        return domain.enclose(factor, nominal_kinetics())

    return nominal, applicable


@dataclass(slots=True)
class _Anchor:
    factor: float
    bounds: Interval | None
    narrow: Callable[[int], Interval | None] | None

    def refine(self, densities: tuple[int, ...], current: int) -> Interval | None:
        if self.narrow is None:
            return None
        # The aged root search stays on its current model while the already
        # proved label root is refined. Only the label enclosures need more
        # precision to resolve an overlap of distances.
        for density in densities:
            if density >= current and (narrowed := self.narrow(density)) is not None:
                self.bounds = narrowed
                self.factor = float(narrowed.low + (narrowed.high - narrowed.low) / 2)
                return narrowed
        return None


def _model_on_grid(
    domain: NominalDomain,
    cells: WorkBudget,
    cache: dict[int, HotKineticBounds | BoundsFailure] | None,
    density: int,
) -> ForecastBounds | BoundsFailure | None:
    bounded = None if cache is None else cache.get(density)
    if bounded is None:
        bounded = prepare_hot_kinetic_bounds(
            domain.profile, cells_per_minute=density, cell_budget=cells
        )
        if cache is not None:
            cache[density] = bounded
    if bounded == BoundsFailure.BUDGET:
        raise BudgetExhausted
    if isinstance(bounded, BoundsFailure):
        return bounded
    return prepare_forecast_bounds(
        domain.profile,
        bounded,
        domain.portions,
        domain.adjustable,
        og=domain.og,
        post_boil_ph=domain.post_boil_ph,
        pre_boil_ph=domain.pre_boil_ph,
        flocculation=domain.flocculation,
        volume_changes_l=domain.volume_changes_l,
    )


@dataclass(slots=True)
class _GridContinuation:
    """Reuse the proof of existence when advancing a column's support grid."""

    source_density: int
    prepare_model: Callable[[int], ForecastBounds | BoundsFailure | None]
    create_search: Callable[[ForecastBounds], _Search]
    searches: dict[int, _Search] = field(default_factory=dict)
    stalled: set[tuple[int, Interval]] = field(default_factory=set)

    def __call__(self, root: Root, density: int) -> Root | None:
        if density <= self.source_density or (density, root.bracket) in self.stalled:
            return None
        if (search := self.searches.get(density)) is None:
            model = self.prepare_model(density)
            if model is None or isinstance(model, BoundsFailure):
                return None
            search = self.create_search(model)
            self.searches[density] = search
        narrowed = search.narrow_on_grid(root)
        if narrowed is None:
            self.stalled.add((density, root.bracket))
            return None
        self.source_density = density
        return replace(narrowed, regrid=self)


def _support_densities(
    profile: HotProfile, initial: int, refinement: tuple[int, ...]
) -> tuple[int, ...]:
    densities = (initial, *refinement)
    if initial == 32 and supports_tight_immersion(profile):
        return (4, *densities)
    return densities


def find_closest_hop_scale(
    profile: HotProfile | None,
    portions: tuple[HopPortion, ...],
    adjustable: tuple[bool, ...],
    *,
    og: float | None,
    target: float,
    anchor: float,
    upper: float,
    budget: int | WorkBudget,
    anchor_bounds: Interval | None = None,
    expand: bool = False,
    cells_per_minute: int = 32,
    cell_budget: int | WorkBudget = 100_000,
    refine_cells_per_minute: tuple[int, ...] = (),
    post_boil_ph: float | None = None,
    pre_boil_ph: float | None = None,
    flocculation: Flocculation | None = None,
    volume_changes_l: tuple[float, ...] = (),
    kinetics: HotKinetics | None = None,
    kinetic_bounds: dict[int, HotKineticBounds | BoundsFailure] | None = None,
    accepts: Callable[[Root], bool] | None = None,
    narrow_anchor: Callable[[int], Interval | None] | None = None,
    accepts_choice: Callable[[Root], bool] | None = None,
) -> Root | SearchUnavailable:
    """Find a common scale for selected portions using one prepared hot profile.

    Optional prepared kinetics and density bounds belong to this same profile
    and request. They have already been charged to the request's cell budget.
    """
    if len(portions) != len(adjustable):
        raise ValueError("Adjustability must be specified for every portion")
    if (
        profile is None
        or og is None
        or any(
            None
            in (
                row.grams,
                row.minute,
                row.alpha,
                row.beta,
                row.retention,
                row.reference_loss,
                row.form,
            )
            for row in portions
        )
    ):
        return SearchUnavailable.MISSING_INPUT
    if not profile.spans:
        return SearchUnavailable.OUTSIDE_MODEL
    cells = WorkBudget(cell_budget) if isinstance(cell_budget, int) else cell_budget
    evaluations = WorkBudget(budget) if isinstance(budget, int) else budget
    if evaluations.remaining == 0:
        return SearchUnavailable.BUDGET
    domain = NominalDomain(
        profile,
        portions,
        adjustable,
        og,
        post_boil_ph,
        pre_boil_ph,
        flocculation,
        volume_changes_l,
    )

    nominal, applicable = _nominal_callbacks(domain, cells, target, kinetics)

    scaled_grams = sum(
        (
            P(row.grams)
            for row, selected in zip(portions, adjustable, strict=True)
            if selected and row.grams is not None
        ),
        P(0),
    )

    support = _Anchor(anchor, anchor_bounds, narrow_anchor)

    support_densities = _support_densities(
        profile, cells_per_minute, refine_cells_per_minute
    )
    densities = support_densities
    if kinetic_bounds:
        # Reuse the tightest completed pass first for the next chemistry.
        densities = tuple(
            sorted(
                densities,
                key=lambda density: (
                    not isinstance(kinetic_bounds.get(density), HotKineticBounds),
                    -density if density in kinetic_bounds else 0,
                ),
            )
        )
    prepare_model = partial(_model_on_grid, domain, cells, kinetic_bounds)

    def create_search(model: ForecastBounds) -> _Search:
        return _Search(
            model.enclose,
            nominal,
            P(target),
            P(anchor),
            scaled_grams,
            evaluations,
            applicable,
            accepts,
        )

    try:
        for density in densities:
            if evaluations.remaining == 0:
                return SearchUnavailable.BUDGET
            model = prepare_model(density)
            if isinstance(model, BoundsFailure):
                continue
            if model is None:
                return SearchUnavailable.OUTSIDE_MODEL
            result = search_closest(
                model.enclose,
                nominal,
                target=target,
                anchor=support.factor,
                anchor_bounds=support.bounds,
                upper=upper,
                scaled_grams=scaled_grams,
                budget=evaluations,
                expand=expand,
                applicable=applicable,
                accepts=accepts,
                narrow_anchor=partial(support.refine, support_densities, density),
                accepts_choice=accepts_choice,
            )
            if isinstance(result, Root):
                return replace(
                    result,
                    regrid=_GridContinuation(density, prepare_model, create_search),
                )
            if result != SearchUnavailable.UNCONFIRMED:
                return result
    except BudgetExhausted:
        return SearchUnavailable.BUDGET
    except DecimalException, ZeroDivisionError, OverflowError:
        return SearchUnavailable.UNCONFIRMED
    return SearchUnavailable.UNCONFIRMED
