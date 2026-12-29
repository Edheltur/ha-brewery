"""Certify nominal applicability before using a mathematical IBU exclusion."""

from dataclasses import dataclass, replace
from fractions import Fraction
from itertools import groupby
from math import nextafter

from ._smph_binary64 import Binary64, saturation_fraction
from ._smph_ibu_bounds import EnclosureFailure
from ._smph_interval import Interval
from ._smph_model import SATURATION_LIMIT, SATURATION_LINEAR
from .hot_wort_profile import HotProfile, apply_volume_changes
from .smph_forecast import (
    _CONVERSION,
    _SATURATION_RATE,
    Flocculation,
    ForecastUnavailable,
    HopPortion,
    _age_factor,
    _dissolved_growth,
    _end_ph,
    _forecast_factors,
    _portion_inputs,
    _portion_terms,
    kettle_inputs,
)
from .smph_kinetics import HotKinetics

B = Binary64.point


def _growth_and_fraction(
    previous: Binary64, load: Binary64
) -> tuple[Binary64, Binary64]:
    if load.high == 0:
        return B(0), B(0)
    if (
        previous.high < SATURATION_LINEAR
        and load.high <= SATURATION_LINEAR - previous.high
    ):
        return load, Binary64(float(load.low > 0), 1.0)
    if previous.low == previous.high and load.low == load.high:
        growth = _dissolved_growth(previous.low, load.low)
        return B(growth), B(growth / load.low)

    branches = []
    if previous.low < SATURATION_LINEAR:
        # Restrict to the machine values that can take the lower branch.
        below = Binary64(
            previous.low,
            min(previous.high, nextafter(SATURATION_LINEAR, 0.0)),
        )
        linear = B(SATURATION_LINEAR) - below
        if load.low <= linear.high:
            branches.append(Binary64(load.low, min(load.high, linear.high)))
        if load.high > linear.low:
            tail = load - linear
            fraction = _fraction_range(Binary64(max(0.0, tail.low), tail.high))
            branches.append(linear + (SATURATION_LIMIT - SATURATION_LINEAR) * fraction)
    if previous.high >= SATURATION_LINEAR:
        above = Binary64(max(previous.low, SATURATION_LINEAR), previous.high)
        branches.append((B(SATURATION_LIMIT) - above) * _fraction_range(load))
    growth_bounds = Binary64(
        min(branch.low for branch in branches), max(branch.high for branch in branches)
    )
    if load.low == 0:
        return growth_bounds, Binary64(0.0, _mixed_load_fraction_upper(previous))
    return growth_bounds, growth_bounds / load


def _mixed_load_fraction_upper(previous: Binary64) -> float:
    # For x >= 0, finite RN(x) <= 2*x: zero is itself a rounding
    # candidate. This holds even when x is subnormal. Also,
    # RN(1 - exp(-z)) <= z for machine z >= 0 by monotonic rounding.
    # Thus the rounded exposure and capacity multiplications together
    # give growth <= 4 * rate * capacity * load in the upper branch.
    rate = Fraction(_SATURATION_RATE)
    if previous.low >= SATURATION_LINEAR:
        capacity = SATURATION_LIMIT - previous.low
        return float(4 * rate * Fraction(capacity))

    # Below the knee, the rounded tail is at most load and the linear
    # term is at most load whenever saturation is taken. One more rounded
    # addition gives this bound, which also covers q=1 and the upper branch.
    capacity = SATURATION_LIMIT - SATURATION_LINEAR
    return float(2 * (1 + 4 * rate * capacity))


def _fraction_range(load: Binary64) -> Binary64:
    # Each endpoint uses the same correctly rounded monotone operation
    # as the nominal forecast, after the same multiplication in binary64.
    exposure = _SATURATION_RATE * load
    return Binary64(
        saturation_fraction(exposure.low), saturation_fraction(exposure.high)
    )


@dataclass(frozen=True, slots=True)
class NominalDomain:
    """An applicability check for the operations of the direct forecast."""

    profile: HotProfile
    portions: tuple[HopPortion, ...]
    adjustable: tuple[bool, ...]
    og: float
    post_boil_ph: float | None
    pre_boil_ph: float | None
    flocculation: Flocculation | None
    volume_changes_l: tuple[float, ...]

    def portions_at(self, scale: float) -> tuple[HopPortion, ...]:
        """Apply the same machine mass scaling for proof and verification."""
        return tuple(
            replace(row, grams=row.grams * scale)
            if selected and row.grams is not None
            else row
            for row, selected in zip(self.portions, self.adjustable, strict=True)
        )

    def enclose(
        self, factor: Interval, kinetics: HotKinetics
    ) -> bool | EnclosureFailure:
        """Certify the complete box, or distinguish a proven invalid AA input."""
        try:
            return self._enclose(factor, kinetics)
        except OverflowError, ZeroDivisionError, ValueError:
            return False

    def _enclose(
        self, factor: Interval, kinetics: HotKinetics
    ) -> bool | EnclosureFailure:
        boil, post_boil_l = kettle_inputs(self.profile)
        by_time = {boundary.minute: boundary for boundary in kinetics.boundaries}

        lower = _portion_inputs(
            self.portions_at(float(factor.low)), boil, by_time.keys()
        )
        upper = _portion_inputs(
            self.portions_at(float(factor.high)), boil, by_time.keys()
        )
        if isinstance(lower, ForecastUnavailable) or isinstance(
            upper, ForecastUnavailable
        ):
            return False
        # Both endpoints retain the original index. Sorting by time and
        # index preserves their matching without sorting on varying masses.
        lower.sort()
        upper.sort()
        pairs = zip(lower, upper, strict=True)
        volume = apply_volume_changes(post_boil_l, self.volume_changes_l)
        concentration = volume.retained_fraction / volume.volume_l
        ph, _ = _end_ph(boil, self.post_boil_ph, self.pre_boil_ph)
        ferment, iaa_factor, oaa_factor = _forecast_factors(
            ph, concentration, self.flocculation
        )
        mature = _age_factor(42)
        intervals = iter(kinetics.intervals)
        step = next(intervals, None)
        dissolved = B(0)
        aging, polyphenols, spreads, available, iso_alpha = [], [], [], [], []
        for minute, members in groupby(pairs, key=lambda pair: pair[0][0]):
            while step is not None and step.end <= minute:
                dissolved *= step.transition.a
                step = next(intervals, None)
            current_l = (
                post_boil_l
                if minute == boil
                else self.profile.spans[0].volume_l(minute)
            )
            previous = dissolved / current_l
            if previous.low >= SATURATION_LIMIT or previous.high < 0:
                return EnclosureFailure.OUTSIDE_MODEL
            if previous.high >= SATURATION_LIMIT or previous.low < 0:
                return False
            rows = tuple(members)
            loads = [Binary64(lo[3] * lo[5], hi[3] * hi[5]) for lo, hi in rows]
            load = Binary64.sum([item / current_l for item in loads])
            growth, q = _growth_and_fraction(previous, load)
            dissolved += growth * current_l
            boundary = by_time[minute]
            transition = boundary.to_end
            iaa_yield = transition.b + transition.withdrawn_from_aa
            factors = boundary.gravity_factors(self.og)
            gravity = factors[0]
            for (lo, hi), aa_load in zip(rows, loads, strict=True):
                _, _, weight, aa, ba, f, loss, form = lo
                available.append(aa_load)
                iaa, oaa, oba, pp = _portion_terms(
                    Binary64(weight, hi[2]),
                    Binary64(aa, hi[3]),
                    Binary64(ba, hi[4]),
                    aa_load * q,
                    f,
                    loss,
                    form,
                    iaa_yield,
                    iaa_factor,
                    oaa_factor,
                    ferment,
                    concentration,
                )
                gravity_weight = iaa + 0.9155 * oaa
                aging.append(gravity_weight * gravity + 0.85 * oba)
                polyphenols.append(pp)
                spreads.append(gravity_weight * (max(factors) - min(factors)))
                iso_alpha.append(iaa * gravity * mature)
        if (_CONVERSION * Binary64.sum(spreads)).high > 0.001:
            return False
        malt = 19 * (self.og - 1) * (1 + 1.7348 * (5.75 - ph) / 0.70)
        age_a = _CONVERSION * Binary64.sum(aging)
        if self.profile.inputs is not None and self.profile.inputs.dilute_malt:
            malt *= post_boil_l * concentration
        age_b = malt + _CONVERSION * 0.03066 * Binary64.sum(polyphenols)
        # Construction of the final rounded range checks finiteness.
        _ = age_a * mature + age_b
        if Binary64.sum(available).high > 0:
            Binary64.sum(iso_alpha)
        return True
