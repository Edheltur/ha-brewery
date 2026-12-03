"""Package prepared Python models and card assets into the HACS release ZIP."""

import re
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from generate_models import BEERJSON_SCHEMAS, COMPONENT, GENERATED, ROOT, SCHEMAS

DIST = ROOT / "dist"
CARD = DIST / "card"
ARCHIVE = DIST / "brewery.zip"


def component_files() -> set[Path]:
    """List component files that are shipped directly from the source tree."""
    return {
        path.relative_to(COMPONENT)
        for path in COMPONENT.rglob("*")
        if path.is_file()
        and not path.is_relative_to(GENERATED)
        and "__pycache__" not in path.relative_to(COMPONENT).parts
        and path.suffix != ".pyc"
    }


def model_files() -> set[Path]:
    """List generated modules required by the local schema snapshot."""
    schemas = (path for path in SCHEMAS.glob("*.json") if path.name != "locale.json")
    return {
        Path("__init__.py"),
        Path("_internal.py"),
        Path("vendor/__init__.py"),
        Path("vendor/beerjson/__init__.py"),
        *(Path(path.with_suffix(".py").name) for path in schemas),
        *(
            Path("vendor/beerjson") / path.with_suffix(".py").name
            for path in BEERJSON_SCHEMAS.glob("*.json")
        ),
    }


def card_files(directory: Path) -> set[Path]:
    """List required Vite outputs, resolving locale chunks from the entry module."""
    files = {
        Path("brewery-card.js"),
        Path("brewery-card.css"),
        Path("THIRD-PARTY-LICENSES.md"),
    }
    entry = directory / "brewery-card.js"
    if not entry.is_file():
        return files
    source = entry.read_text(encoding="utf-8")
    for locale in sorted((COMPONENT / "data" / "locales").glob("*.json")):
        pattern = (
            rf"""import\(\s*["']\./({re.escape(locale.stem)}-[\w-]+\.js)["']\s*\)"""
        )
        match = re.search(pattern, source)
        if match is None:
            raise SystemExit(
                f"Card entry does not reference a locale chunk for {locale.stem}."
            )
        files.add(Path(match[1]))
    return files


def _require_files(directory: Path, files: set[Path], command: str) -> None:
    missing = sorted(
        path.as_posix() for path in files if not (directory / path).is_file()
    )
    if missing:
        raise SystemExit(
            f"Missing files in {directory}: {', '.join(missing)}. Run {command}."
        )


def main() -> None:
    """Write the ZIP only after the prepared inputs pass completeness checks."""
    models = model_files()
    _require_files(GENERATED, models, "python scripts/generate_models.py")
    card = card_files(CARD)
    _require_files(CARD, card, "npm run build:card")

    members = {member: COMPONENT / member for member in component_files()}
    members.update(
        {GENERATED.relative_to(COMPONENT) / path: GENERATED / path for path in models}
    )
    members.update({Path("frontend") / path: CARD / path for path in card})

    with TemporaryDirectory(dir=DIST) as temporary:
        archive = Path(temporary) / ARCHIVE.name
        with ZipFile(archive, "w", compression=ZIP_DEFLATED) as bundle:
            for member, path in sorted(members.items()):
                # Keep ZIP timestamps independent of checkout and build times.
                bundle.writestr(
                    ZipInfo(member.as_posix()),
                    path.read_bytes(),
                    compress_type=ZIP_DEFLATED,
                )
        archive.replace(ARCHIVE)


if __name__ == "__main__":
    main()
