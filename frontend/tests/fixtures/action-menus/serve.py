"""Serve the action-menu fixture with HA Frontend 20261028.4 components."""

import argparse
import json
import re
import shutil
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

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


class ComparisonHandler(SimpleHTTPRequestHandler):
    """Reuse immutable fixture assets between pages of a comparison."""

    protocol_version = "HTTP/1.1"

    def end_headers(self):
        """Keep assets scoped to this temporary fixture server."""
        resource = self.path.partition("?")[0]
        observed = resource in (
            "/",
            "/index.html",
            "/fixture.js",
            "/process.json",
            "/connection.js",
        )
        observed = observed or resource.startswith(("/card/", "/locales/", "/data/"))
        self.send_header(
            "Cache-Control", "no-store" if observed else "public, max-age=3600"
        )
        super().end_headers()


def main():
    """Start the local server with the pinned component factories."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "frontend", type=Path, help="Installed hass_frontend package directory"
    )
    parser.add_argument("--port", type=int, default=4182)
    parser.add_argument("--numeric-rows", action="store_true")
    parser.add_argument("--close-http-connections", action="store_true")
    parser.add_argument("--measurement-states", type=Path)
    parser.add_argument("--card", type=Path, help="Override the built card directory")
    parser.add_argument(
        "--export", type=Path, help="Copy the prepared fixture into a new directory"
    )
    parser.add_argument("--asset-prefix", choices=("/ha-brewery/preview",))
    args = parser.parse_args()
    if args.asset_prefix and not args.export:
        parser.error("--asset-prefix requires --export")
    fixture = Path(__file__).resolve().parent
    repo = fixture.parents[3]
    assets = args.frontend.resolve() / "frontend_latest"
    source = (assets / _HA_APP).read_text()
    if "o(54361);" not in source:
        raise ValueError("Expected Home Assistant Frontend 20261028.4")
    chunks = sorted(p.name for p in assets.glob("[0-9]*.js"))
    with TemporaryDirectory(prefix="brew-action-menus-") as directory:
        root = Path(directory)
        for name, target in {
            "connection.js": fixture / "connection.js",
            "data": fixture / "data",
            "fixture.js": fixture / "fixture.js",
            "recipe-notes.json": fixture.parent / "recipe-notes.json",
            "index.html": fixture / "index.html",
            "card": args.card.resolve(strict=True) if args.card else repo / "dist/card",
            "ha": assets,
            "static": assets.parent / "static",
            "process.json": repo
            / "custom_components/brewery/data/processes/all_grain.json",
            "locales": repo / "custom_components/brewery/data/locales",
        }.items():
            (root / name).symlink_to(target)
        if args.measurement_states:
            (root / "measurement-states.json").symlink_to(
                args.measurement_states.resolve(strict=True)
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
        # Contrast checks need the actual HA theme, including the Web Awesome mapping.
        theme_blocks = re.findall(r"`(html\{[^{}`]+\})`", source)
        theme_tokens = (
            "--primary-text-color:",
            "--ha-color-black:",
            "--ha-color-focus:",
            "--wa-color-brand-fill-loud:",
        )
        for theme in ("light", "dark"):
            tokens = (
                *theme_tokens[:3],
                *(
                    ("--ha-color-text-primary:var(--white-color)",)
                    if theme == "dark"
                    else ()
                ),
                theme_tokens[-1],
            )
            styles = []
            for token in tokens:
                matches = [
                    block for block in theme_blocks if block.startswith("html{" + token)
                ]
                if len(matches) != 1:
                    raise ValueError(f"Expected one HA theme rule containing {token}")
                styles.extend(matches)
            (root / f"ha-theme-{theme}.css").write_text("\n".join(styles))
        runtime = source.replace("o(54361);", "export const load=o;")
        (root / "runtime.js").write_text(
            runtime.replace('import("./"+o.u(a))', 'import("./ha/"+o.u(a))')
        )
        # Load the real input, checkbox, generic/text/select selectors and radio controls.
        extra_components = (
            (41420, 14616, 7108, 15785, 66640, 59810, 29470)
            if args.numeric_rows or args.measurement_states
            else ()
        )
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
            "export const registerCard = () => load(76387);\n"
            f"const loadEditors = () => {{ for (const id of {json.dumps(extra_components)}) load(id); }};\n"
            'if (params.has("coldDestination")) window.registerMeasurementControls = loadEditors;\n'
            'else if (params.has("coldPassport")) load(7108);\n'
            'else if (!params.has("primingVisual")) loadEditors();\n'
        )
        if args.export:
            shutil.copytree(root, args.export)
            if args.asset_prefix:
                scripts = (args.export / "ha").glob("*.js")
                for script in (args.export / "runtime.js", *scripts):
                    source = script.read_bytes()
                    patched = re.sub(
                        rb"""(["'`])/static/(mdi|locale-data)/""",
                        rb"\1" + args.asset_prefix.encode() + rb"/static/\2/",
                        source,
                    )
                    if source != patched:
                        script.write_bytes(patched)
            return
        with ThreadingHTTPServer(
            ("127.0.0.1", args.port),
            partial(
                ComparisonHandler
                if args.card and not args.close_http_connections
                else SimpleHTTPRequestHandler,
                directory=root,
            ),
        ) as server:
            if args.port == 0:
                sys.stdout.write(f"{server.server_port}\n")
                sys.stdout.flush()
            server.serve_forever()


if __name__ == "__main__":
    main()
