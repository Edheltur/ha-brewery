"""Build and assess unpublished batch hop plans from pinned inputs."""

# Relative imports also work in the release ZIP.
# ruff: noqa: TID252
from collections import Counter
from copy import deepcopy
from datetime import date
from enum import StrEnum
from hashlib import sha256
from json import dumps
from typing import TYPE_CHECKING, Literal

from ..domain.calculations.hop_aging import (
    ASSUMPTIONS_VERSION,
    CatalogRange,
    DateIssue,
    Hemisphere,
    PackageDates,
    Packaging,
    RetailDate,
    StorageConditions,
    estimate_aging,
)
from ..domain.quantities import is_mass

if TYPE_CHECKING:
    from ..domain.calculations.hop_aging import AcidChoices
    from ..models.generated.batch import Batch
    from ..models.generated.hop_package import (
        HopPackage,
        HopPackageCardSnapshot,
        HopPackageDate,
        HopRetailDate,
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


class HopPlanStatus(StrEnum):
    """Whether an existing plan can be reviewed using the current inputs."""

    ABSENT = "absent"
    CURRENT = "current"
    HISTORICAL = "historical"
    RECONFIRM = "reconfirm"
    REASSIGN = "reassign"


class HopPlanOutdatedError(ValueError):
    """The reviewed basis no longer matches the batch or recipe."""


def _digest(value: object) -> str:
    return sha256(dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def hop_plan_basis(batch: Batch, recipe: Recipe) -> HopPlanBasis:
    """Capture relevant inputs from the unscaled recipe and the batch settings."""
    beer = recipe["beerjson"]
    cooling = batch.get("clarifications", {})
    water = batch.get("water_plan", {})
    # Keep display fields and accepted salt doses out of the hot-side basis.
    conditions: HopPlanConditions = {"batch_size": beer["batch_size"]}
    if "original_gravity" in beer:
        conditions["original_gravity"] = beer["original_gravity"]
    if (boil := beer.get("boil")) is not None:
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
    return _digest(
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
        (key, _digest(item["timing"]))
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


def _reported_date(
    reported: HopPackageDate | HopRetailDate | None,
) -> RetailDate | None:
    if reported is None:
        return None
    year, month, *days = reported["value"].split("-")
    return RetailDate(
        int(year),
        int(month),
        int(days[0]) if days else None,
        from_manufacture_label=reported["source"] == "retail_manufacture_assumption",
    )


def _earliest(reported: RetailDate) -> date:
    return date(reported.year, reported.month, reported.day or 1)


def _resolve_month_dates(
    purchase: RetailDate | None,
    industrial: RetailDate | None,
    retail: RetailDate | None,
    observed: date,
    harvest_year: int | None,
    evaluated_on: date,
) -> tuple[date, date | None, RetailDate | None] | DateIssue:
    """Choose earlier midpoints in reverse chronological order."""
    harvest = date(harvest_year, 1, 1) if harvest_year is not None else date.min
    retail_limit = min(observed, purchase.latest()) if purchase else observed
    if retail is not None and _earliest(retail) > retail_limit:
        return DateIssue.RETAIL_AFTER_LIMIT
    industrial_limit = min(retail_limit, retail.latest()) if retail else retail_limit
    if industrial is not None and _earliest(industrial) > industrial_limit:
        return DateIssue.INDUSTRIAL_AFTER_LIMIT
    if industrial_limit < harvest or (industrial and industrial.latest() < harvest):
        return DateIssue.BEFORE_HARVEST_YEAR
    if purchase is None:
        return DateIssue.MISSING_PURCHASE

    industrial_first = max(harvest, _earliest(industrial)) if industrial else harvest
    retail_first = (
        max(industrial_first, _earliest(retail)) if retail else industrial_first
    )
    purchase_first = max(retail_first, _earliest(purchase))
    purchase_last = min(purchase.latest(), evaluated_on)
    if purchase_last < purchase_first:
        return DateIssue.BREW_BEFORE_PURCHASE

    def midpoint(first: date, last: date) -> date:
        return first + (last - first) // 2

    purchase_day = midpoint(purchase_first, purchase_last)
    retail_day = None
    if retail is not None:
        chosen = midpoint(
            retail_first, min(retail_limit, retail.latest(), purchase_day)
        )
        retail_day = RetailDate(
            chosen.year, chosen.month, chosen.day, retail.from_manufacture_label
        )
        industrial_limit = chosen
    industrial_day = (
        midpoint(
            industrial_first, min(industrial_limit, industrial.latest(), purchase_day)
        )
        if industrial is not None
        else None
    )
    return purchase_day, industrial_day, retail_day


def snapshot_package(passport: HopPackage, evaluated_on: date) -> HopPlanPackage:
    """Evaluate Garetz using only the supplied passport and explicit date."""
    facts = passport["facts"]
    snapshot: HopPlanPackage = {
        "passport": deepcopy(passport),
        "evaluated_on": evaluated_on.isoformat(),
        "aging_version": ASSUMPTIONS_VERSION,
    }
    purchase = _reported_date(facts.get("purchased"))
    industrial = _reported_date(facts.get("industrial_packed"))
    retail_date = _reported_date(facts.get("retail_repacked"))
    observed = date.fromisoformat(facts["observed_on"])
    harvest_year = facts["harvest_year"]["value"] if "harvest_year" in facts else None
    uses_month = any(
        item is not None and item.day is None
        for item in (purchase, industrial, retail_date)
    )
    reported_dates: tuple[
        tuple[
            Literal["industrial_packed", "retail_repacked", "purchased"],
            RetailDate | None,
        ],
        ...,
    ] = (
        ("industrial_packed", industrial),
        ("retail_repacked", retail_date),
        ("purchased", purchase),
    )
    purchase_day: date | None
    if uses_month:
        snapshot["aging_version"] = f"{ASSUMPTIONS_VERSION}/month-midpoint-1"
        resolved = _resolve_month_dates(
            purchase, industrial, retail_date, observed, harvest_year, evaluated_on
        )
        if isinstance(resolved, DateIssue):
            snapshot["unavailable_reason"] = resolved.value
            return snapshot
        purchase_day, industrial_day, retail_date = resolved
    else:
        purchase_day = _earliest(purchase) if purchase else None
        industrial_day = _earliest(industrial) if industrial else None

    ba, loss = catalog_acid_ranges(passport.get("catalog"))
    retail, home = facts.get("retail_storage", {}), facts.get("home_storage", {})
    aa = facts.get("declared_aa_pct")
    hemisphere = facts.get("growing_origin", {}).get("hemisphere")
    result = estimate_aging(
        PackageDates(
            observed=observed,
            purchase=purchase_day,
            industrial=industrial_day,
            retail=retail_date,
            harvest_year=harvest_year,
            hemisphere=Hemisphere(hemisphere) if hemisphere is not None else None,
        ),
        evaluated_on,
        aa0=aa / 100 if aa is not None else None,
        catalog_ba=ba,
        catalog_loss=loss,
        conditions=StorageConditions(
            retail_c=retail.get("temperature_c"),
            home_c=home.get("temperature_c"),
            retail_packaging=Packaging(retail["packaging"])
            if "packaging" in retail
            else None,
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
        "period_days": list(timeline.durations()),
        "factor": result.factor,
        "remaining_aa": result.remaining_aa,
        "ba": _choices(result.ba),
        "loss": _choices(result.loss),
        "exposures": [
            {"days": exp.days, "retail_c": exp.retail_c} for exp in result.exposures
        ],
    }
    if uses_month and purchase_day is not None:
        snapshot["aging"]["purchase"] = purchase_day.isoformat()
        snapshot["aging"]["reported_intervals"] = [
            {
                "fact": key,
                "first": _earliest(item).isoformat(),
                "last": item.latest().isoformat(),
            }
            for key, item in reported_dates
            if item is not None
        ]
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
