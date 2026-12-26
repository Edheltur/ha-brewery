"""Garetz storage estimates from one package's dated facts."""

from calendar import monthrange
from dataclasses import dataclass
from datetime import date
from enum import StrEnum
from math import exp, fsum, log1p
from typing import Literal

ASSUMPTIONS_VERSION = "garetz-1"


class Packaging(StrEnum):
    """Barrier conditions selectable for retail and home storage."""

    VACUUM = "vacuum"
    AIR = "air"


class Hemisphere(StrEnum):
    """Hemisphere of the growing location."""

    NORTH = "north"
    SOUTH = "south"


class DateIssue(StrEnum):
    """Which facts prevent resolving the storage timeline."""

    MISSING_PURCHASE = "missing_purchase"
    MISSING_START = "missing_start"
    RETAIL_AFTER_LIMIT = "retail_after_purchase_or_observation"
    INDUSTRIAL_AFTER_LIMIT = "industrial_after_retail_purchase_or_observation"
    BEFORE_HARVEST_YEAR = "date_before_harvest_year"
    BREW_BEFORE_PURCHASE = "brew_before_purchase"


@dataclass(frozen=True, slots=True)
class RetailDate:
    """Original retail date, optionally month-precision or inferred from a label."""

    year: int
    month: int
    day: int | None = None
    from_manufacture_label: bool = False

    def __post_init__(self) -> None:
        date(self.year, self.month, self.day if self.day is not None else 1)

    def latest(self) -> date:
        """Return the upper endpoint before applying other package facts."""
        day = self.day
        if day is None:
            day = monthrange(self.year, self.month)[1]
        return date(self.year, self.month, day)


@dataclass(frozen=True, slots=True)
class PackageDates:
    """Original facts. Hemisphere comes only from the growing location."""

    observed: date
    purchase: date | None = None
    industrial: date | None = None
    retail: RetailDate | None = None
    harvest_year: int | None = None
    hemisphere: Hemisphere | None = None


@dataclass(frozen=True, slots=True)
class StorageTimeline:
    """Resolved dates plus the basis for using the AA on the label."""

    facts: PackageDates
    brew: date
    start: date
    retail: date | None
    start_source: Literal["industrial_date", "harvest_calendar", "limited_calendar"]
    calendar_hemisphere: Hemisphere | None

    def durations(self) -> tuple[int, int, int]:
        """Return industrial, retail and home days in chronological order."""
        purchase = self.facts.purchase
        if purchase is None:
            raise ValueError("A resolved timeline requires a purchase date")
        retail_end = self.retail if self.retail is not None else purchase
        return (
            (retail_end - self.start).days,
            (purchase - retail_end).days,
            (self.brew - purchase).days,
        )


def resolve_timeline(facts: PackageDates, brew: date) -> StorageTimeline | DateIssue:
    """Resolve the latest compatible retail date and the AA reference date."""
    limit = min(facts.purchase, facts.observed) if facts.purchase else facts.observed
    retail = None
    if facts.retail is not None:
        retail = facts.retail.latest()
        if facts.retail.day is None:
            retail = min(retail, limit)
        if retail > limit or (retail.year, retail.month) != (
            facts.retail.year,
            facts.retail.month,
        ):
            return DateIssue.RETAIL_AFTER_LIMIT
        limit = retail
    if facts.industrial is not None and facts.industrial > limit:
        return DateIssue.INDUSTRIAL_AFTER_LIMIT
    if facts.harvest_year is not None:
        earliest = date(facts.harvest_year, 1, 1)
        if limit < earliest or (
            facts.industrial is not None and facts.industrial < earliest
        ):
            return DateIssue.BEFORE_HARVEST_YEAR
    if facts.purchase is None:
        return DateIssue.MISSING_PURCHASE
    if brew < facts.purchase:
        return DateIssue.BREW_BEFORE_PURCHASE
    if facts.industrial is not None:
        return StorageTimeline(
            facts, brew, facts.industrial, retail, "industrial_date", None
        )
    if facts.harvest_year is None and retail is None:
        return DateIssue.MISSING_START
    return _calendar_timeline(facts, brew, retail, limit)


def _calendar_timeline(
    facts: PackageDates, brew: date, retail: date | None, limit: date
) -> StorageTimeline:
    year = facts.harvest_year if facts.harvest_year is not None else limit.year
    anchors = []
    for hemisphere, month in ((Hemisphere.NORTH, 11), (Hemisphere.SOUTH, 5)):
        if facts.hemisphere is not None and hemisphere != facts.hemisphere:
            continue
        anchor = date(year, month, 1)
        if anchor > limit and facts.harvest_year is None and year > 1:
            anchor = date(year - 1, month, 1)
        if anchor <= limit:
            anchors.append((anchor, hemisphere))
    if not anchors:
        return StorageTimeline(facts, brew, limit, retail, "limited_calendar", None)
    start, hemisphere = max(anchors)
    return StorageTimeline(facts, brew, start, retail, "harvest_calendar", hemisphere)


@dataclass(frozen=True, slots=True)
class CatalogRange:
    """Point or range from a selected card, in fractions of one."""

    low: float
    high: float
    source: str
    version: str


@dataclass(frozen=True, slots=True)
class AcidChoices:
    """Base and distinct alternatives with their original catalog provenance."""

    base: float
    alternatives: tuple[float, ...]
    catalog: CatalogRange | None
    reference_conditions_unconfirmed: bool = False


def _acid_choices(
    catalog: CatalogRange | None,
    defaults: tuple[float, tuple[float, ...]],
    *,
    is_loss: bool,
) -> AcidChoices:
    if catalog is None:
        return AcidChoices(*defaults, None)
    low, high = catalog.low, catalog.high
    if not 0 <= low <= high <= 1 or (is_loss and high == 1):
        raise ValueError("Invalid catalog acid fraction range")
    base = low if is_loss else (low + high) / 2
    alternatives = tuple(value for value in dict.fromkeys((low, high)) if value != base)
    # Catalog L approximates the reference exposure under unknown test conditions.
    return AcidChoices(
        base, alternatives, catalog, reference_conditions_unconfirmed=is_loss
    )


@dataclass(frozen=True, slots=True)
class StorageConditions:
    """Explicit selections, with None recording unconfirmed assumptions."""

    retail_c: Literal[4, 12, 20] | None = None
    home_c: Literal[-18, 4, 20] | None = None
    retail_packaging: Packaging | None = None
    home_packaging: Packaging | None = None


@dataclass(frozen=True, slots=True)
class StoragePeriod:
    """One Garetz exposure with temperature in °C and packing factor SF."""

    days: int
    temperature_c: int
    packing_factor: float


def equivalent_days(periods: tuple[StoragePeriod, ...]) -> float:
    """Compute D in days at 20 °C in air."""
    return fsum(
        period.days * 2 ** ((period.temperature_c - 20) / 15) * period.packing_factor
        for period in periods
    )


def retention(days: float, loss: float) -> float:
    """Compute the common fraction F remaining for AA and BA."""
    return exp(log1p(-loss) * (days / 180))


@dataclass(frozen=True, slots=True)
class Exposure:
    """One retail temperature scenario with its unrounded equivalent days."""

    retail_c: int | None
    days: float


@dataclass(frozen=True, slots=True)
class AgingEstimate:
    """Inputs and independent scenario axes for one dated package estimate."""

    timeline: StorageTimeline
    conditions: StorageConditions
    aa0: float | None
    ba: AcidChoices
    loss: AcidChoices
    exposures: tuple[Exposure, ...]
    assumptions_version: str = ASSUMPTIONS_VERSION

    @property
    def factor(self) -> float:
        """Base preservation factor, available even without a label AA."""
        return retention(self.exposures[0].days, self.loss.base)

    @property
    def remaining_aa(self) -> float | None:
        """Base AA in the same fraction units as the original AA."""
        return self.aa0 * self.factor if self.aa0 is not None else None


def _packing_factor(packaging: Packaging | None) -> float:
    return 1.0 if packaging == Packaging.AIR else 0.5


def acid_choices(
    catalog_ba: CatalogRange | None,
    catalog_loss: CatalogRange | None,
) -> tuple[AcidChoices, AcidChoices]:
    """Resolve the shared chemistry defaults if catalog inputs are unavailable."""
    return (
        _acid_choices(catalog_ba, (0.0475, (0.02, 0.09)), is_loss=False),
        _acid_choices(catalog_loss, (0.25, (0.35, 0.40)), is_loss=True),
    )


def estimate_aging(
    facts: PackageDates,
    brew: date,
    *,
    aa0: float | None = None,
    catalog_ba: CatalogRange | None = None,
    catalog_loss: CatalogRange | None = None,
    conditions: StorageConditions = StorageConditions(),
) -> AgingEstimate | DateIssue:
    """Estimate aging from label AA and catalog fractions without changing facts."""
    timeline = resolve_timeline(facts, brew)
    if isinstance(timeline, DateIssue):
        return timeline
    if aa0 is not None and not 0 <= aa0 <= 1:
        raise ValueError("Invalid label AA fraction")
    ba, loss = acid_choices(catalog_ba, catalog_loss)
    industrial, retail, home = timeline.durations()
    fixed = (
        StoragePeriod(industrial, 2, 0.05),
        StoragePeriod(
            home, conditions.home_c or -18, _packing_factor(conditions.home_packaging)
        ),
    )
    exposures: tuple[Exposure, ...]
    if not retail:
        exposures = (Exposure(None, equivalent_days(fixed)),)
    else:
        temperatures = (
            (conditions.retail_c,) if conditions.retail_c is not None else (4, 12, 20)
        )
        exposures = tuple(
            Exposure(
                temperature,
                equivalent_days(
                    (
                        *fixed,
                        StoragePeriod(
                            retail,
                            temperature,
                            _packing_factor(conditions.retail_packaging),
                        ),
                    )
                ),
            )
            for temperature in temperatures
        )
    return AgingEstimate(timeline, conditions, aa0, ba, loss, exposures)
