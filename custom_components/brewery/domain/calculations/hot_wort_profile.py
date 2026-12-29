"""Pure SMPH hot wort profile, in minutes from boil start and liters at 20 °C."""

from bisect import bisect_right
from dataclasses import dataclass, field
from enum import StrEnum
from fractions import Fraction
from itertools import pairwise
from math import exp, fsum, isfinite, log, pi
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

_CUTOFF_C = 50.0
_ONE_PASS_L_MIN = 2.082


class CoolingMethod(StrEnum):
    """Supported kettle cooling modes."""

    UNKNOWN = "unknown"
    NONE = "none"
    IMMERSION = "immersion"
    COUNTERFLOW = "counterflow"
    PLATE = "plate"


class CoolingSource(StrEnum):
    """Provenance of the cooling portion used in the profile."""

    MODEL = "model"
    MEASURED = "measured"
    MEASURED_AND_MODEL = "measured_and_model"


class ProfileUnavailable(ValueError):
    """The supplied plan or facts cannot establish a supported profile."""


@dataclass(frozen=True)
class TemperatureSample:
    """One normalized observation or an explicit gap."""

    minute: float
    celsius: float | None


@dataclass(frozen=True)
class TemperatureSpan:
    """A single temperature law on a closed time interval."""

    start: float
    end: float
    _evaluate: Callable[[float], float]

    def celsius(self, minute: float) -> float:
        """Evaluate the temperature inside the span."""
        if not self.start <= minute <= self.end:
            raise ValueError("Time is outside the temperature span")
        return self._evaluate(minute)


@dataclass(frozen=True)
class HotSpan:
    """One thermal span and its evaporative and flow volume balance."""

    temperature: TemperatureSpan
    start_volume_l: float
    evaporation_l_min: float
    flow_l_min: float
    boiling: bool = False
    future_additions: tuple[tuple[float, float], ...] = ()
    cooling_additions: tuple[tuple[float, float], ...] = ()

    def volume_l(self, minute: float) -> float:
        """Hot volume on this span, bounded below by the empty kettle."""
        start = self.temperature.start
        if not start <= minute <= self.temperature.end:
            raise ValueError("Time is outside the hot span")
        next_addition = bisect_right(
            self.future_additions, minute, key=lambda dose: dose[0]
        )
        future = (
            self.future_additions[next_addition][1]
            if next_addition < len(self.future_additions)
            else 0.0
        )
        return max(
            0.0,
            self.start_volume_l
            - self.flow_l_min * (minute - start)
            - self._evaporated_l(minute)
            - future
            + fsum(delta for time, delta in self.cooling_additions if time <= minute),
        )

    def _evaporated_l(self, minute: float) -> float:
        if not self.evaporation_l_min:
            return 0.0
        start = self.temperature.start
        equivalent_minutes = (
            minute - start
            if self.boiling
            else _evaporation_minutes(self.temperature.celsius, start, minute)
        )
        return self.evaporation_l_min * equivalent_minutes


@dataclass(frozen=True)
class HotProfileInputs:
    """Normalized inputs retained to bound the exact laws behind the profile."""

    boil_minutes: float
    post_boil_l: float
    evaporation_l_hour: float
    method: CoolingMethod
    boiling_c: float
    samples: tuple[TemperatureSample, ...]
    event_minutes: tuple[float, ...]
    boil_additions: tuple[tuple[float, float], ...] = ()
    cooling_start_addition_l: float = 0.0
    dilute_malt: bool = False


@dataclass(frozen=True)
class HotProfile:
    """Hot spans and ordered boundaries for downstream calculations."""

    spans: tuple[HotSpan, ...]
    boundaries: tuple[float, ...]
    cooling_source: CoolingSource
    end_hot_volume_l: float
    transferred_l: float
    depleted: bool
    inputs: HotProfileInputs | None = field(default=None, compare=False, repr=False)

    @property
    def dilutes_malt(self) -> bool:
        """Whether the sugar model tracks terminal dilution of malt background."""
        return self.inputs is not None and self.inputs.dilute_malt


def span_times(profile: HotProfile, span: HotSpan) -> tuple[float, ...]:
    """Partition a thermal span at original profile boundaries."""
    curve = span.temperature
    return (
        curve.start,
        *(t for t in profile.boundaries if curve.start < t < curve.end),
        curve.end,
    )


@dataclass(frozen=True)
class VolumeBalance:
    """Final volume and remaining fraction of a conserved solute."""

    volume_l: float
    retained_fraction: float


def apply_volume_changes(volume_l: float, changes_l: Sequence[float]) -> VolumeBalance:
    """Apply ordered terminal changes (SMPH 08). Negative is loss, positive is water."""
    if not isfinite(volume_l) or volume_l <= 0:
        raise ValueError("Initial volume must be positive and finite")
    retained = 1.0
    for change in changes_l:
        new_volume = volume_l + change
        if not isfinite(new_volume) or new_volume < 0:
            raise ValueError(
                "Volume changes exceed the available wort or are not finite"
            )
        if change < 0:
            retained *= new_volume / volume_l
        volume_l = new_volume
    if volume_l == 0:
        raise ValueError("Final volume must be positive")
    return VolumeBalance(volume_l, retained)


def _evaporation_minutes(
    temperature_c: Callable[[float], float], start: float, end: float
) -> float:
    # SMPH 02, integrated in time. Cap before exp to avoid overflow.
    cap_c = log(3.679294682 / 0.0243) / 0.0502

    def rate(minute: float) -> float:
        return exp(0.0502 * min(temperature_c(minute) - cap_c, 0.0))

    def integrate(
        a: float,
        b: float,
        fa: float,
        fm: float,
        fb: float,
        whole: float,
        tolerance: float,
        depth: int,
    ) -> float:
        mid = a + (b - a) / 2
        fl, fr = rate(a + (mid - a) / 2), rate(mid + (b - mid) / 2)
        left = (mid - a) * (fa + 4 * fl + fm) / 6
        right = (b - mid) * (fm + 4 * fr + fb) / 6
        error = left + right - whole
        if depth == 0 or abs(error) <= 15 * tolerance:
            return left + right + error / 15
        return integrate(
            a, mid, fa, fl, fm, left, tolerance / 2, depth - 1
        ) + integrate(mid, b, fm, fr, fb, right, tolerance / 2, depth - 1)

    fa, fm, fb = rate(start), rate(start + (end - start) / 2), rate(end)
    whole = (end - start) * (fa + 4 * fm + fb) / 6
    return integrate(start, end, fa, fm, fb, whole, 1e-10 * (end - start), 20)


def _crossing(start: float, end: float, residual: Callable[[float], float]) -> float:
    """Locate a descending crossing in a bracket with positive left endpoint."""
    while True:
        middle = start + (end - start) / 2
        if not start < middle < end:
            return end
        if residual(middle) > 0:
            start = middle
        else:
            end = middle


def _endpoint[T: (float, Fraction)](h: T, next_h: T, slope: T, next_slope: T) -> T:
    estimate = ((2 * h + next_h) * slope - h * next_slope) / (h + next_h)
    if estimate * slope <= 0:
        return type(slope)(0)
    if slope * next_slope <= 0 and abs(estimate) > 3 * abs(slope):
        return 3 * slope
    return estimate


def _pchip_slopes[T: (float, Fraction)](
    points: Sequence[tuple[T, T]],
) -> list[T]:
    widths = [b[0] - a[0] for a, b in pairwise(points)]
    slopes = [
        (b[1] - a[1]) / h for (a, b), h in zip(pairwise(points), widths, strict=True)
    ]
    if len(slopes) < 2:
        return slopes * 2
    derivatives = [_endpoint(widths[0], widths[1], slopes[0], slopes[1])]
    for index, (before, after) in enumerate(pairwise(slopes)):
        left, right = widths[index : index + 2]
        w1, w2 = left + 2 * right, 2 * left + right
        derivatives.append(
            (w1 + w2) / (w1 / before + w2 / after)
            if before * after > 0
            else type(before)(0)
        )
    derivatives.append(_endpoint(widths[-1], widths[-2], slopes[-1], slopes[-2]))
    return derivatives


def _interpolated_spans(points: Sequence[tuple[float, float]]) -> list[TemperatureSpan]:
    if len(points) < 2:
        return []
    if len(points) == 2:
        (start, first), (end, last) = points
        return [
            TemperatureSpan(
                start,
                end,
                lambda t: first + (last - first) * ((t - start) / (end - start)),
            )
        ]
    derivatives = _pchip_slopes(points)
    return [
        _hermite_span(a, b, da, db)
        for (a, b), (da, db) in zip(
            pairwise(points), pairwise(derivatives), strict=True
        )
    ]


def _hermite_span(
    a: tuple[float, float], b: tuple[float, float], da: float, db: float
) -> TemperatureSpan:
    start, first = a
    end, last = b
    width = end - start
    delta = last - first
    # Cubic Hermite expressed in the Bernstein basis.
    control_a, control_b = width * da / 3, delta - width * db / 3

    def temperature(minute: float) -> float:
        t = (minute - start) / width
        u = 1 - t
        return first + t * (3 * u * (u * control_a + t * control_b) + t * t * delta)

    return TemperatureSpan(start, end, temperature)


def _exponential(
    start: float, first: float, ambient: float, rate: float
) -> TemperatureSpan:
    if rate <= 0 or not isfinite(rate):
        raise ProfileUnavailable("Cooling rate is not representable")
    end = start + log((first - ambient) / (_CUTOFF_C - ambient)) / rate
    if not isfinite(end) or end <= start:
        raise ProfileUnavailable("Cooling duration is not representable")
    return TemperatureSpan(
        start, end, lambda t: ambient + (first - ambient) * exp(-rate * (t - start))
    )


def _usable_samples(
    start: float, boiling_c: float, samples: Sequence[TemperatureSample]
) -> list[tuple[float, float]]:
    anchor = (start, boiling_c)
    points = [anchor]
    indices = {start: 0}
    for index, sample in enumerate(samples):
        time, value = sample.minute, sample.celsius
        if index == 0 and time == start:
            if value is None or not isfinite(value):
                break
            points[0] = (time, value)
        elif time in indices:
            # Drop the ambiguous timestamp itself. The model anchor is still available.
            return points[: indices[time]] or [anchor]
        elif (
            not isfinite(time)
            or time <= points[-1][0]
            or value is None
            or not isfinite(value)
        ):
            break
        else:
            indices[time] = len(points)
            points.append((time, value))
        if points[-1][1] <= _CUTOFF_C:
            # Only records at the candidate timestamp can invalidate this cutoff.
            if any(
                samples[later].minute == time
                for later in range(index + 1, len(samples))
            ):
                return points[:-1] or [anchor]
            break
    return points


def _cooling_spans(
    method: CoolingMethod,
    start: float,
    boiling_c: float,
    volume_l: float,
    samples: Sequence[TemperatureSample],
) -> tuple[list[TemperatureSpan], CoolingSource, float]:
    if method == CoolingMethod.UNKNOWN:
        raise ProfileUnavailable("Cooling method is unknown")
    if method in (CoolingMethod.COUNTERFLOW, CoolingMethod.PLATE):
        area_cm2 = pi * (36.83 / 2) ** 2
        rate = 0.0002925 * area_cm2 / volume_l + 0.0053834
        return (
            [_exponential(start, boiling_c, 46.3, rate)],
            CoolingSource.MODEL,
            _ONE_PASS_L_MIN,
        )

    points = _usable_samples(start, boiling_c, samples)
    spans = _interpolated_spans(points)
    last_time, last_c = points[-1]
    if last_c <= _CUTOFF_C:
        if spans and last_c < _CUTOFF_C:
            span = spans[-1]
            end = _crossing(span.start, span.end, lambda t: span.celsius(t) - _CUTOFF_C)
            spans[-1] = TemperatureSpan(span.start, end, span.celsius)
        return spans, CoolingSource.MEASURED, 0.0

    if method != CoolingMethod.IMMERSION:
        raise ProfileUnavailable(
            "Cooling without a chiller requires measurements through 50 °C"
        )
    first = points[0][1]
    rate = 0.6075 * exp(-0.0704 * volume_l)
    if last_time > start and first > last_c:
        rate = log((first - 20) / (last_c - 20)) / (last_time - start)
    source = CoolingSource.MEASURED_AND_MODEL if spans else CoolingSource.MODEL
    spans.append(_exponential(last_time, last_c, 20, rate))
    return spans, source, 0.0


def build_hot_profile(
    *,
    boil_minutes: float,
    post_boil_l: float,
    evaporation_l_hour: float,
    method: CoolingMethod,
    boiling_c: float = 100.0,
    samples: Sequence[TemperatureSample] = (),
    event_minutes: Sequence[float] = (),
    boil_additions: Sequence[tuple[float, float]] = (),
    cooling_start_addition_l: float = 0.0,
    dilute_malt: bool = False,
    cooling_additions: Sequence[tuple[float, float]] = (),
) -> HotProfile:
    """Build from normalized inputs. Supply samples in journal order, including gaps.

    Both immersion setups use IMMERSION. One-pass profiles model the hot wort
    in the kettle independently of outlet measurements. Boundary times are
    unique, and callers retain the events at each time.
    """
    if (
        not all(
            map(isfinite, (boil_minutes, post_boil_l, evaporation_l_hour, boiling_c))
        )
        or not isfinite(cooling_start_addition_l)
        or cooling_start_addition_l < 0
        or any(
            not isfinite(t) or t <= boil_minutes or not isfinite(v) or v < 0
            for t, v in cooling_additions
        )
        or boil_minutes < 0
        or post_boil_l <= 0
        or evaporation_l_hour < 0
        or boiling_c <= _CUTOFF_C
        or not all(isfinite(t) and t >= 0 for t in event_minutes)
        or any(
            not 0 <= t <= boil_minutes or not isfinite(v) or v < 0
            for t, v in boil_additions
        )
    ):
        raise ValueError("Invalid hot profile inputs")
    cooling_volume = post_boil_l + cooling_start_addition_l
    if (cooling_start_addition_l or cooling_additions) and method in (
        CoolingMethod.COUNTERFLOW,
        CoolingMethod.PLATE,
    ):
        raise ProfileUnavailable(
            "Sugar distribution during one-pass cooling is unknown"
        )
    cooling, source, flow = _cooling_spans(
        method, boil_minutes, boiling_c, cooling_volume, samples
    )
    evaporation = evaporation_l_hour / 60
    initial_volume = post_boil_l + evaporation * boil_minutes
    if not isfinite(initial_volume):
        raise ValueError("Initial hot volume is not finite")
    spans = []
    if boil_minutes:
        boil = TemperatureSpan(0, boil_minutes, lambda _: boiling_c)
        # Anchor at the measured end volume. Sugar at a boundary is dissolved
        # before same-time hops enter the wort.
        future = Fraction(0)
        suffixes = []
        for minute, volume in sorted(boil_additions, reverse=True):
            future += Fraction(volume)
            if initial_volume - evaporation * minute <= float(future):
                raise ProfileUnavailable("Sugar additions imply an empty boil kettle")
            suffixes.append((minute, float(future)))
        spans.append(
            HotSpan(
                boil,
                initial_volume,
                evaporation,
                0,
                boiling=True,
                future_additions=tuple(reversed(suffixes)),
            )
        )

    volume = cooling_volume
    end = boil_minutes
    depleted = False
    transfer_limit_l = post_boil_l
    changes = iter(sorted(cooling_additions))
    change = next(changes, None)
    for curve in cooling:
        doses = []
        while change is not None and change[0] <= curve.end:
            if change[0] < curve.end and source != CoolingSource.MEASURED:
                raise ProfileUnavailable(
                    "Sugar during hot cooling requires a measured batch profile"
                )
            doses.append(change)
            change = next(changes, None)
        span = HotSpan(curve, volume, evaporation, flow, cooling_additions=tuple(doses))
        end = curve.end
        # A dose cannot refill a kettle that already evaporated dry.
        if doses and any(
            volume + fsum(v for minute, v in doses if minute < time)
            <= span._evaporated_l(time)
            for time, _ in doses
        ):
            raise ProfileUnavailable("Sugar additions imply an empty cooling kettle")
        volume = span.volume_l(end)
        if volume == 0:
            if not flow:
                raise ProfileUnavailable(
                    "Evaporation exhausts the wort during batch cooling"
                )
            end = _crossing(curve.start, end, span.volume_l)
            curve = TemperatureSpan(curve.start, end, curve.celsius)
            span = HotSpan(curve, span.start_volume_l, evaporation, flow)
            depleted = True
            transfer_limit_l = max(0.0, span.start_volume_l - span._evaporated_l(end))
        spans.append(span)
        if depleted:
            break

    boundaries = {0.0, boil_minutes, end}
    boundaries.update(span.temperature.end for span in spans)
    boundaries.update(t for t in event_minutes if t <= end)
    boundaries.update(t for t, _ in boil_additions)
    boundaries.update(t for t, _ in cooling_additions if t <= end)
    return HotProfile(
        tuple(spans),
        tuple(sorted(boundaries)),
        source,
        volume,
        min(flow * (end - boil_minutes), transfer_limit_l),
        depleted,
        HotProfileInputs(
            boil_minutes,
            post_boil_l,
            evaporation_l_hour,
            method,
            boiling_c,
            tuple(samples),
            tuple(event_minutes),
            tuple(boil_additions),
            cooling_start_addition_l,
            dilute_malt,
        ),
    )
