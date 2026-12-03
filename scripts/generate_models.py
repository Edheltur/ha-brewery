"""Generate the brewery document models from local JSON Schemas."""

import json
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
COMPONENT = ROOT / "custom_components" / "brewery"
SCHEMAS = COMPONENT / "schemas"
BEERJSON_SCHEMAS = SCHEMAS / "vendor" / "beerjson" / "json"
GENERATED = COMPONENT / "models" / "generated"


def generate_models(workspace: Path) -> Path:
    """Stage schemas, generate TypedDicts, and normalize them with Ruff."""
    if not (BEERJSON_SCHEMAS / "beer.json").is_file():
        raise SystemExit(
            f"BeerJSON schema snapshot is missing from {BEERJSON_SCHEMAS}."
        )

    schemas = workspace / "schemas"
    vendor = schemas / "vendor" / "beerjson"
    vendor.mkdir(parents=True)
    for source in sorted(SCHEMAS.glob("*.json")):
        # Locale maps require PEP 728 extra_items, which mypy does not support.
        if source.name != "locale.json":
            shutil.copyfile(source, schemas / source.name)

    refs = workspace / "refs"
    for source in sorted(BEERJSON_SCHEMAS.glob("*.json")):
        shutil.copyfile(source, vendor / source.name)
        schema_id = urlsplit(json.loads(source.read_text(encoding="utf-8"))["$id"])
        mirror = refs / schema_id.netloc / schema_id.path.lstrip("/")
        mirror.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, mirror)

    output = workspace / "generated"
    subprocess.run(  # noqa: S603
        [
            sys.executable,
            "-m",
            "datamodel_code_generator",
            "--input",
            str(schemas),
            "--output",
            str(output),
            "--http-local-ref-path",
            str(refs),
        ],
        cwd=ROOT,
        check=True,
    )
    for arguments in (
        ("check", "--fix", "--extend-ignore", "D100,D101"),
        ("format",),
    ):
        subprocess.run(  # noqa: S603
            [
                sys.executable,
                "-m",
                "ruff",
                *arguments,
                "--config",
                "pyproject.toml",
                str(output),
            ],
            cwd=ROOT,
            check=True,
        )
    return output


def main() -> None:
    """Generate models in the source tree for development and static checks."""
    with TemporaryDirectory() as temporary:
        output = generate_models(Path(temporary))
        if GENERATED.exists():
            shutil.rmtree(GENERATED)
        shutil.copytree(output, GENERATED)


if __name__ == "__main__":
    main()
