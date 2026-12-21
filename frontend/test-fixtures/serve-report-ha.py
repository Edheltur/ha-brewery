"""Serve the HA custom elements used by report-browser.html from a pinned frontend wheel."""

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

_WHEEL_VERSION = "20261125.6"
_APP = "app.ed78b724d3fba751.js"
_CHUNKS = (
    "11609.90783db3236aad77.js",
    "58616.698a5b027c79a8f4.js",
    "17955.111c93e39639cd27.js",
    "95134.093d71d3108e5ad9.js",
    "16930.f72c114c6c79f7ef.js",
    "13151.6f28bce3e4d0263f.js",
    "98591.19e7cecd6a69a1f9.js",
    "84012.879e1d59f96cc6bc.js",
    "79321.295e8bc50d28ee8e.js",
)
_COMPONENT_MODULES = (24888, 3108, 39024, 35472, 92057, 78793)


class Assets(SimpleHTTPRequestHandler):
    """Serve the wheel modules to the local Brewery fixture."""

    def end_headers(self):
        """Allow the local fixture to import the HA modules."""
        self.send_header("Access-Control-Allow-Origin", "http://127.0.0.1:4174")
        super().end_headers()


def main():
    """Extract the required modules and start the local asset server."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "wheel", help=f"home-assistant-frontend=={_WHEEL_VERSION} wheel"
    )
    args = parser.parse_args()
    with (
        TemporaryDirectory(prefix="brew-report-ha-") as workdir,
        ZipFile(args.wheel) as wheel,
    ):
        target = Path(workdir)

        def asset(name):
            return wheel.read(f"hass_frontend/frontend_latest/{name}")

        for chunk in _CHUNKS:
            (target / chunk).write_bytes(asset(chunk))
        # Export the wheel's module loader instead of starting the whole HA app.
        # The element module factories are used verbatim.
        source = asset(_APP).decode()
        startup = "var n=r(89018);n=await n;"
        if startup not in source:
            raise ValueError(f"Expected Home Assistant frontend {_WHEEL_VERSION}")
        (target / "runtime.js").write_text(
            source.replace(startup, "export const load=r;")
        )
        imports = ", ".join(f'import("./{chunk}")' for chunk in _CHUNKS)
        elements = ", ".join(map(str, _COMPONENT_MODULES))
        (target / "report-ha-components.js").write_text(
            'import {load} from "./runtime.js";\n'
            f"for (const chunk of await Promise.all([{imports}])) {{\n"
            "  for (const [id, factory] of Object.entries(chunk.__webpack_modules__))\n"
            "    load.m[id] ??= factory;\n"
            "}\n"
            f"for (const id of [{elements}]) load(id);\n"
        )
        with ThreadingHTTPServer(
            ("127.0.0.1", 4175), partial(Assets, directory=workdir)
        ) as server:
            server.serve_forever()


if __name__ == "__main__":
    main()
