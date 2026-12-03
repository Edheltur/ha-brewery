"""Smoke-test the HACS ZIP in a temporary installation directory."""

import importlib
import json
import sys
from argparse import ArgumentParser
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from build import (
    ARCHIVE,
    COMPONENT,
    GENERATED,
    card_files,
    component_files,
    model_files,
)


def check_package(archive: Path) -> None:
    """Check archive contents and load shipped Python code and schemas."""
    with TemporaryDirectory() as temporary, ZipFile(archive) as bundle:
        install = Path(temporary)
        package = install / "custom_components" / "brewery"
        generated = GENERATED.relative_to(COMPONENT)
        models = model_files()
        required = component_files() | {generated / path for path in models}
        members = bundle.namelist()
        paths = {Path(name) for name in members}
        if missing := sorted(required - paths):
            raise SystemExit(f"Missing ZIP members: {', '.join(map(str, missing))}")
        if len(paths) != len(members) or any(
            path.is_absolute() or ".." in path.parts for path in paths
        ):
            raise SystemExit("ZIP contains duplicate or invalid member paths.")
        bundle.extractall(package)

        expected = required | {
            Path("frontend") / path for path in card_files(package / "frontend")
        }
        if paths != expected:
            details = []
            if missing := sorted(expected - paths):
                details.append(f"missing: {', '.join(map(str, missing))}")
            if unexpected := sorted(paths - expected):
                details.append(f"unexpected: {', '.join(map(str, unexpected))}")
            raise SystemExit(f"Invalid ZIP contents ({'; '.join(details)}).")

        sys.path.insert(0, str(install))
        try:
            importlib.import_module("custom_components.brewery.config_flow")
            for path in sorted(models):
                parts = path.with_suffix("").parts
                if parts[-1] == "__init__":
                    parts = parts[:-1]
                importlib.import_module(
                    ".".join(("custom_components.brewery", *generated.parts, *parts))
                )
            loader = importlib.import_module(
                "custom_components.brewery.documents.schema_loader"
            )
            recipe = json.loads((package / "schemas" / "recipe.json").read_bytes())
            loader.DocumentLoader().recipe_payload(recipe["examples"][0])
        finally:
            sys.path.pop(0)


def main() -> None:
    """Check the default HACS ZIP or an explicitly supplied archive."""
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("archive", nargs="?", type=Path, default=ARCHIVE)
    check_package(parser.parse_args().archive)
    print("Validated HACS ZIP contents, model imports, and packaged schema loading.")


if __name__ == "__main__":
    main()
