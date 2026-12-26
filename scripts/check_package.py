"""Smoke-test the HACS ZIP in a temporary installation directory."""

import json
import subprocess
import sys
from argparse import ArgumentParser
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

if __package__:
    from .build import (
        ARCHIVE,
        CARD,
        COMPONENT,
        GENERATED,
        card_files,
        component_files,
        model_files,
    )
else:
    from build import (
        ARCHIVE,
        CARD,
        COMPONENT,
        GENERATED,
        card_files,
        component_files,
        model_files,
    )

_IMPORT_CHECK = """
import importlib
import json
import sys
from pathlib import Path

install = Path(sys.argv[1])
sys.path.insert(0, str(install))
importlib.import_module("custom_components.brewery.config_flow")
for module in sys.argv[2:]:
    importlib.import_module(module)
loader = importlib.import_module("custom_components.brewery.documents.schema_loader")
recipe_path = install / "custom_components/brewery/schemas/recipe.json"
recipe = json.loads(recipe_path.read_bytes())
loader.DocumentLoader().recipe_payload(recipe["examples"][0])
"""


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
        if len(paths) != len(members) or any(
            path.is_absolute() or ".." in path.parts for path in paths
        ):
            raise SystemExit("ZIP contains duplicate or invalid member paths.")
        expected = required | {Path("frontend") / path for path in card_files(CARD)}
        if paths != expected:
            details = []
            if missing := sorted(expected - paths):
                details.append(f"missing: {', '.join(map(str, missing))}")
            if unexpected := sorted(paths - expected):
                details.append(f"unexpected: {', '.join(map(str, unexpected))}")
            raise SystemExit(f"Invalid ZIP contents ({'; '.join(details)}).")

        catalog = bundle.read("data/hops.json")
        notice = bundle.read("THIRD_PARTY.md").decode("utf-8")
        if catalog != (COMPONENT / "data/hops.json").read_bytes():
            raise SystemExit(
                "Packaged hop catalog differs from the validated snapshot."
            )
        source = json.loads(catalog)["source"]
        for field in (
            "attribution",
            "resource_url",
            "license",
            "license_url",
            "produced_at",
        ):
            if source[field] not in notice:
                raise SystemExit(f"Packaged hop data attribution missing {field}.")

        bundle.extractall(package)
        modules = []
        for path in sorted(models):
            parts = path.with_suffix("").parts
            if parts[-1] == "__init__":
                parts = parts[:-1]
            modules.append(
                ".".join(("custom_components.brewery", *generated.parts, *parts))
            )
        result = subprocess.run(  # noqa: S603
            [sys.executable, "-I", "-c", _IMPORT_CHECK, str(install), *modules],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode:
            raise SystemExit(f"Packaged Python check failed:\n{result.stderr}")


def main() -> None:
    """Check the default HACS ZIP or an explicitly supplied archive."""
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("archive", nargs="?", type=Path, default=ARCHIVE)
    check_package(parser.parse_args().archive)
    print("Validated HACS ZIP contents, model imports, and packaged schema loading.")


if __name__ == "__main__":
    main()
