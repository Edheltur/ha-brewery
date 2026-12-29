"""Direct SMPH forecast for one scenario and a complete list of hop additions."""

from dataclasses import dataclass
from enum import StrEnum
from itertools import groupby
from math import exp, expm1, fsum, isfinite, log1p
from typing import TYPE_CHECKING

from ._smph_binary64 import Binary64, saturation_fraction
from ._smph_model import IBU_NORMALIZER, SATURATION_LIMIT, SATURATION_LINEAR
from .hot_wort_profile import apply_volume_changes

if TYPE_CHECKING:
    from collections.abc import Collection, Sequence

    from .hot_wort_profile import HotProfile
    from .smph_kinetics import HotKinetics


_CONVERSION = 50 / float(IBU_NORMALIZER)
_SATURATION_RATE = -log1p(-SATURATION_LINEAR / SATURATION_LIMIT) / SATURATION_LINEAR


class HopUse(StrEnum):
    """Classify additions before computing a whole-batch forecast."""

    BOIL = "boil"
    FIRST_WORT = "first_wort"
    WHIRLPOOL = "whirlpool"
    DRY = "dry"


class HopForm(StrEnum):
    """Forms supported by the kettle oxidation formula."""

    PELLET = "pellet"
    CONE = "cone"


class Flocculation(StrEnum):
    """Yeast flocculation classes used by the fermentation factor."""

    HIGH = "high"
    MEDIUM = "medium"
    LOW = "low"


class PhSource(StrEnum):
    """Origin of the end-of-boil pH used for all components."""

    POST_BOIL = "post_boil"
    PRE_BOIL = "pre_boil"
    DEFAULT = "default"


class ForecastUnavailable(StrEnum):
    """Reason a complete forecast could not be calculated."""

    MISSING_INPUT = "missing_input"
    UNSUPPORTED_ADDITION = "unsupported_addition"
    OUTSIDE_MODEL = "outside_model"
    AMBIGUOUS_GRAVITY = "ambiguous_gravity"


@dataclass(frozen=True)
class HopPortion:
    """One addition. Acid content, retention and reference loss are fractions."""

    use: HopUse
    minute: float | None
    grams: float | None
    alpha: float | None
    beta: float | None
    retention: float | None
    reference_loss: float | None
    form: HopForm | None


@dataclass(frozen=True)
class PortionContribution:
    """Component concentrations at 42 days, plus dissolved AA in mg."""

    dissolved_aa_mg: float
    iaa_mg_l: float
    oaa_mg_l: float
    oba_mg_l: float
    polyphenols_mg_l: float

    @property
    def ibu_42(self) -> float:
        """Return the contribution in IBU at the reference age."""
        return _CONVERSION * fsum(
            (
                self.iaa_mg_l,
                0.9155 * self.oaa_mg_l,
                0.85 * self.oba_mg_l,
                0.03066 * self.polyphenols_mg_l,
            )
        )


@dataclass(frozen=True)
class BatchForecast:
    """Whole-batch IBU and contributions in the caller's portion order."""

    portions: tuple[PortionContribution, ...]
    malt_ibu: float
    ph: float
    ph_source: PhSource
    age_a: float
    age_b: float
    gravity_sensitivity_ibu: float
    iaa_yield_percent_42: float | None

    def ibu_at_age(self, days: float) -> float:
        """Calculate IBU for days since pitching, with the SMPH age cap."""
        return smph_1_ibu_at_age(self.age_a, self.age_b, days)

    @property
    def ibu_42(self) -> float:
        """Return whole-batch IBU at the reference age."""
        return self.ibu_at_age(42)


BEER_AGE_LIMIT_DAYS = 105


def smph_1_ibu_at_age(age_a: float, age_b: float, days: float) -> float:
    """Evaluate the age contract of saved smph-1 coefficients."""
    return age_b + age_a * _age_factor(days)


def _age_factor(days: float) -> float:
    if not isfinite(days) or days < 0:
        raise ValueError("Beer age must be finite and nonnegative")
    return 0.65 + 0.35 * exp(-0.073 * min(days, BEER_AGE_LIMIT_DAYS) / 7)


def _dissolved_growth(previous: float, load: float) -> float:
    """SMPH 03 in concentration units, evaluated without subtracting near equals."""
    if previous >= SATURATION_LINEAR:
        return (SATURATION_LIMIT - previous) * saturation_fraction(
            _SATURATION_RATE * load
        )
    linear = SATURATION_LINEAR - previous
    if load <= linear:
        return load
    return linear + (SATURATION_LIMIT - SATURATION_LINEAR) * saturation_fraction(
        _SATURATION_RATE * (load - linear)
    )


_PortionInput = tuple[float, int, float, float, float, float, float, HopForm]


def _portion_inputs(
    portions: Sequence[HopPortion], boil_minutes: float, by_time: Collection[float]
) -> list[_PortionInput] | ForecastUnavailable:
    inputs: list[_PortionInput] = []
    for index, portion in enumerate(portions):
        minute, grams = portion.minute, portion.grams
        a, b = portion.alpha, portion.beta
        f, loss, form = portion.retention, portion.reference_loss, portion.form
        if (
            minute is None
            or grams is None
            or a is None
            or b is None
            or f is None
            or loss is None
            or form is None
        ):
            return ForecastUnavailable.MISSING_INPUT
        if not (
            0 <= minute <= boil_minutes
            and isfinite(grams * 1000)
            and grams >= 0
            and 0 <= a <= 1
            and 0 <= b <= 1
            and 0 <= f <= 1
            and 0 <= loss < 1
            and form in (HopForm.PELLET, HopForm.CONE)
        ):
            return ForecastUnavailable.OUTSIDE_MODEL
        if minute not in by_time:
            return ForecastUnavailable.MISSING_INPUT
        weight = grams * 1000
        inputs.append((minute, index, weight, weight * a, weight * b, f, loss, form))

    return inputs


def _end_ph(
    boil_minutes: float, post_boil_ph: float | None, pre_boil_ph: float | None
) -> tuple[float, PhSource]:
    if post_boil_ph is not None:
        return post_boil_ph, PhSource.POST_BOIL
    if pre_boil_ph is not None:
        return pre_boil_ph - 0.10 * boil_minutes / 60, PhSource.PRE_BOIL
    return 5.25, PhSource.DEFAULT


def kettle_inputs(profile: HotProfile) -> tuple[float, float]:
    """Return the nominal boil duration and post-boil volume."""
    if profile.inputs is not None and profile.inputs.cooling_start_addition_l:
        return profile.inputs.boil_minutes, profile.inputs.post_boil_l
    first = profile.spans[0]
    boil_minutes = first.temperature.end if first.boiling else 0.0
    post_boil_l = (
        profile.spans[1].start_volume_l
        if first.boiling and len(profile.spans) > 1
        else first.volume_l(boil_minutes)
    )
    return boil_minutes, post_boil_l


def hop_event_volume(
    profile: HotProfile, minute: float, boil: float, post_boil_l: float
) -> float:
    """Volume after any simultaneous sugar dose, before loading hop AA."""
    if minute != boil:
        return profile.spans[0].volume_l(minute)
    return post_boil_l + (
        profile.inputs.cooling_start_addition_l if profile.inputs is not None else 0
    )


def _forecast_factors(
    ph: float, concentration: float, flocculation: Flocculation | None
) -> tuple[float, float, float]:
    ferment = 0.85 * {Flocculation.HIGH: 0.95, Flocculation.LOW: 1.05}.get(
        flocculation or Flocculation.MEDIUM, 1.0
    )
    iaa_factor = 0.51 * max(0, 0.071 * ph + 0.592) * ferment * concentration
    oaa_factor = 0.51 * max(0, 1.178506 * ph - 5.776411) * ferment * concentration
    return ferment, iaa_factor, oaa_factor


def _portion_terms[T: (float, Binary64)](
    weight: T,
    aa: T,
    ba: T,
    assigned: T,
    retention: float,
    loss: float,
    form: HopForm,
    iaa_yield: float,
    iaa_factor: float,
    oaa_factor: float,
    ferment: float,
    concentration: float,
) -> tuple[T, T, T, T]:
    storage = aa * (-expm1(log1p(-loss) * (3.5 / 182.5)) + 0.33 * (1 - retention))
    kettle = 0.11 * assigned * (2 if form == HopForm.PELLET else 1)
    maximum = (
        storage.maximum(kettle)
        if isinstance(storage, Binary64)
        else max(storage, kettle)
    )
    iaa = assigned * iaa_yield * iaa_factor
    oaa = maximum * oaa_factor
    oba = ba * 0.07125 * (1 - retention) * ferment * concentration
    pp = weight * 0.04 * 0.20 * 0.70 * concentration
    return iaa, oaa, oba, pp


def forecast_batch(
    profile: HotProfile | None,
    kinetics: HotKinetics | None,
    portions: Sequence[HopPortion],
    *,
    og: float | None,
    post_boil_ph: float | None = None,
    pre_boil_ph: float | None = None,
    flocculation: Flocculation | None = None,
    volume_changes_l: Sequence[float] = (),
) -> BatchForecast | ForecastUnavailable:
    """Evaluate prepared kinetics from the same profile at specific gram amounts.

    Volume changes are ordered terminal changes under SMPH 08. Pass every hop
    addition so the result can distinguish an unsupported use from an empty batch.
    """
    if any(portion.use != HopUse.BOIL for portion in portions):
        return ForecastUnavailable.UNSUPPORTED_ADDITION
    if profile is None or kinetics is None or og is None:
        return ForecastUnavailable.MISSING_INPUT
    if not profile.spans:
        return ForecastUnavailable.OUTSIDE_MODEL

    boil_minutes, post_boil_l = kettle_inputs(profile)
    ph, ph_source = _end_ph(boil_minutes, post_boil_ph, pre_boil_ph)
    if not isfinite(og) or og <= 0 or not 0 <= ph <= 14:
        return ForecastUnavailable.OUTSIDE_MODEL
    try:
        volume = apply_volume_changes(post_boil_l, volume_changes_l)
    except ValueError:
        return ForecastUnavailable.OUTSIDE_MODEL

    by_time = {boundary.minute: boundary for boundary in kinetics.boundaries}
    inputs = _portion_inputs(portions, boil_minutes, by_time.keys())
    if isinstance(inputs, ForecastUnavailable):
        return inputs

    concentration = volume.retained_fraction / volume.volume_l
    ferment, iaa_factor, oaa_factor = _forecast_factors(ph, concentration, flocculation)
    mature = _age_factor(42)
    ordered = []
    aging_terms = []
    gravity_spreads = []
    available_loads = []
    intervals = iter(kinetics.intervals)
    interval = next(intervals, None)
    dissolved = 0.0
    inputs.sort()
    for minute, rows in groupby(inputs, key=lambda row: row[0]):
        while interval is not None and interval.end <= minute:
            dissolved *= interval.transition.a
            interval = next(intervals, None)
        current_l = hop_event_volume(profile, minute, boil_minutes, post_boil_l)
        previous = dissolved / current_l
        if not 0 <= previous < SATURATION_LIMIT:
            return ForecastUnavailable.OUTSIDE_MODEL
        group = tuple(rows)
        loads = [aa * f / current_l for _, _, _, aa, _, f, _, _ in group]
        try:
            load = fsum(loads)
        except OverflowError:
            return ForecastUnavailable.OUTSIDE_MODEL
        if not isfinite(load):
            return ForecastUnavailable.OUTSIDE_MODEL
        growth = _dissolved_growth(previous, load)
        q = growth / load if load else 0.0
        dissolved += growth * current_l

        boundary = by_time[minute]
        transition = boundary.to_end
        iaa_yield = transition.b + transition.withdrawn_from_aa
        factors = boundary.gravity_factors(og)
        gravity = factors[0]
        for _, index, weight, aa, ba, f, loss, form in group:
            available_loads.append(aa * f)
            assigned = aa * f * q
            iaa, oaa, oba, pp = _portion_terms(
                weight,
                aa,
                ba,
                assigned,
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
            aging_terms.append(gravity_weight * gravity + 0.85 * oba)
            gravity_spreads.append(gravity_weight * (max(factors) - min(factors)))
            ordered.append(
                (
                    index,
                    PortionContribution(
                        assigned,
                        iaa * gravity * mature,
                        oaa * gravity * mature,
                        oba * mature,
                        pp,
                    ),
                )
            )

    contributions = tuple(item for _, item in sorted(ordered, key=lambda row: row[0]))
    spread = _CONVERSION * fsum(gravity_spreads)
    if spread > 0.001:
        return ForecastUnavailable.AMBIGUOUS_GRAVITY
    malt = 19 * (og - 1) * (1 + 1.7348 * (5.75 - ph) / 0.70)
    malt *= post_boil_l * concentration if profile.dilutes_malt else 1.0
    age_a = _CONVERSION * fsum(aging_terms)
    age_b = malt + _CONVERSION * 0.03066 * fsum(
        p.polyphenols_mg_l for p in contributions
    )
    if not all(map(isfinite, (age_a, age_b, age_a * mature + age_b))):
        return ForecastUnavailable.OUTSIDE_MODEL
    total_available = fsum(available_loads)
    yield_percent = (
        100
        * (fsum(p.iaa_mg_l for p in contributions) * volume.volume_l / total_available)
        if total_available
        else None
    )
    return BatchForecast(
        contributions, malt, ph, ph_source, age_a, age_b, spread, yield_percent
    )
