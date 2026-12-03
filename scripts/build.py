"""Build the HACS release ZIP with the card, models, and BeerJSON schemas."""

from pathlib import Path, PurePath
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from catalog_validation import main as validate_catalogs
from generate_models import BEERJSON, COMPONENT, GENERATED_PATHS, ROOT, generate_models

DIST = ROOT / "dist"
CARD = DIST / "card"


def _add_file(bundle: ZipFile, path: Path, member: Path | str) -> None:
    # Checkout and build timestamps differ even when the file contents are identical.
    info = ZipInfo(PurePath(member).as_posix())
    bundle.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED)


def main() -> None:
    """Build the release archive."""
    upstream_schemas = BEERJSON / "json"

    if not (CARD / "brewery-card.js").is_file():
        raise SystemExit("Build the card with npm run build:card before packaging.")

    DIST.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=DIST) as temporary:
        workspace = Path(temporary)
        models = generate_models(workspace)
        archive = workspace / "brewery.zip"
        with ZipFile(archive, "w", compression=ZIP_DEFLATED) as bundle:
            for path in sorted(COMPONENT.rglob("*")):
                if (
                    path.is_file()
                    and not any(
                        path.is_relative_to(COMPONENT / generated)
                        for generated in GENERATED_PATHS
                    )
                    and "__pycache__" not in path.parts
                    and path.suffix != ".pyc"
                ):
                    _add_file(bundle, path, path.relative_to(COMPONENT))
            for generated in GENERATED_PATHS:
                for path in sorted((models / generated).rglob("*.py")):
                    _add_file(bundle, path, path.relative_to(models))
            for path in [
                *sorted(upstream_schemas.glob("*.json")),
                BEERJSON / "LICENSE",
            ]:
                _add_file(bundle, path, f"schemas/vendor/beerjson/{path.name}")
            for path in sorted(CARD.rglob("*")):
                if path.is_file():
                    _add_file(bundle, path, Path("frontend") / path.relative_to(CARD))
        package = workspace / "package"
        with ZipFile(archive) as bundle:
            bundle.extractall(package)
        if status := validate_catalogs(package):
            raise SystemExit(status)
        archive.replace(DIST / archive.name)


if __name__ == "__main__":
    main()
