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
BEERJSON = ROOT / "node_modules" / "@beerjson" / "beerjson"
DOMAIN_MODELS = Path("domain/models/generated")
TRANSPORT_MODELS = Path("adapters/generated")
GENERATED_PATHS = (DOMAIN_MODELS, TRANSPORT_MODELS)


def generate_models(workspace: Path) -> Path:
    """Stage schemas, generate TypedDicts, and normalize them with Ruff."""
    upstream_schemas = BEERJSON / "json"
    if not (upstream_schemas / "beer.json").is_file():
        raise SystemExit("Install build dependencies with npm ci before generating.")

    schemas = workspace / "schemas"
    domain = schemas / DOMAIN_MODELS
    transport = schemas / TRANSPORT_MODELS
    transport.mkdir(parents=True)
    vendor = domain / "vendor" / "beerjson"
    vendor.mkdir(parents=True)
    for source in sorted((COMPONENT / "schemas").glob("*.json")):
        # Locale maps require PEP 728 extra_items, which mypy does not support.
        if source.name == "websocket.json":
            schema = json.loads(source.read_text(encoding="utf-8"))
            schema["$defs"]["RecipeResult"]["properties"]["recipe"]["$ref"] = (
                f"../../{DOMAIN_MODELS.as_posix()}/recipe.json"
            )
            (transport / source.name).write_text(json.dumps(schema), encoding="utf-8")
        elif source.name != "locale.json":
            shutil.copyfile(source, domain / source.name)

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
    for arguments in (
        ("check", "--fix", "--extend-ignore", "D100,D101,TID252"),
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
        for path in GENERATED_PATHS:
            destination = COMPONENT / path
            if destination.exists():
                shutil.rmtree(destination)
            shutil.copytree(output / path, destination)


if __name__ == "__main__":
    main()
