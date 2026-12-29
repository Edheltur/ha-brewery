"""Read-only server lookup in the packaged hop catalog."""

# Relative imports keep this module usable in the release ZIP.
# ruff: noqa: TID252
import re
from copy import deepcopy
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING
from unicodedata import normalize

from .schema_loader import packaged_loader

if TYPE_CHECKING:
    from ..models.generated.hops import (
        HopCard,
        HopCatalogSource,
        HopIdentity,
        HopIdentitySource,
        Hops,
    )

_DATA = Path(__file__).resolve().parents[1] / "data" / "hops.json"
_SELECTION_NUMBER = re.compile(r"(?:wfb|hbc) [0-9]+")


@dataclass(frozen=True, slots=True)
class HopCardKey:
    """Identify a card in one specific catalog snapshot."""

    source: str
    slug: str
    version: str


@dataclass(frozen=True, slots=True)
class HopCandidate:
    """Distinguish matching catalog cards before the caller selects one."""

    key: HopCardKey
    name: str
    catalog_countries: tuple[str, ...]
    identity: HopIdentity
    source_warning: str | None


@dataclass(frozen=True, slots=True)
class HopCardDetails:
    """Return a selected source card with its provenance and test conditions."""

    key: HopCardKey
    card: HopCard
    source: HopCatalogSource
    ihgc: HopIdentitySource
    storage_conditions: str


def _normalized(value: str) -> str:
    value = value.replace("™", "").replace("®", "")
    return " ".join(normalize("NFKC", value).casefold().split())


@cache
def _catalog() -> Hops:
    return packaged_loader().hops(_DATA.read_text(encoding="utf-8"))


def _key(catalog: Hops, slug: str) -> HopCardKey:
    source = catalog["source"]
    return HopCardKey(source["key"], slug, source["produced_at"])


def hop_candidates(
    *, name: str = "", ihgc: str | None = None
) -> tuple[HopCandidate, ...]:
    """Return the union of name, alias and checked IHGC matches in catalog order."""
    query = _normalized(name)
    code = _normalized(ihgc or "")
    if not query and not code:
        return ()
    catalog = _catalog()
    matches: list[HopCandidate] = []
    for card in catalog["cards"]:
        identity = card["identity"]
        card_name = _normalized(card["name"])
        # A base name may refer to several cards with parenthesized variants.
        names = {card_name, card_name.partition(" (")[0]}
        for alias in identity["aliases"]:
            normalized_alias = _normalized(alias)
            names.add(normalized_alias)
            # Compact spelling is recognized only for verified breeding aliases.
            if _SELECTION_NUMBER.fullmatch(normalized_alias):
                names.add(normalized_alias.replace(" ", ""))
        checked_code = identity["ihgc_2026_code"]
        if (query and query in names) or (
            code and checked_code is not None and code == _normalized(checked_code)
        ):
            matches.append(
                HopCandidate(
                    _key(catalog, card["slug"]),
                    card["name"],
                    tuple(card["countries"]),
                    deepcopy(identity),
                    card["source_warning"],
                )
            )
    return tuple(matches)


def hop_card_details(key: HopCardKey) -> HopCardDetails | None:
    """Read an exact key. Historical callers can keep using their own snapshots."""
    catalog = _catalog()
    if key != _key(catalog, key.slug):
        return None
    for card in catalog["cards"]:
        if card["slug"] == key.slug:
            return HopCardDetails(
                key,
                deepcopy(card),
                deepcopy(catalog["source"]),
                deepcopy(catalog["ihgc"]),
                catalog["storage_conditions"],
            )
    return None
