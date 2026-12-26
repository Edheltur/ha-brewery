"""Outward enclosures of the SMPH forecast and its slope in the mass factor."""

from dataclasses import dataclass
from enum import StrEnum
from itertools import groupby
from math import fsum, isfinite

from ._smph_interval import Interval
from ._smph_model import (
    GRAVITY_MAX_SCALE,
    GRAVITY_SCALE_RATE,
    GRAVITY_START,
    IBU_NORMALIZER,
    SATURATION_LIMIT,
    SATURATION_LINEAR,
)
from .hot_wort_profile import HotProfile, apply_volume_changes
from .smph_forecast import (
    Flocculation,
    HopForm,
    HopPortion,
    HopUse,
    _end_ph,
    kettle_inputs,
)
from .smph_kinetic_bounds import HotKineticBounds

P = Interval.point
ZERO, ONE = P(0), P(1)
LINEAR, LIMIT = P(SATURATION_LINEAR), P(SATURATION_LIMIT)
RATE = (ZERO - (ONE - LINEAR / LIMIT).ln()) / LINEAR
CONVERSION = P(50) / P(IBU_NORMALIZER)
MATURE = P("0.65") + P("0.35") * P("-0.438").exp()


def hull(left: Interval, right: Interval) -> Interval:
    return Interval(min(left.low, right.low), max(left.high, right.high))


def positive(value: Interval) -> Interval:
    return Interval(max(ZERO.low, value.low), max(ZERO.high, value.high))


def _minimum(left: Interval, right: Interval) -> Interval:
    return Interval(min(left.low, right.low), min(left.high, right.high))


def _maximum(left: Interval, right: Interval) -> Interval:
    return Interval(max(left.low, right.low), max(left.high, right.high))


def _decay(load: Interval) -> Interval:
    return ONE if load == ZERO else (ZERO - RATE * load).exp()


def _growth(y: Interval, x: Interval) -> Interval:
    linear = positive(LINEAR - y)
    tail = positive(x - linear)
    first = _minimum(x, linear)
    if tail == ZERO:
        return first
    capacity = LIMIT - _maximum(y, LINEAR)
    return first + capacity * positive(ONE - _decay(tail))


def _saturation(
    y: Interval, x: Interval
) -> tuple[Interval, Interval, Interval, Interval]:
    """Bound D, H_x, H_y and D/x, with a right-limit enclosure at zero load."""
    yl, yh, xl, xh = map(P, (y.low, y.high, x.low, x.high))
    growth = Interval(_growth(yh, xl).low, _growth(yl, xh).high)
    derivatives = []
    if y.low < LINEAR.low and (yl + xl).low <= LINEAR.high:
        derivatives.append((ONE, ONE))
    if y.low < LINEAR.low and (y + x).high >= LINEAR.low:
        tail = positive(_minimum(y, LINEAR) + x - LINEAR)
        derivative = RATE * (LIMIT - LINEAR) * _decay(tail)
        derivatives.append((derivative, derivative))
    if y.high >= LINEAR.low:
        survival = _decay(x)
        derivatives.append((RATE * (LIMIT - _maximum(y, LINEAR)) * survival, survival))
    dx, dy = derivatives[0]
    for next_dx, next_dy in derivatives[1:]:
        dx, dy = hull(dx, next_dx), hull(dy, next_dy)
    # D/x averages H_x from zero to x with y fixed. H_x decreases in x.
    q = Interval(dx.low, ONE.high)
    if x.low > 0:
        quotient = growth / x
        q = Interval(max(q.low, quotient.low), min(q.high, quotient.high))
    return growth, dx, dy, q


def gravity_bounds(time: Interval, og: Interval) -> Interval:
    """Enclose both sides of 30 and cap the right-branch scale at 40."""
    if time.high <= GRAVITY_START or og.high <= 1:
        return ONE
    excess = positive(time - P(GRAVITY_START))
    scale = _minimum(P(GRAVITY_MAX_SCALE), ONE + P(GRAVITY_SCALE_RATE) * excess)
    right = ONE - P(2) * ((ZERO - ONE) / (scale * (og - ONE))).exp()
    return hull(ONE, right) if time.low <= GRAVITY_START else right


class EnclosureFailure(StrEnum):
    """The interval's complete domain is outside the forward model."""

    OUTSIDE_MODEL = "outside_model"


@dataclass(frozen=True, slots=True)
class Enclosure:
    """Bounds valid everywhere in a factor interval."""

    ibu: Interval
    slope: Interval


@dataclass(frozen=True, slots=True)
class Row:
    minute: float
    grams: float
    amount: Interval
    adjustable: bool
    aa: Interval
    ba: Interval
    retention: Interval
    storage: Interval
    kettle: Interval

    @property
    def load(self) -> Interval:
        return self.amount * self.aa * self.retention


@dataclass(frozen=True, slots=True)
class Group:
    rows: tuple[Row, ...]
    volume: Interval
    nominal_volume: float
    incoming_survival: Interval
    yield_: Interval
    gravity: Interval


@dataclass(frozen=True, slots=True)
class ForecastBounds:
    groups: tuple[Group, ...]
    malt: Interval
    iaa: Interval
    oaa: Interval
    ferment: Interval
    concentration: Interval
    nominal_concentration: float
    nominal_malt: float

    def finite_loads(self, factor: float) -> tuple[float, ...] | None:
        """Check the same monotone binary64 inputs and sums as the direct forecast."""
        weights = []
        available = []
        try:
            for group in self.groups:
                loads = []
                for row in group.rows:
                    grams = row.grams * factor if row.adjustable else row.grams
                    weight = grams * 1000
                    if not isfinite(weight):
                        return None
                    aa = weight * float(row.aa.low) * float(row.retention.low)
                    available.append(aa)
                    loads.append(aa / group.nominal_volume)
                    weights.append(weight)
                if not isfinite(fsum(loads)):
                    return None
            if not isfinite(fsum(available)):
                return None
        except OverflowError, ZeroDivisionError:
            return None
        return tuple(weights)

    def enclose(self, factor: Interval) -> Enclosure | EnclosureFailure | None:
        weights = self.finite_loads(float(factor.high))
        if weights is None:
            return (
                EnclosureFailure.OUTSIDE_MODEL
                if self.finite_loads(float(factor.low)) is None
                else None
            )
        # Overflow in a contribution or in the absolute sum would make
        # the nominal arithmetic inconclusive. Use a loose magnitude
        # envelope for these downstream operations, separate from the
        # actual signed IBU enclosure used for exclusion.
        try:
            nominal_mass = fsum(weights)
        except OverflowError:
            return None
        if not isfinite(
            nominal_mass * max(1.0, self.nominal_concentration) * 64
            + abs(self.nominal_malt)
        ):
            return None
        total = self.malt
        dissolved = ZERO
        reverse = []
        for group in self.groups:
            survival = group.incoming_survival
            y = dissolved * survival / group.volume
            if y.low >= LIMIT.high:
                return EnclosureFailure.OUTSIDE_MODEL
            if y.high >= LIMIT.low:
                return None
            affines = tuple(
                (ZERO, row.load / group.volume)
                if row.adjustable
                else (row.load / group.volume, ZERO)
                for row in group.rows
            )
            a = sum((fixed for fixed, _ in affines), ZERO)
            b = sum((scaled for _, scaled in affines), ZERO)
            x = a + b * factor
            growth, dx, dy, q = _saturation(y, x)
            dissolved = (y + growth) * group.volume
            w, e = ZERO, ZERO
            aged = CONVERSION * MATURE
            gravity = aged * group.gravity
            iaa = gravity * self.iaa * group.yield_
            oaa = gravity * P("0.9155") * self.oaa
            for row, (fixed, scaled) in zip(group.rows, affines, strict=True):
                if a == ZERO:
                    rho = scaled / b if b != ZERO else ZERO
                else:
                    rho = _minimum(ONE, (fixed + scaled * factor) / x)
                mass = row.amount * factor if row.adjustable else row.amount
                mass_slope = row.amount if row.adjustable else ZERO
                aa_per_mass = row.aa
                assigned = mass * aa_per_mass * row.retention * q
                storage = mass * aa_per_mass * row.storage
                kettle = assigned * row.kettle
                direct = (
                    aged
                    * P("0.85")
                    * row.ba
                    * P("0.07125")
                    * (ONE - row.retention)
                    * self.ferment
                    * self.concentration
                    + CONVERSION * P("0.03066") * P("0.0056") * self.concentration
                )
                total += (
                    iaa * assigned + oaa * _maximum(storage, kettle) + direct * mass
                )
                w += iaa * group.volume * rho
                e += iaa * group.volume * q * (scaled - rho * b) + direct * mass_slope
                kettle_per_aa = row.retention * q * row.kettle
                storage_e = mass_slope * aa_per_mass * row.storage
                kettle_w = group.volume * rho * row.kettle
                kettle_e = group.volume * q * (scaled - rho * b) * row.kettle
                if row.storage.low > kettle_per_aa.high:
                    e += oaa * storage_e
                elif kettle_per_aa.low > row.storage.high:
                    w += oaa * kettle_w
                    e += oaa * kettle_e
                else:
                    w += oaa * hull(ZERO, kettle_w)
                    e += oaa * hull(storage_e, kettle_e)
            reverse.append((w, e, dx, dy, b, survival / group.volume, group.volume))
        slope, sensitivity = ZERO, ZERO
        for w, e, dx, dy, b, incoming, volume in reversed(reverse):
            later = sensitivity * volume
            slope += e + (w + later) * dx * b
            sensitivity = incoming * (later * dy - w * (ONE - dy))
        return Enclosure(total, slope)


def _nominal_conditions(
    profile: HotProfile,
    og: float,
    post_boil_ph: float | None,
    pre_boil_ph: float | None,
    volume_changes_l: tuple[float, ...],
) -> tuple[float, float, float, float] | None:
    nominal_boil, nominal_volume = kettle_inputs(profile)
    nominal_ph, _ = _end_ph(nominal_boil, post_boil_ph, pre_boil_ph)
    try:
        nominal = apply_volume_changes(nominal_volume, volume_changes_l)
    except ValueError:
        return None
    nominal_concentration = nominal.retained_fraction / nominal.volume_l
    nominal_malt = 19 * (og - 1) * (1 + 1.7348 * (5.75 - nominal_ph) / 0.70)
    if not (
        0 <= nominal_ph <= 14
        and isfinite(nominal_concentration)
        and isfinite(nominal_malt)
    ):
        return None
    return nominal_boil, nominal_volume, nominal_concentration, nominal_malt


def _terminal_concentration(
    post_boil_l: float, volume_changes_l: tuple[float, ...]
) -> Interval | None:
    terminal = P(post_boil_l)
    retained = ONE
    for change in volume_changes_l:
        if not isfinite(change):
            return None
        before = terminal
        terminal += P(change)
        if terminal.low < 0:
            return None
        if change < 0:
            retained *= terminal / before
    if terminal.low <= 0:
        return None
    return retained / terminal


def prepare_forecast_bounds(
    profile: HotProfile,
    kinetics: HotKineticBounds,
    portions: tuple[HopPortion, ...],
    adjustable: tuple[bool, ...],
    *,
    og: float,
    post_boil_ph: float | None = None,
    pre_boil_ph: float | None = None,
    flocculation: Flocculation | None = None,
    volume_changes_l: tuple[float, ...] = (),
) -> ForecastBounds | None:
    inputs = profile.inputs
    if (
        inputs is None
        or not isfinite(og)
        or og <= 0
        or len(portions) != len(adjustable)
    ):
        return None
    nominal = _nominal_conditions(
        profile, og, post_boil_ph, pre_boil_ph, volume_changes_l
    )
    if nominal is None:
        return None
    nominal_boil, nominal_volume, nominal_concentration, nominal_malt = nominal
    boil = P(inputs.boil_minutes)
    ph = P("5.25")
    if post_boil_ph is not None:
        ph = P(post_boil_ph)
    elif pre_boil_ph is not None:
        ph = P(pre_boil_ph) - P("0.10") * boil / P(60)
    if not ph.low.is_finite() or not (0 <= ph.low <= ph.high <= 14):
        return None
    concentration = _terminal_concentration(inputs.post_boil_l, volume_changes_l)
    if concentration is None:
        return None
    ferment = P("0.85") * {
        Flocculation.HIGH: P("0.95"),
        Flocculation.LOW: P("1.05"),
    }.get(flocculation or Flocculation.MEDIUM, ONE)
    iaa = P("0.51") * positive(P("0.071") * ph + P("0.592")) * ferment * concentration
    oaa = (
        P("0.51")
        * positive(P("1.178506") * ph - P("5.776411"))
        * ferment
        * concentration
    )
    gravity = P(og)
    malt = P(19) * (gravity - ONE) * (ONE + P("1.7348") * (P("5.75") - ph) / P("0.70"))
    rows = []
    for portion, scales in zip(portions, adjustable, strict=True):
        t, grams = portion.minute, portion.grams
        aa, ba, f, loss = (
            portion.alpha,
            portion.beta,
            portion.retention,
            portion.reference_loss,
        )
        if (
            portion.use != HopUse.BOIL
            or t is None
            or grams is None
            or aa is None
            or ba is None
            or f is None
            or loss is None
            or not 0 <= t <= inputs.boil_minutes
            or grams < 0
            or not isfinite(grams)
            or not (0 <= aa <= 1 and 0 <= ba <= 1 and 0 <= f <= 1 and 0 <= loss < 1)
            or portion.form not in (HopForm.PELLET, HopForm.CONE)
        ):
            return None
        decay = (
            ONE if loss == 0 else (((ONE - P(loss)).ln()) * P("3.5") / P("182.5")).exp()
        )
        rows.append(
            Row(
                t,
                grams,
                P(grams) * P(1000),
                scales,
                P(aa),
                P(ba),
                P(f),
                positive(ONE - decay) + P("0.33") * (ONE - P(f)),
                P("0.22") if portion.form == HopForm.PELLET else P("0.11"),
            )
        )
    groups = []
    boundary = {item.start: item for item in kinetics.boundaries}
    intervals = iter(kinetics.intervals)
    step = next(intervals, None)
    for minute, members in groupby(
        sorted(rows, key=lambda row: row.minute), key=lambda row: row.minute
    ):
        suffix = boundary.get(minute)
        if suffix is None:
            return None
        survival = ONE
        while step is not None and step.end is not None and step.end <= minute:
            survival *= step.transition.a
            step = next(intervals, None)
        groups.append(
            Group(
                tuple(members),
                P(inputs.post_boil_l)
                + P(inputs.evaporation_l_hour) / P(60) * (boil - P(minute)),
                nominal_volume
                if minute == nominal_boil
                else profile.spans[0].volume_l(minute),
                survival,
                suffix.transition.b + suffix.transition.withdrawn_from_aa,
                gravity_bounds(suffix.effective_minutes, gravity),
            )
        )
    return ForecastBounds(
        tuple(groups),
        malt,
        iaa,
        oaa,
        ferment,
        concentration,
        nominal_concentration,
        nominal_malt,
    )
