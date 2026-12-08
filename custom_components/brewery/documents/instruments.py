"""Load instrument profiles for commands that can pin a new snapshot."""

from pathlib import Path
from typing import TYPE_CHECKING

from ..domain.density import index_profiles  # noqa: TID252

if TYPE_CHECKING:
    from ..models.generated.instruments import InstrumentProfile  # noqa: TID252
    from .schema_loader import DocumentLoader

_CATALOG = Path(__file__).resolve().parents[1] / "data" / "instruments.json"


def instrument_profiles(loader: DocumentLoader) -> dict[str, InstrumentProfile]:
    """Read the current catalog at the point where a profile can be selected."""
    catalog = loader.instruments(_CATALOG.read_text(encoding="utf-8"))
    return index_profiles(catalog["profiles"])


def select_instrument(loader: DocumentLoader, name: str) -> InstrumentProfile:
    """Resolve a profile by name or reject an unknown selection."""
    profiles = instrument_profiles(loader)
    if name not in profiles:
        raise ValueError(f"Unknown instrument {name!r}")
    return profiles[name]
