"""Resolve effective hop additions by full recipe index."""

# ruff: noqa: TID252
from dataclasses import dataclass
from typing import TYPE_CHECKING

from .hop_plan import HopPlanStatus, hop_plan_status

if TYPE_CHECKING:
    from ..models.generated.batch import Batch
    from ..models.generated.brew import StartedBrew
    from ..models.generated.hop_package import HopPackageFacts
    from ..models.generated.hop_plan import HopPlan
    from ..models.generated.recipe import Recipe
    from ..models.generated.vendor.beerjson.hop import HopAdditionType


@dataclass(frozen=True, slots=True)
class EffectiveHop:
    """Effective identity and dose at one full recipe index."""

    index: int
    addition: HopAdditionType
    aa_known: bool


def effective_plan(
    batch: Batch, original: Recipe, *, status: HopPlanStatus | None = None
) -> HopPlan | None:
    """Select the live current plan or the explicitly pinned started plan."""
    if "recipe" in batch["brew"]:
        plan = start_plan(batch)
        correction = batch.get("hop_correction")
        if plan is not None and correction is not None:
            grams = correction["grams"]
            return {
                **plan,
                "additions": [
                    {**row, "grams": grams[key]}
                    if (key := str(row["recipe_addition_index"])) in grams
                    else row
                    for row in plan["additions"]
                ],
                "forecast": correction["forecast"],
            }
        return plan
    if (
        status if status is not None else hop_plan_status(batch, original)
    ) is HopPlanStatus.CURRENT:
        return batch.get("hop_plan")
    return None


def start_plan(batch: Batch) -> HopPlan | None:
    """Return the unchanged plan chosen at brew start."""
    return batch.get("hop_plan") if batch.get("hop_plan_at_start") == "plan" else None


def validate_hop_correction(batch: Batch) -> None:
    """Check that the stored correction changes only pinned adjustable masses."""
    correction = batch.get("hop_correction")
    if correction is None:
        return
    plan = start_plan(batch)
    if plan is None or "forecast" not in plan:
        raise ValueError("A hop correction requires a pinned start forecast")
    adjustable = {
        str(row["recipe_addition_index"])
        for row in plan["additions"]
        if row["in_correction_group"] and "grams" in row
    }
    if correction["grams"].keys() != adjustable:
        raise ValueError("A hop correction must cover the pinned correction group")


def same_variety(first: str, second: str) -> bool:
    """Compare explicit names without guessing catalog equivalence."""
    return first.strip().casefold() == second.strip().casefold()


def hop_identity(
    original: HopAdditionType, variety: str, facts: HopPackageFacts | None
) -> tuple[HopAdditionType, bool]:
    """Build the effective identity and preserve whether AA is available."""
    if facts is None and same_variety(original["name"], variety):
        return {**original, "name": variety}, True
    result: HopAdditionType = {
        "name": variety,
        "amount": original["amount"],
        "timing": original["timing"],
        "alpha_acid": original["alpha_acid"],
    }
    aa = facts.get("declared_aa_pct") if facts is not None else None
    if aa is not None:
        result["alpha_acid"] = {"unit": "%", "value": aa}
    if facts is not None:
        if (form := facts.get("form")) is not None and form["kind"] != "unsupported":
            result["form"] = "pellet" if form["kind"] == "pellet" else "leaf"
        if (year := facts.get("harvest_year")) is not None:
            result["year"] = str(year["value"])
        if (code := facts.get("growing_origin", {}).get("country_code")) is not None:
            result["origin"] = code
    return result, aa is not None


def effective_hops(recipe: Recipe, plan: HopPlan) -> list[EffectiveHop]:
    """Keep dry, unsupported and hot additions in original order."""
    original = recipe["beerjson"]["ingredients"].get("hop_additions", [])
    result = []
    for item in plan["additions"]:
        index = item["recipe_addition_index"]
        source = original[index]
        package = plan["packages"].get(item.get("package_id", ""))
        addition, aa_known = hop_identity(
            source, item["variety"], package["passport"]["facts"] if package else None
        )
        if "grams" in item:
            addition["amount"] = {"unit": "g", "value": item["grams"]}
        result.append(EffectiveHop(index, addition, aa_known))
    return result


def project_recipe(recipe: Recipe, hops: list[EffectiveHop]) -> Recipe:
    """Project the effective composition without mutating its source."""
    if not hops:
        return recipe
    beer = recipe["beerjson"]
    return {
        **recipe,
        "beerjson": {
            **beer,
            "ingredients": {
                **beer["ingredients"],
                "hop_additions": [hop.addition for hop in hops],
            },
        },
    }


def project_started_batch(batch: Batch, brew: StartedBrew) -> Batch:
    """Supply a temporary process context without changing persisted history."""
    return {**batch, "brew": project_brew(batch, brew)}


def project_brew(batch: Batch, brew: StartedBrew) -> StartedBrew:
    """Give the existing process engine and readers the effective composition."""
    recipe = brew["recipe"]
    plan = effective_plan(batch, recipe)
    if plan is None:
        return brew
    return {**brew, "recipe": project_recipe(recipe, effective_hops(recipe, plan))}
