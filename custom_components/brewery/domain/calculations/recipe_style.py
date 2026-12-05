"""Compare BeerJSON recipe targets with a BJCP style."""

import re
from dataclasses import dataclass
from math import isclose
from typing import TYPE_CHECKING, Literal, cast

if TYPE_CHECKING:
    from ...models.generated.bjcp import BjcpCatalog, ColorInterval, Style  # noqa: TID252
    from ...models.generated.recipe import RecipeStyleType, RecipeType  # noqa: TID252

type Metric = Literal[
    "original_gravity", "final_gravity", "ibu", "color", "alcohol_by_volume"
]


@dataclass(frozen=True, slots=True)
class StyleRange:
    """A style interval expressed in the corresponding recipe target's units."""

    metric: Metric
    code: str
    minimum: float
    maximum: float
    outside: bool


def find_bjcp_style(catalog: BjcpCatalog, style: RecipeStyleType) -> Style | None:
    """Identify a recipe style in the supplied BJCP catalogue."""
    guide = style["style_guide"]
    if re.search(r"\bbjcp\b", guide, re.IGNORECASE) is None:
        return None
    edition = re.search(r"\b\d{4}\b", guide)
    if edition and int(edition[0]) != catalog["edition"]:
        return None

    name = style["name"].strip().casefold()
    number = style.get("category_number")
    letter = style.get("style_letter", "").strip()
    styles = [
        entry for category in catalog["categories"] for entry in category["styles"]
    ]
    if number is not None and letter:
        code = f"{number}{letter}".casefold()
        styles = [entry for entry in styles if entry["code"].casefold() == code]
        if len(styles) == 1:
            return styles[0]
    matches = [entry for entry in styles if entry["name"].casefold() == name]
    return matches[0] if len(matches) == 1 else None


def _convert_boundary(value: float, unit: str) -> float:
    match unit:
        case "plato" | "brix":
            # ASBC sucrose conversion for recipe targets in extract units.
            return ((135.997 * value - 630.272) * value + 1111.14) * value - 616.868
        case "EBC":
            return value * 1.97
        case _:
            return value


def recipe_style_ranges(recipe: RecipeType, catalog: BjcpCatalog) -> list[StyleRange]:
    """Return comparable ranges for targets present in the recipe."""
    style = recipe.get("style")
    match = find_bjcp_style(catalog, style) if style is not None else None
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
            )
        )
    return result
