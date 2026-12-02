"""Generate the brewery document models from local JSON Schemas."""

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
COMPONENT = ROOT / "custom_components" / "brewery"
BEERJSON = ROOT / "node_modules" / "@beerjson" / "beerjson"
GENERATED = COMPONENT / "domain" / "models" / "generated"


def generate_models(workspace: Path) -> Path:
    """Stage schemas, generate TypedDicts, and normalize them with Ruff."""
    upstream_schemas = BEERJSON / "json"
    if not (upstream_schemas / "beer.json").is_file():
        raise SystemExit("Install build dependencies with npm ci before generating.")

    schemas = workspace / "schemas"
    vendor = schemas / "vendor" / "beerjson"
    vendor.mkdir(parents=True)
    for source in sorted((COMPONENT / "schemas").glob("*.json")):
        # Locale maps require PEP 728 extra_items, which mypy does not support.
        if source.name != "locale.json":
            shutil.copyfile(source, schemas / source.name)

    refs = workspace / "refs"
    for source in sorted(upstream_schemas.glob("*.json")):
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
    for arguments in (("check", "--fix", "--extend-ignore", "D100,D101"), ("format",)):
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


def sync_models(*, check: bool) -> None:
    """Update generated sources or fail when the committed sources differ."""
    with TemporaryDirectory() as temporary:
        output = generate_models(Path(temporary))
        expected = {path.relative_to(output) for path in output.rglob("*.py")}
        existing = {path.relative_to(GENERATED) for path in GENERATED.rglob("*.py")}
        stale = {
            path
            for path in expected & existing
            if (output / path).read_bytes() != (GENERATED / path).read_bytes()
        }
        changes = stale | (expected ^ existing)
        if check and changes:
            paths = "\n".join(f"  {path.as_posix()}" for path in sorted(changes))
            raise SystemExit(
                "Document models are out of date. "
                "Run uv run --locked python scripts/generate_models.py:\n"
                f"{paths}"
            )
        if not check:
            for path in existing - expected:
                (GENERATED / path).unlink()
            for path in changes & expected:
                destination = GENERATED / path
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(output / path, destination)


def main() -> None:
    """Run document model generation from the command line."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="Check generated sources without writing."
    )
    sync_models(check=parser.parse_args().check)


if __name__ == "__main__":
    main()
