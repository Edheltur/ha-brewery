"""Build and assess unpublished batch hop plans from pinned inputs."""

# Relative imports also work in the release ZIP.
# ruff: noqa: TID252
from calendar import monthrange
from collections import Counter
from copy import deepcopy
from dataclasses import dataclass
from datetime import date
from enum import StrEnum
from json import loads
from pathlib import Path
from typing import TYPE_CHECKING, Literal

from ..domain.calculations.hop_aging import (
    ASSUMPTIONS_VERSION,
    CatalogRange,
    DateIssue,
    Hemisphere,
    PackageDates,
    Packaging,
    StorageConditions,
    estimate_aging,
)
from ..domain.efsm.addition_timing import duration_seconds
from ..domain.efsm.smph_sugar import planned_sugar
from ..domain.quantities import is_mass
from .fingerprint import json_fingerprint

if TYPE_CHECKING:
    from ..domain.calculations.hop_aging import AcidChoices
    from ..models.generated.batch import Batch
    from ..models.generated.hop_package import (
        HopPackage,
        HopPackageCardSnapshot,
        HopPackageDate,
        HopSnapshotMeasurement,
    )
    from ..models.generated.hop_plan import (
        HopPlan,
        HopPlanAcidChoices,
        HopPlanBasis,
        HopPlanConditions,
        HopPlanPackage,
    )
    from ..models.generated.recipe import Recipe
    from ..models.generated.vendor.beerjson.hop import HopAdditionType


_country_defs = loads(
    (Path(__file__).resolve().parents[1] / "schemas" / "hop-package.json").read_text(
        encoding="utf-8"
    )
)["$defs"]
_COUNTRY_HEMISPHERES = {
    code: hemisphere
    for hemisphere, definition in (
        (Hemisphere.NORTH, "NorthernHopCountry"),
        (Hemisphere.SOUTH, "SouthernHopCountry"),
    )
    for code in _country_defs[definition]["enum"]
}


class HopPlanStatus(StrEnum):
    """Whether an existing plan can be reviewed using the current inputs."""

    ABSENT = "absent"
    CURRENT = "current"
    HISTORICAL = "historical"
    RECONFIRM = "reconfirm"
    REASSIGN = "reassign"


class HopPlanOutdatedError(ValueError):
    """The reviewed basis no longer matches the batch or recipe."""


def hop_plan_basis(batch: Batch, recipe: Recipe) -> HopPlanBasis:
    """Capture relevant inputs from the unscaled recipe and the batch settings."""
    beer = recipe["beerjson"]
    cooling = batch.get("clarifications", {})
    water = batch.get("water_plan", {})
    # Keep display fields and accepted salt doses out of the hot-side basis.
    conditions: HopPlanConditions = {"batch_size": beer["batch_size"]}
    if "original_gravity" in beer:
        conditions["original_gravity"] = beer["original_gravity"]
    boil = beer.get("boil")
    minutes = duration_seconds(boil["boil_time"]) / 60 if boil is not None else 0
    sugar = planned_sugar(beer, minutes)
    conditions["sugar_inputs"] = (
        json_fingerprint(sugar.inputs) if sugar is not None else "unavailable"
    )
    if boil is not None:
        conditions["boil_time"] = boil["boil_time"]
        if "pre_boil_size" in boil:
            conditions["pre_boil_size"] = boil["pre_boil_size"]
    if (residual := cooling.get("expected_kettle_residual_volume")) is not None:
        conditions["expected_kettle_residual_volume"] = residual["volume"]["value"]
    if "chiller_type" in cooling:
        conditions["chiller_type"] = cooling["chiller_type"]
    if "mash_water_volume" in water:
        conditions["mash_water_volume"] = water["mash_water_volume"]
    if "sparge_water_volume" in water:
        conditions["sparge_water_volume"] = water["sparge_water_volume"]
    return {
        "recipe_id": recipe["id"],
        "additions": deepcopy(beer["ingredients"].get("hop_additions", [])),
        "scale": batch.get("recipe_scale", 1),
        "conditions": deepcopy(conditions),
        "version": "1",
    }


def _identity(addition: HopAdditionType) -> str:
    return json_fingerprint(
        (
            addition["name"],
            addition.get("origin"),
            addition.get("producer"),
            addition.get("product_id"),
            addition.get("year"),
        )
    )


def calculation_basis(basis: HopPlanBasis) -> HopPlanBasis:
    """Compare older drafts using only the inputs consumed by the model."""
    conditions = basis["conditions"].copy()
    conditions.pop("author_ibu", None)
    conditions.pop("use_prechiller", None)
    return {**basis, "conditions": conditions}


def hop_plan_status(batch: Batch, recipe: Recipe) -> HopPlanStatus:
    """Classify the plan without changing the saved assignments or quantities."""
    plan = batch.get("hop_plan")
    if plan is None:
        return HopPlanStatus.ABSENT
    saved, current = calculation_basis(plan["basis"]), hop_plan_basis(batch, recipe)
    if "sugar_inputs" not in saved["conditions"] and "forecast" not in plan:
        # Legacy manual plans have no numerical prediction to invalidate.
        current["conditions"].pop("sugar_inputs")
    if saved == current:
        return HopPlanStatus.CURRENT
    old, new = saved["additions"], current["additions"]
    identities = list(map(_identity, old))
    if saved["recipe_id"] != current["recipe_id"] or identities != list(
        map(_identity, new)
    ):
        return HopPlanStatus.REASSIGN
    counts = Counter(identities)
    slots = [
        (key, json_fingerprint(item["timing"]))
        for key, item in zip(identities, old, strict=True)
    ]
    slot_counts = Counter(slots)
    if any(
        before != after
        and counts[slot[0]] > 1
        and (before["timing"] != after["timing"] or slot_counts[slot] > 1)
        for slot, before, after in zip(slots, old, new, strict=True)
    ):
        return HopPlanStatus.REASSIGN
    return HopPlanStatus.RECONFIRM


def _choices(value: AcidChoices) -> HopPlanAcidChoices:
    return {
        "base": value.base,
        "alternatives": list(value.alternatives),
        "from_catalog": value.catalog is not None,
        "reference_conditions_unconfirmed": value.reference_conditions_unconfirmed,
    }


def _catalog_range(
    value: HopSnapshotMeasurement, source: str, version: str
) -> CatalogRange | None:
    if value["kind"] == "unknown":
        return None
    low, high = (
        (value["value"], value["value"])
        if value["kind"] == "point"
        else (value["min"], value["max"])
    )
    return CatalogRange(low / 100, high / 100, source, version)


def catalog_acid_ranges(
    catalog: HopPackageCardSnapshot | None,
) -> tuple[CatalogRange | None, CatalogRange | None]:
    """Resolve the same catalog fractions for planning and dated snapshots."""
    ba = loss = None
    if catalog is not None:
        card, key = catalog["card"], catalog["key"]
        ba = _catalog_range(card["ba_pct"], key["source"], key["version"])
        if card["storage"]["applicability"] == "approximate":
            loss = _catalog_range(
                card["storage"]["loss_pct"], key["source"], key["version"]
            )
    return ba, loss


@dataclass(frozen=True, slots=True)
class _MonthInterval:
    first: date
    last: date


def _reported_month(reported: HopPackageDate | None) -> _MonthInterval | None:
    if reported is None:
        return None
    year, month = map(int, reported["value"].split("-"))
    return _MonthInterval(
        date(year, month, 1),
        date(year, month, monthrange(year, month)[1]),
    )


def _resolve_month_dates(
    purchase: date | None,
    industrial: _MonthInterval | None,
    retail: _MonthInterval | None,
    observed: date,
    harvest_year: int | None,
    evaluated_on: date,
) -> tuple[date, date | None, date | None] | DateIssue:
    """Choose earlier midpoints in reverse chronological order."""
    harvest = date(harvest_year, 1, 1) if harvest_year is not None else date.min
    if purchase is not None and purchase > min(observed, evaluated_on):
        return DateIssue.BREW_BEFORE_PURCHASE
    retail_limit = purchase if purchase is not None else observed
    if retail is not None and retail.first > retail_limit:
        return DateIssue.RETAIL_AFTER_LIMIT
    industrial_limit = min(retail_limit, retail.last) if retail else retail_limit
    if industrial is not None and industrial.first > industrial_limit:
        return DateIssue.INDUSTRIAL_AFTER_LIMIT
    if industrial_limit < harvest or any(
        period is not None and period.last < harvest for period in (industrial, retail)
    ):
        return DateIssue.BEFORE_HARVEST_YEAR
    if purchase is None:
        return DateIssue.MISSING_PURCHASE

    industrial_first = max(harvest, industrial.first) if industrial else harvest
    retail_first = max(industrial_first, retail.first) if retail else industrial_first

    def midpoint(first: date, last: date) -> date:
        return first + (last - first) // 2

    retail_day = None
    if retail is not None:
        retail_day = midpoint(retail_first, min(retail_limit, retail.last))
        industrial_limit = retail_day
    industrial_day = (
        midpoint(industrial_first, min(industrial_limit, industrial.last))
        if industrial is not None
        else None
    )
    return purchase, industrial_day, retail_day


def snapshot_package(passport: HopPackage, evaluated_on: date) -> HopPlanPackage:
    """Evaluate Garetz using only the supplied passport and explicit date."""
    facts = passport["facts"]
    snapshot: HopPlanPackage = {
        "passport": deepcopy(passport),
        "evaluated_on": evaluated_on.isoformat(),
        "aging_version": f"{ASSUMPTIONS_VERSION}/purchase-day-1",
    }
    purchase = (
        date.fromisoformat(facts["purchased"]["value"])
        if "purchased" in facts
        else None
    )
    industrial = _reported_month(facts.get("industrial_packed"))
    retail_date = _reported_month(facts.get("retail_repacked"))
    observed = date.fromisoformat(facts["observed_on"])
    harvest_year = facts["harvest_year"]["value"] if "harvest_year" in facts else None
    reported_dates: tuple[
        tuple[
            Literal["industrial_packed", "retail_repacked"],
            _MonthInterval | None,
        ],
        ...,
    ] = (
        ("industrial_packed", industrial),
        ("retail_repacked", retail_date),
    )
    resolved = _resolve_month_dates(
        purchase, industrial, retail_date, observed, harvest_year, evaluated_on
    )
    if isinstance(resolved, DateIssue):
        snapshot["unavailable_reason"] = resolved.value
        return snapshot
    purchase_day, industrial_day, retail_day = resolved

    ba, loss = catalog_acid_ranges(passport.get("catalog"))
    retail, home = facts.get("retail_storage", {}), facts.get("home_storage", {})
    aa = facts.get("declared_aa_pct")
    origin = facts.get("growing_origin", {})
    manual_hemisphere = origin.get("hemisphere")
    hemisphere = _COUNTRY_HEMISPHERES.get(origin.get("country_code", ""))
    if hemisphere is None and manual_hemisphere is not None:
        hemisphere = Hemisphere(manual_hemisphere)
    result = estimate_aging(
        PackageDates(
            observed=observed,
            purchase=purchase_day,
            industrial=industrial_day,
            retail=retail_day,
            harvest_year=harvest_year,
            hemisphere=hemisphere,
        ),
        evaluated_on,
        aa0=aa / 100 if aa is not None else None,
        catalog_ba=ba,
        catalog_loss=loss,
        conditions=StorageConditions(
            retail_c=retail.get("temperature_c"),
            home_c=home.get("temperature_c"),
            home_packaging=Packaging(home["packaging"])
            if "packaging" in home
            else None,
        ),
    )
    if isinstance(result, DateIssue):
        snapshot["unavailable_reason"] = result.value
        return snapshot
    timeline = result.timeline
    snapshot["aging"] = {
        "start": timeline.start.isoformat(),
        "retail": timeline.retail.isoformat() if timeline.retail is not None else None,
        "start_source": timeline.start_source,
        "calendar_hemisphere": timeline.calendar_hemisphere.value
        if timeline.calendar_hemisphere is not None
        else None,
        "purchase": purchase_day.isoformat(),
        "reported_intervals": [
            {
                "fact": key,
                "first": item.first.isoformat(),
                "last": item.last.isoformat(),
            }
            for key, item in reported_dates
            if item is not None
        ],
        "period_days": list(timeline.durations()),
        "factor": result.factor,
        "remaining_aa": result.remaining_aa,
        "ba": _choices(result.ba),
        "loss": _choices(result.loss),
        "exposures": [
            {"days": exp.days, "retail_c": exp.retail_c} for exp in result.exposures
        ],
    }
    return snapshot


def validate_hop_plan_links(plan: HopPlan) -> None:
    """Validate cross-references that JSON Schema cannot express."""
    additions = plan["additions"]
    basis = plan["basis"]["additions"]
    if [item["recipe_addition_index"] for item in additions] != list(range(len(basis))):
        raise ValueError("Hop plan must cover every original hop addition in order")
    packages = plan["packages"]
    if {
        item["package_id"] for item in additions if "package_id" in item
    } != packages.keys():
        raise ValueError("Hop plan packages must exactly cover its assignments")
    if any(key != snapshot["passport"]["id"] for key, snapshot in packages.items()):
        raise ValueError("Hop plan package UUID differs from its passport")
    for item, original in zip(additions, basis, strict=True):
        amount = original["amount"]
        if "unsupported_amount" in item:
            if item["unsupported_amount"] != amount or item["in_correction_group"]:
                raise ValueError("Unsupported hop dose must preserve the recipe amount")
        elif not is_mass(amount):
            raise ValueError("Volume hop doses cannot be replaced with grams")
