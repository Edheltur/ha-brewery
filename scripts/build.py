"""Package prepared Python models and card assets into the HACS release ZIP."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

if __package__:
    from .generate_models import BEERJSON_SCHEMAS, COMPONENT, GENERATED, ROOT, SCHEMAS
else:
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
    """List the card entry and all assets reachable in the Vite manifest."""
    files = {
        Path("brewery-card.js"),
        Path("brewery-card.css"),
        Path("THIRD-PARTY-LICENSES.md"),
    }
    manifest_path = directory / ".vite" / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_bytes())
        entry = "frontend/brewery-card.ts"
        if manifest[entry]["file"] != "brewery-card.js":
            raise ValueError("unexpected filename for the card entry")
        pending = [entry]
        visited = set()
        while pending:
            key = pending.pop()
            if key in visited:
                continue
            visited.add(key)
            chunk = manifest[key]
            files.add(Path(chunk["file"]))
            for field in ("assets", "css"):
                files.update(Path(name) for name in chunk.get(field, []))
            for field in ("imports", "dynamicImports"):
                pending.extend(chunk.get(field, []))
        locales = (COMPONENT / "data" / "locales").glob("*.json")
        if missing := sorted(
            path.name
            for path in locales
            if path.relative_to(ROOT).as_posix() not in visited
        ):
            raise ValueError(f"unreachable locale chunks: {', '.join(missing)}")
        if any(path.is_absolute() or ".." in path.parts for path in files):
            raise ValueError("invalid output path")
    except (OSError, KeyError, TypeError, ValueError) as error:
        raise SystemExit(
            f"Invalid Vite manifest {manifest_path}: {error}. Run npm run build:card."
        ) from error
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
