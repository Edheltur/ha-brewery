"""Load the process configurations enabled for new brews."""

from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from custom_components.brewery.models.generated.process import Process

    from .schema_loader import DocumentLoader

PROCESS_DIRECTORY = Path(__file__).resolve().parents[1] / "data" / "processes"


def load_all_grain_process(loader: DocumentLoader) -> Process:
    """Read a fresh copy for planning or for pinning at brew start."""
    return loader.process(
        (PROCESS_DIRECTORY / "all_grain.json").read_text(encoding="utf-8")
    )
