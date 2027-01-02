"""Prepare the pinned HA resources shared by the Chromium fixture and static preview."""

import json
import re
import shutil
import subprocess
from importlib.metadata import distributions
from pathlib import Path
from tempfile import TemporaryDirectory

_HA_VERSION = Path(__file__).with_name("ha-frontend.txt").read_text().strip()
_HA_APP = "app.b5128a74bf2d8376.js"
_COMPONENTS = (
    29585,
    13421,
    50757,
    35352,
    6306,
    80267,
    73447,
    52606,
    95314,
    40001,
    86725,
    28731,
    81680,
    58180,  # HA tabs in the recipe water panel
    71286,
)

_EDITORS = (41420, 14616, 7108, 15785, 66640, 59810, 29470)
_FIXTURE_ROOTS = (73480, 97403)
_REGISTER_CARD = 76387


def compute_chunks(frontend):
    """Derive the preload manifest offline from the pinned webpack factories."""
    fixture = Path(__file__).resolve().parent
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("Node.js is required to prepare the pinned HA module graph")
    return json.loads(
        subprocess.check_output(  # noqa: S603 - fixed parser, paths passed as data
            [
                node,
                fixture / "ha-chunks.cjs",
                frontend / "frontend_latest",
                _HA_APP,
                *map(str, (*_COMPONENTS, *_EDITORS, *_FIXTURE_ROOTS, _REGISTER_CARD)),
            ],
            text=True,
        )
    )


def read_chunks():
    """Read the verified preload manifest used for quick server startup."""
    return json.loads(Path(__file__).with_name("ha-chunks.json").read_text())


def verify_chunks(chunks):
    """Fail if the pinned HA build and the checked-in graph disagree."""
    if chunks != read_chunks():
        raise ValueError(
            f"HA preload graph changed for {_HA_VERSION}; regenerate with --print-ha-graph"
        )


def prepare(root, frontend, card, numeric_rows, measurement_states):
    """Prepare the assets shared by comparison origins and static exports."""
    fixture = Path(__file__).resolve().parent
    repo = fixture.parents[3]
    assets = frontend / "frontend_latest"
    source = (assets / _HA_APP).read_text()
    for signature in ("o(54361);", 'import("./"+o.u(a))', 'o.p="/frontend_latest/"'):
        if source.count(signature) != 1:
            raise ValueError(
                f"Expected HA Frontend {_HA_VERSION} runtime signature {signature}"
            )
    chunks = read_chunks()
    if not chunks or any(
        not re.fullmatch(r"[0-9]+\.[0-9a-f]+\.js", chunk)
        or not (assets / chunk).is_file()
        for chunk in chunks
    ):
        raise ValueError(f"Invalid preload graph for HA Frontend {_HA_VERSION}")
    for name, target in {
        "connection.js": fixture / "connection.js",
        "data": fixture / "data",
        "fixture.js": fixture / "fixture.js",
        "gallery": fixture / "gallery",
        "recipe-notes.json": fixture.parent / "recipe-notes.json",
        "index.html": fixture / "index.html",
        "card": card.resolve(strict=True) if card else repo / "dist/card",
        "ha": assets,
        "static": assets.parent / "static",
        "process.json": repo
        / "custom_components/brewery/data/processes/brewing/all_grain.json",
        "locales": repo / "custom_components/brewery/data/locales",
    }.items():
        (root / name).symlink_to(target)
    if measurement_states:
        (root / "measurement-states.json").symlink_to(
            measurement_states.resolve(strict=True)
        )
    focus_tokens = (
        "ha-color-neutral-60",
        "ha-color-focus",
        "wa-focus-ring-color",
        "wa-focus-ring-style",
        "wa-focus-ring-width",
        "wa-focus-ring-offset",
        "wa-focus-ring",
    )
    declarations = []
    for token in focus_tokens:
        values = set(re.findall(rf"(?<![\w-])--{token}:([^;}}]+)", source))
        if len(values) != 1:
            raise ValueError(f"Expected one HA declaration for --{token}: {values}")
        declarations.append(f"--{token}:{values.pop()};")
    (root / "ha-focus.css").write_text("html{" + "".join(declarations) + "}")
    # Export HA's root rules, including the first rule of templates that
    # continue with media queries or interpolated document styles.
    theme_blocks = re.findall(r"`(html\{--[^{}`]+\})", source)
    for theme in ("light", "dark"):
        tokens = [
            "--primary-text-color:",
            "--ha-color-black:",
            "--ha-color-focus:",
            "--ha-border-width-sm:",
            "--ha-font-family-body:",
            "--wa-focus-ring-style:",
            "--wa-color-brand-fill-loud:",
        ]
        if theme == "dark":
            tokens[1:1] = ["--primary-background-color:#111;"]
            tokens[4:4] = ["--ha-color-text-primary:var(--white-color)"]
        styles = []
        for token in tokens:
            matches = [
                block for block in theme_blocks if block.startswith("html{" + token)
            ]
            if len(matches) != 1:
                raise ValueError(f"Expected one HA theme rule containing {token}")
            styles.extend(matches)
        (root / f"ha-theme-{theme}.css").write_text("\n".join(styles))
    runtime = source.replace("o(54361);", "export const load=o;").replace(
        f"see {_HA_APP}.LICENSE.txt", f"see ha/{_HA_APP}.LICENSE.txt"
    )
    (root / "runtime.js").write_text(
        runtime.replace('import("./"+o.u(a))', 'import("./ha/"+o.u(a))').replace(
            'o.p="/frontend_latest/"', 'o.p=new URL("./ha/",import.meta.url).href'
        )
    )
    # Load the real input, checkbox, generic/text/select selectors and radio controls.
    extra_components = _EDITORS if numeric_rows or measurement_states else ()
    (root / "modules.js").write_text(
        'import {load} from "./runtime.js";\n'
        f"const chunks = {json.dumps(chunks)};\n"
        "const params = new URLSearchParams(location.search);\n"
        'const cold = params.has("coldCarbonation") || params.has("coldPassport");\n'
        'const deferredPicker = params.has("coldPassportPicker");\n'
        "for (const chunk of await Promise.all(chunks.map(name => {\n"
        '  const deferred = (cold && name.startsWith("85840.")) ||\n'
        '    (deferredPicker && name.startsWith("68338."));\n'
        '  return import("./ha/" + name + (deferred ? "?factories" : ""));\n'
        "}))) {\n"
        "  for (const [id, factory] of Object.entries(chunk.__webpack_modules__ ?? {})) load.m[id] ??= factory;\n"
        "}\n"
        f"for (const id of {json.dumps(_COMPONENTS)}) load(id);\n"
        f"export const registerCard = () => load({_REGISTER_CARD});\n"
        f"const loadEditors = () => {{ for (const id of {json.dumps(extra_components)}) load(id); }};\n"
        'if (params.has("coldDestination")) window.registerMeasurementControls = loadEditors;\n'
        'else if (params.has("coldPassport")) load(7108);\n'
        'else if (!params.has("primingVisual")) loadEditors();\n'
    )


def export(root, destination, asset_prefix, frontend, replace):
    """Copy ordinary files and publish the completed export in one rename."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    license_file = next(
        (
            dist.locate_file(file)
            for dist in distributions(path=[str(frontend.parent)])
            if dist.metadata["Name"] == "home-assistant-frontend"
            and f"home-assistant-frontend=={dist.version}" == _HA_VERSION
            for file in dist.files or ()
            if str(file).endswith(".dist-info/licenses/LICENSE.md")
        ),
        None,
    )
    if license_file is None:
        raise ValueError(f"Expected {_HA_VERSION} wheel and license next to {frontend}")
    marker = "HA-FRONTEND-LICENSE.md"
    if destination.exists() or destination.is_symlink():
        if (
            not replace
            or destination.is_symlink()
            or not (destination / marker).is_file()
        ):
            raise FileExistsError(destination)
    with TemporaryDirectory(prefix=".brew-preview-", dir=destination.parent) as stage:
        staged = Path(stage) / "preview"
        shutil.copytree(root, staged)
        shutil.copyfile(license_file, staged / marker)
        repo = Path(__file__).resolve().parents[4]
        git = shutil.which("git")
        if git is None:
            raise RuntimeError("Git is required to identify the static build")
        sha = subprocess.check_output(  # noqa: S603 - fixed Git command
            [git, "rev-parse", "HEAD"], cwd=repo, text=True
        )
        dirty = subprocess.check_output(  # noqa: S603 - fixed Git command
            [git, "status", "--porcelain"], cwd=repo, text=True
        )
        (staged / "gallery" / "build.json").write_text(
            json.dumps({"sha": sha.strip(), "dirty": bool(dirty), "ha": _HA_VERSION})
            + "\n"
        )
        if asset_prefix:
            scripts = (staged / "ha").glob("*.js")
            for script in (staged / "runtime.js", *scripts):
                source = script.read_bytes()
                patched = re.sub(
                    rb"""(["'`])/static/""",
                    rb"\1" + asset_prefix.encode() + b"/static/",
                    source,
                )
                if source != patched:
                    script.write_bytes(patched)
        if destination.exists():
            previous = destination.rename(Path(stage) / "previous")
            try:
                staged.rename(destination)
            except OSError:
                previous.rename(destination)
                raise
        else:
            staged.rename(destination)
