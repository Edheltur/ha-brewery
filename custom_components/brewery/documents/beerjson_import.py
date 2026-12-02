"""Prepare an imported BeerJSON recipe for the brewery catalog."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
import re
from typing import TYPE_CHECKING
from unicodedata import normalize

from .schema_loader import DocumentValidationError

if TYPE_CHECKING:
    from ..domain.models.generated.vendor.beerjson.recipe import RecipeType
    from .schema_loader import DocumentLoader

_SALT_NAMES = frozenset(
    {
        "calcium chloride",
        "calcium chloride anhydrous",
        "calcium chloride dihydrate",
        "cacl2",
        "cacl2·2h2o",
        "хлорид кальция",
        "calcium sulfate",
        "calcium sulphate",
        "calcium sulfate dihydrate",
        "calcium sulphate dihydrate",
        "caso4",
        "caso4·2h2o",
        "gypsum",
        "сульфат кальция",
        "гипс",
        "magnesium sulfate",
        "magnesium sulphate",
        "magnesium sulfate heptahydrate",
        "magnesium sulphate heptahydrate",
        "mgso4",
        "mgso4·7h2o",
        "epsom salt",
        "epsom salts",
        "сульфат магния",
        "sodium bicarbonate",
        "nahco3",
        "baking soda",
        "гидрокарбонат натрия",
        "пищевая сода",
        "sodium chloride",
        "nacl",
        "table salt",
        "хлорид натрия",
        "поваренная соль",
        "calcium carbonate",
        "caco3",
        "chalk",
        "карбонат кальция",
        "мел",
    }
)
_ACID_NAMES = frozenset(
    {
        "lactic acid",
        "молочная кислота",
        "phosphoric acid",
        "фосфорная кислота",
        "ортофосфорная кислота",
        "citric acid",
        "лимонная кислота",
        "acetic acid",
        "уксусная кислота",
        "malic acid",
        "яблочная кислота",
        "tartaric acid",
        "винная кислота",
        "h3po4",
    }
)
_ACID_CONCENTRATION = re.compile(r" +[0-9]+(?:[.,][0-9]+)? *%$")


def import_recipe(
    document: str,
    position: int,
    *,
    loader: DocumentLoader,
    keep_water_agents: frozenset[int] = frozenset(),
) -> RecipeType:
    """Load one recipe using zero-based indexes into the original BeerJSON arrays.

    Only explicitly selected ambiguous water agents are retained. The result is
    the BeerJSON portion of a catalog entry, ready for assignment of its ID.
    """
    recipes = loader.beerjson(document)["beerjson"].get("recipes", [])
    if type(position) is not int or not 0 <= position < len(recipes):
        raise DocumentValidationError(
            f"$.beerjson.recipes: position {position!r} is outside the recipe list"
        )

    recipe = recipes[position]
    ingredients = recipe["ingredients"]
    additions = ingredients.get("miscellaneous_additions")
    ambiguous: set[int] = set()
    retained = []
    for index, addition in enumerate(additions or ()):
        if addition["type"] == "water agent":
            name = " ".join(normalize("NFKC", addition["name"]).casefold().split())
            if name in _SALT_NAMES:
                continue
            if _ACID_CONCENTRATION.sub("", name) not in _ACID_NAMES:
                ambiguous.add(index)
                if index not in keep_water_agents:
                    continue
        retained.append(addition)

    invalid = keep_water_agents - ambiguous
    if invalid:
        raise DocumentValidationError(
            f"$.beerjson.recipes[{position}].ingredients.miscellaneous_additions: "
            f"expected ambiguous water agent positions, got {sorted(invalid)}"
        )
    if additions is not None:
        ingredients["miscellaneous_additions"] = retained
    return recipe
