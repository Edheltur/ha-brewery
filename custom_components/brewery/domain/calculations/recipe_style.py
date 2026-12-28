"""Compare BeerJSON recipe targets with a BJCP style."""

import re
from dataclasses import dataclass
from math import isclose
from typing import TYPE_CHECKING, Literal, NotRequired, TypedDict, cast

from ..density import extract_from_sg  # noqa: TID252

if TYPE_CHECKING:
    from ...models.generated.bjcp import BjcpCatalog, ColorInterval, Style  # noqa: TID252
    from ...models.generated.recipe import RecipeType  # noqa: TID252

type BjcpFamily = Literal["beer", "mead"]


def bjcp_family(recipe_type: str, style_type: str) -> BjcpFamily | None:
    """Identify compatible BeerJSON recipe and style families."""
    if recipe_type == "mead":
        return "mead" if style_type == "mead" else None
    if recipe_type in {"all grain", "extract", "partial mash"} and style_type == "beer":
        return "beer"
    return None


type Metric = Literal[
    "original_gravity", "final_gravity", "ibu", "color", "alcohol_by_volume"
]


class StyleIdentity(TypedDict):
    """BeerJSON fields used to resolve a style in the local BJCP catalog."""

    name: str
    style_guide: str
    category_number: NotRequired[int]
    style_letter: NotRequired[str]


@dataclass(frozen=True, slots=True)
class StyleRange:
    """A style interval expressed in the corresponding recipe target's units."""

    metric: Metric
    code: str
    minimum: float
    maximum: float
    outside: bool
    value: float
    unit: str


def resolve_bjcp_style(
    catalog: BjcpCatalog,
    style: StyleIdentity,
    *,
    family: BjcpFamily = "beer",
) -> tuple[Style | None, str | None]:
    """Resolve the specific style and the independently usable water-profile code."""
    if catalog.get("family", "beer") != family:
        return None, None
    guide = style["style_guide"]
    if re.search(r"\bbjcp\b", guide, re.IGNORECASE) is None:
        return None, None
    edition = re.search(r"\b\d{4}\b", guide)
    if family == "beer" and re.search(r"\bmead\b", guide, re.IGNORECASE):
        return None, None
    if family == "mead" and (
        edition is None or re.search(r"\bbeer\b", guide, re.IGNORECASE)
    ):
        return None, None
    if edition and int(edition[0]) != catalog["edition"]:
        return None, None

    name = style["name"].strip().casefold()
    number = style.get("category_number")
    letter = style.get("style_letter", "").strip()
    styles = [
        entry for category in catalog["categories"] for entry in category["styles"]
    ]
    if number is not None and letter:
        prefix = "M" if family == "mead" else ""
        code = f"{prefix}{number}{letter}".casefold()
        styles = [entry for entry in styles if entry["code"].casefold() == code]
        if len(styles) == 1:
            return styles[0], styles[0]["code"]
    matches = [
        entry
        for entry in styles
        if entry["name"].casefold() == name
        or (family == "mead" and entry.get("name_ru", "").casefold() == name)
    ]
    if len(matches) == 1:
        return matches[0], matches[0]["code"]
    if number is not None and letter and styles:
        return None, styles[0]["code"]
    return None, None


def _convert_boundary(value: float, unit: str) -> float:
    match unit:
        case "plato" | "brix":
            # ASBC sucrose conversion for recipe targets in extract units.
            return extract_from_sg(value)
        case "EBC":
            return value * 1.97
        case _:
            return value


def recipe_style_ranges(recipe: RecipeType, match: Style | None) -> list[StyleRange]:
    """Return comparable ranges for targets and the matched style."""
    if match is None:
        return []

    ranges = match["ranges"]
    targets: tuple[Metric, ...] = (
        "original_gravity",
        "final_gravity",
        "ibu",
        "color",
        "alcohol_by_volume",
    )
    amounts = (
        recipe.get("original_gravity"),
        recipe.get("final_gravity"),
        recipe.get("ibu_estimate", {}).get("value"),
        recipe.get("color_estimate"),
        recipe.get("alcohol_by_volume"),
    )
    intervals = (
        ranges.get("og"),
        ranges.get("fg"),
        ranges.get("ibu"),
        ranges.get("srm"),
        ranges.get("abv"),
    )
    result: list[StyleRange] = []
    for metric, amount, interval in zip(targets, amounts, intervals, strict=True):
        # Variant-specific ranges need a selection that BeerJSON does not carry.
        if amount is None or interval is None or "min" not in interval:
            continue
        bounds = cast("ColorInterval", interval)
        unit = amount["unit"]
        if unit == "Lovi":
            continue
        minimum = _convert_boundary(bounds["min"], unit)
        maximum = _convert_boundary(bounds["max"], unit)
        # Allow roundoff from unit conversion, including cancellation in the ASBC polynomial.
        tolerance = 1e-10 if unit in {"plato", "brix", "EBC"} else 0.0
        value = amount["value"]
        outside = (
            value < minimum
            and not isclose(value, minimum, rel_tol=0, abs_tol=tolerance)
        ) or (
            value > maximum
            and not isclose(value, maximum, rel_tol=0, abs_tol=tolerance)
        )
        result.append(
            StyleRange(
                metric,
                match["code"],
                minimum,
                maximum,
                outside and not bounds.get("varies_by_fruit", False),
                value,
                unit,
            )
        )
    return result
