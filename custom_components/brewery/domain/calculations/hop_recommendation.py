"""Plan whole-batch SMPH hop doses for a scaled recipe."""

from dataclasses import dataclass, field, replace
from enum import StrEnum
from fractions import Fraction
from math import inf, isfinite, nextafter
from typing import TYPE_CHECKING, Literal

from ._smph_interval import Interval
from ._smph_model import WorkBudget
from .smph_forecast import (
    BatchForecast,
    ForecastUnavailable,
    HopPortion,
    HopUse,
    forecast_batch,
    kettle_inputs,
)
from .smph_search import Root, SearchUnavailable, find_closest_hop_scale

if TYPE_CHECKING:
    from collections.abc import Callable

    from .hop_aging import AgingEstimate
    from .hot_wort_profile import HotProfile
    from .smph_forecast import Flocculation, HopForm
    from .smph_kinetic_bounds import BoundsFailure, HotKineticBounds
    from .smph_kinetics import HotKinetics

type Forecast = BatchForecast | ForecastUnavailable
type RefinementForecast = Forecast | Literal[SearchUnavailable.BUDGET]
type Masses = tuple[float | None, ...]


@dataclass(frozen=True, slots=True)
class PackageChemistry:
    """Base chemistry of the package assigned to a recipe row."""

    alpha: float | None
    beta: float | None
    reference_loss: float | None
    retention: float | None
    form: HopForm | None

    @classmethod
    def from_aging(cls, aging: AgingEstimate, form: HopForm | None) -> PackageChemistry:
        """Use the base Garetz choices and preservation factor."""
        return cls(aging.aa0, aging.ba.base, aging.loss.base, aging.factor, form)

    def portion(self, row: HopPortion, *, as_labeled: bool = False) -> HopPortion:
        """Apply package chemistry to the recipe addition."""
        return replace(
            row,
            alpha=self.alpha,
            beta=self.beta,
            reference_loss=self.reference_loss,
            retention=1.0 if as_labeled else self.retention,
            form=self.form,
        )


class AgingDirection(StrEnum):
    """Direction of the additional age correction before gram rounding."""

    INCREASE = "increase"
    DECREASE = "decrease"
    NEUTRAL = "neutral"


@dataclass(frozen=True, slots=True)
class Dose[Outcome: RefinementForecast = Forecast]:
    """Candidate masses and whole-batch forecast at base package retention."""

    grams: Masses
    forecast: Outcome


@dataclass(frozen=True, slots=True)
class Column:
    """A usable coefficient or fallback, with the reason if search failed."""

    factor: float | None
    dose: Dose
    scenario_forecast: Forecast
    reason: SearchUnavailable | ForecastUnavailable | None = None
    improved_at_limit: bool = False

    @property
    def applicable(self) -> bool:
        """A certified solution or a proved improvement at the mass limit."""
        return self.reason is None or (
            self.reason == SearchUnavailable.UNREACHABLE and self.improved_at_limit
        )


@dataclass(frozen=True, slots=True)
class Recommendation:
    """Planning alternatives in scaled recipe row order."""

    author_ibu: float | None
    target: Forecast
    selected: tuple[bool, ...]
    limit_grams: float | None
    original: Dose
    label: Column | None = None
    aged: Column | None = None
    direction: AgingDirection | None = None

    @property
    def preferred_basis(self) -> Literal["label", "aged"] | None:
        """Select a proved candidate, allowing a conditional label with absent aging."""
        label, aged = self.label, self.aged
        if label is None or not label.applicable:
            return None
        if (
            aged is not None
            and aged.applicable
            and self.direction
            in (
                AgingDirection.INCREASE,
                AgingDirection.DECREASE,
            )
        ):
            return "aged"
        if aged is not None and aged.applicable:
            if self.direction == AgingDirection.NEUTRAL:
                return "label"
            return None
        if (
            label.reason is None
            and aged is not None
            and aged.reason
            in (SearchUnavailable.MISSING_INPUT, SearchUnavailable.UNCONFIRMED)
        ):
            return "label"
        return None

    @property
    def suggested(self) -> Dose:
        """Keep the label dose for neutral or unconfirmed aging corrections."""
        if self.aged is not None and self.direction in (
            AgingDirection.INCREASE,
            AgingDirection.DECREASE,
        ):
            return self.aged.dose
        return self.label.dose if self.label is not None else self.original


@dataclass(frozen=True, slots=True)
class PlanningForecast:
    """Prepared scaled-recipe hot profile and common planning assumptions."""

    profile: HotProfile | None
    kinetics: HotKinetics | None
    og: float | None
    flocculation: Flocculation | None = None
    volume_changes_l: tuple[float, ...] = ()
    refine_cells_per_minute: tuple[int, ...] = ()
    post_boil_ph: float | None = None

    def forecast(self, rows: tuple[HopPortion, ...]) -> Forecast:
        """Evaluate with the shared wort inputs and reference age of 42 days."""
        try:
            return forecast_batch(
                self.profile,
                self.kinetics,
                rows,
                og=self.og,
                post_boil_ph=self.post_boil_ph,
                flocculation=self.flocculation,
                volume_changes_l=self.volume_changes_l,
            )
        except OverflowError:
            return ForecastUnavailable.OUTSIDE_MODEL
        except ValueError as error:
            if error.args != ("-inf + inf in fsum",):
                raise
            return ForecastUnavailable.OUTSIDE_MODEL

    def manual(
        self,
        recipe: tuple[HopPortion, ...],
        packages: tuple[PackageChemistry, ...],
        grams: Masses,
    ) -> Dose:
        """Forecast the supplied manual grams and base chemistry for every row."""
        return self._dose(_package_rows(recipe, packages), grams)

    def _dose(self, rows: tuple[HopPortion, ...], grams: Masses) -> Dose:
        return Dose(grams, self.forecast(_with_masses(rows, grams)))


def _with_masses(rows: tuple[HopPortion, ...], grams: Masses) -> tuple[HopPortion, ...]:
    return tuple(
        replace(row, grams=mass) for row, mass in zip(rows, grams, strict=True)
    )


def _package_rows(
    recipe: tuple[HopPortion, ...],
    packages: tuple[PackageChemistry, ...],
    *,
    as_labeled: bool = False,
) -> tuple[HopPortion, ...]:
    return tuple(
        package.portion(row, as_labeled=as_labeled)
        for row, package in zip(recipe, packages, strict=True)
    )


def _positive(row: HopPortion) -> bool:
    return row.grams is not None and isfinite(row.grams) and row.grams > 0


def first_correction_group(times: tuple[float | None, ...]) -> tuple[bool, ...]:
    """Select all doses at the first eligible elapsed time."""
    first = min(
        (time for time in times if time is not None and isfinite(time)), default=None
    )
    return tuple(first is not None and time == first for time in times)


def _selection(
    recipe: tuple[HopPortion, ...], selected: tuple[bool, ...] | None
) -> tuple[bool, ...]:
    if selected is not None:
        return tuple(
            enabled and row.use == HopUse.BOIL
            for row, enabled in zip(recipe, selected, strict=True)
        )
    return first_correction_group(
        tuple(
            row.minute if row.use == HopUse.BOIL and _positive(row) else None
            for row in recipe
        )
    )


@dataclass(frozen=True, slots=True)
class _Dosing:
    recipe: tuple[HopPortion, ...]
    selected: tuple[bool, ...]
    limit: Fraction | None = None

    def _ordinary(self, factor: Fraction) -> tuple[dict[int, int], dict[int, Fraction]]:
        units = {}
        increases = {}
        for index, (row, selected) in enumerate(
            zip(self.recipe, self.selected, strict=True)
        ):
            if not selected or row.grams is None:
                continue
            raw = 10 * Fraction(str(row.grams)) * factor
            units[index] = int(raw + Fraction(1, 2))
            if units[index] > raw:
                increases[index] = units[index] - raw
        return units, increases

    def rounded(self, factor: Fraction) -> Masses:
        units, increases = self._ordinary(factor)
        excess = (
            sum(units.values()) - int(self.limit * 10) if self.limit is not None else 0
        )

        def trim_order(index: int) -> tuple[Fraction, float, int]:
            minute = self.recipe[index].minute
            return -increases[index], -(minute or 0), -index

        for index in sorted(increases, key=trim_order)[: max(0, excess)]:
            units[index] -= 1
        return tuple(
            units[index] / 10 if index in units else row.grams
            for index, row in enumerate(self.recipe)
        )

    def localized(self, root: Root) -> Masses | None:
        low, high = map(Fraction, (root.bracket.low, root.bracket.high))
        representative = self.rounded(Fraction(root.factor))
        # Within one ordinary rounding cell, differences between rounding
        # increases are affine in k. The same trimmed subset at both
        # endpoints fixes the subset throughout that cell.
        if self._ordinary(low)[0] == self._ordinary(high)[0] and self.rounded(
            low
        ) == representative == self.rounded(high):
            return representative
        return None


@dataclass(frozen=True, slots=True)
class _Scale:
    anchor: Fraction
    low: Fraction
    high: Fraction
    bracket: Interval | None = None
    root: Root | None = None

    @classmethod
    def point(cls, factor: Fraction) -> _Scale:
        return cls(factor, factor, factor)

    @classmethod
    def from_root(cls, root: Root) -> _Scale:
        factor = Fraction(root.factor)
        return cls(
            factor,
            Fraction(root.bracket.low),
            Fraction(root.bracket.high),
            root.bracket,
            root,
        )


def _direction(label: _Scale, aged: _Scale) -> AgingDirection | None:
    both_points = label.low == label.high and aged.low == aged.high

    def neutral_edge(factor: Fraction, ratio: Fraction) -> Fraction:
        exact = factor * ratio
        # A representable edge is inclusive for point comparisons only.
        # Interval comparisons must prove the direction at the exact edges.
        if not both_points:
            return exact
        try:
            rounded = Fraction(float(exact))
        except OverflowError:
            return exact
        return min(exact, rounded) if ratio < 1 else max(exact, rounded)

    low = Fraction(199, 200)
    high = Fraction(201, 200)
    if aged is label:
        return AgingDirection.NEUTRAL
    if aged.low > neutral_edge(label.high, high):
        return AgingDirection.INCREASE
    if aged.high < neutral_edge(label.low, low):
        return AgingDirection.DECREASE
    if aged.low >= neutral_edge(label.high, low) and aged.high <= neutral_edge(
        label.low, high
    ):
        return AgingDirection.NEUTRAL
    return None


@dataclass(frozen=True, slots=True)
class _Comparison:
    context: PlanningForecast
    actual: tuple[HopPortion, ...]
    dosing: _Dosing
    target: float
    upper: Fraction
    budget: WorkBudget
    cell_budget: WorkBudget
    kinetic_bounds: dict[int, HotKineticBounds | BoundsFailure] = field(
        default_factory=dict
    )

    def accepts(self, root: Root) -> bool:
        return (
            Fraction(root.bracket.high) <= self.upper
            and self.dosing.localized(root) is not None
        )

    def column(
        self,
        rows: tuple[HopPortion, ...],
        anchor: _Scale,
        fallback: Dose,
        *,
        narrow_anchor: Callable[[int], Interval | None] | None = None,
        accepts_choice: Callable[[Root], bool] | None = None,
    ) -> tuple[Column, _Scale | None]:
        baseline = (
            fallback.forecast
            if rows is self.actual
            else self.context.forecast(_with_masses(rows, fallback.grams))
        )
        try:
            upper = float(self.upper)
        except OverflowError:
            return Column(
                None, fallback, baseline, SearchUnavailable.OUTSIDE_MODEL
            ), None
        # Enclose the exact limit for an exclusion proof and reject any root
        # whose localization extends beyond the exact allowed interval.
        if Fraction(upper) < self.upper:
            upper = nextafter(upper, inf)
        found = find_closest_hop_scale(
            self.context.profile,
            rows,
            self.dosing.selected,
            og=self.context.og,
            target=self.target,
            anchor=float(anchor.anchor),
            anchor_bounds=anchor.bracket,
            upper=upper,
            budget=self.budget,
            cell_budget=self.cell_budget,
            kinetics=self.context.kinetics,
            kinetic_bounds=self.kinetic_bounds,
            accepts=self.accepts,
            narrow_anchor=narrow_anchor,
            accepts_choice=accepts_choice,
            refine_cells_per_minute=self.context.refine_cells_per_minute,
            post_boil_ph=self.context.post_boil_ph,
            flocculation=self.context.flocculation,
            volume_changes_l=self.context.volume_changes_l,
        )
        if isinstance(found, Root):
            grams = self.dosing.localized(found)
            if grams is None or Fraction(found.bracket.high) > self.upper:
                return Column(
                    None, fallback, baseline, SearchUnavailable.UNCONFIRMED
                ), None
            forecast = self.context.forecast(_with_masses(rows, grams))
            if isinstance(forecast, ForecastUnavailable):
                return Column(None, fallback, baseline, forecast), None
            dose = (
                Dose(grams, forecast)
                if rows is self.actual
                else self.context._dose(self.actual, grams)
            )
            return Column(found.factor, dose, forecast), _Scale.from_root(found)
        if found != SearchUnavailable.UNREACHABLE:
            return Column(None, fallback, baseline, found), None

        grams = self.dosing.rounded(self.upper)
        capped = self.context.forecast(_with_masses(rows, grams))
        if (
            isinstance(capped, BatchForecast)
            and isinstance(baseline, BatchForecast)
            and abs(capped.ibu_42 - self.target) < abs(baseline.ibu_42 - self.target)
        ):
            scale = _Scale.point(self.upper)
            dose = (
                Dose(grams, capped)
                if rows is self.actual
                else self.context._dose(self.actual, grams)
            )
            return Column(
                float(scale.anchor), dose, capped, found, improved_at_limit=True
            ), scale
        return Column(float(anchor.anchor), fallback, baseline, found), anchor


def recommend_hop_doses(
    context: PlanningForecast,
    recipe: tuple[HopPortion, ...],
    packages: tuple[PackageChemistry, ...],
    *,
    budget: int | WorkBudget,
    cell_budget: int | WorkBudget = 100_000,
    author_ibu: float | None = None,
    selected: tuple[bool, ...] | None = None,
    draft_grams: Masses | None = None,
) -> Recommendation:
    """Compute the recipe target and compare the two base recommendation columns."""
    actual = _package_rows(recipe, packages)
    target_rows = tuple(replace(row, retention=1.0) for row in recipe)
    target = context.forecast(target_rows)
    original = context._dose(actual, tuple(row.grams for row in recipe))
    selection = _selection(recipe, selected)
    result = Recommendation(author_ibu, target, selection, None, original)
    weight = sum(
        (
            Fraction(str(row.grams))
            for row, enabled in zip(recipe, selection, strict=True)
            if enabled and _positive(row)
        ),
        Fraction(0),
    )
    if not weight or not isinstance(target, BatchForecast) or context.profile is None:
        return result

    search_rows = recipe
    fallback = original
    if draft_grams is not None:
        selection = tuple(
            enabled and _positive(row)
            for row, enabled in zip(recipe, selection, strict=True)
        )
        result = replace(result, selected=selection)
        search_rows = _with_masses(
            recipe,
            tuple(
                row.grams if enabled or row.grams is None else grams
                for row, enabled, grams in zip(
                    recipe, selection, draft_grams, strict=True
                )
            ),
        )
        if search_rows != recipe:
            actual = _package_rows(search_rows, packages)
            fallback = context._dose(actual, tuple(row.grams for row in search_rows))

    _, volume = kettle_inputs(context.profile)
    limit = weight + Fraction(str(volume))
    comparison = _Comparison(
        context,
        actual,
        _Dosing(search_rows, selection, limit),
        target.ibu_42,
        limit / weight,
        WorkBudget(budget) if isinstance(budget, int) else budget,
        WorkBudget(cell_budget) if isinstance(cell_budget, int) else cell_budget,
    )
    label_rows = _package_rows(search_rows, packages, as_labeled=True)
    recipe_anchor = _Scale.point(Fraction(1))
    anchor: _Scale | None
    if label_rows == target_rows:
        # Identical inputs share the target's numerical error. Equality at the
        # recipe anchor follows from identity, independent of kinetic width.
        grams = comparison.dosing.rounded(recipe_anchor.anchor)
        forecast = context.forecast(_with_masses(label_rows, grams))
        if isinstance(forecast, ForecastUnavailable):
            label = Column(None, fallback, target, forecast)
            anchor = None
        else:
            label = Column(1, context._dose(actual, grams), forecast)
            anchor = recipe_anchor
    else:
        label, anchor = comparison.column(label_rows, recipe_anchor, fallback)
    result = replace(result, limit_grams=float(limit), label=label)
    if anchor is None:
        return result
    if actual == label_rows:
        return replace(result, aged=label, direction=AgingDirection.NEUTRAL)

    label_anchor = anchor

    def narrow_anchor(density: int) -> Interval | None:
        nonlocal label_anchor
        root = label_anchor.root
        if root is None or root.bracket.low == root.bracket.high:
            return None
        narrowed = root.narrow() if root.narrow is not None else None
        if narrowed is not None:
            narrowed = replace(narrowed, regrid=root.regrid)
        elif root.regrid is not None:
            narrowed = root.regrid(root, density)
        if narrowed is None:
            return None
        label_anchor = _Scale.from_root(narrowed)
        return narrowed.bracket

    def accepts_choice(root: Root) -> bool:
        return _direction(label_anchor, _Scale.from_root(root)) is not None

    aged, scale = comparison.column(
        actual,
        anchor,
        label.dose,
        narrow_anchor=narrow_anchor if anchor.root is not None else None,
        accepts_choice=accepts_choice,
    )
    direction = _direction(label_anchor, scale) if scale is not None else None
    if scale is not None and direction is None:
        aged = Column(
            None, label.dose, label.dose.forecast, SearchUnavailable.UNCONFIRMED
        )
    return replace(result, aged=aged, direction=direction)


@dataclass(frozen=True, slots=True)
class Refinement:
    """Direct forecast of the effective dose and the independently certified proposal."""

    current: Dose[RefinementForecast]
    proposed: Dose | None = None
    root: Root | None = None
    reason: SearchUnavailable | ForecastUnavailable | None = None


def forecast_hop_dose(
    context: PlanningForecast, accepted: tuple[HopPortion, ...], current_grams: Masses
) -> Dose:
    """Forecast the effective dose without setting up an inverse search."""
    return context._dose(accepted, current_grams)


def refine_hop_doses(
    context: PlanningForecast,
    accepted: tuple[HopPortion, ...],
    selected: tuple[bool, ...],
    current_grams: Masses,
    *,
    target_ibu_42: float | None,
    budget: int | WorkBudget,
    cell_budget: int | WorkBudget,
) -> Refinement:
    """Scale the start masses about k=1 with the pinned chemistry and timing."""
    current_grams = tuple(
        grams if adjustable else row.grams
        for row, adjustable, grams in zip(
            accepted, selected, current_grams, strict=True
        )
    )
    current = forecast_hop_dose(context, accepted, current_grams)
    if isinstance(current.forecast, ForecastUnavailable):
        return Refinement(current, reason=current.forecast)
    if target_ibu_42 is None:
        return Refinement(current, reason=SearchUnavailable.MISSING_INPUT)
    if not isfinite(target_ibu_42) or target_ibu_42 < 0:
        return Refinement(current, reason=SearchUnavailable.OUTSIDE_MODEL)
    if any(
        row.grams is not None and (not isfinite(row.grams) or row.grams < 0)
        for row in accepted
    ):
        return Refinement(current, reason=SearchUnavailable.OUTSIDE_MODEL)
    dosing = _Dosing(accepted, selected)
    found = find_closest_hop_scale(
        context.profile,
        accepted,
        selected,
        og=context.og,
        target=target_ibu_42,
        anchor=1.0,
        upper=2.0,
        expand=True,
        budget=budget,
        cell_budget=cell_budget,
        kinetics=context.kinetics,
        accepts=lambda root: dosing.localized(root) is not None,
        refine_cells_per_minute=context.refine_cells_per_minute,
        post_boil_ph=context.post_boil_ph,
        flocculation=context.flocculation,
        volume_changes_l=context.volume_changes_l,
    )
    if isinstance(found, SearchUnavailable):
        return Refinement(current, reason=found)
    grams = dosing.localized(found)
    if grams is None:
        return Refinement(current, reason=SearchUnavailable.UNCONFIRMED)
    proposed = context._dose(accepted, grams)
    if isinstance(proposed.forecast, ForecastUnavailable):
        return Refinement(current, reason=proposed.forecast)
    return Refinement(current, proposed, found)
