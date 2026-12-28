"""Load instrument profiles for commands that can pin a new snapshot."""

from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Sequence

    from ..models.generated.instruments import InstrumentProfile, PhInstrumentProfile  # noqa: TID252
    from .schema_loader import DocumentLoader

_CATALOG = Path(__file__).resolve().parents[1] / "data" / "instruments.json"


def instrument_profiles(
    loader: DocumentLoader,
) -> dict[str, InstrumentProfile | PhInstrumentProfile]:
    """Read the current catalog at the point where a profile can be selected."""
    return loader.instruments(_CATALOG.read_text(encoding="utf-8"))


def select_instruments(
    loader: DocumentLoader, names: Sequence[str], *, is_mead: bool = False
) -> list[InstrumentProfile | PhInstrumentProfile]:
    """Resolve the entire selection before storing any snapshots."""
    if len(set(names)) != len(names):
        raise ValueError("Duplicate instrument selection")
    if not names:
        return []
    profiles = instrument_profiles(loader)
    for name in names:
        if name not in profiles:
            raise ValueError(f"Unknown instrument {name!r}")
    selected = [profiles[name] for name in names]
    if is_mead:
        for profile in selected:
            if profile["principle"] == "refractometer":
                profile["wcf"] = 1.0
    return selected
