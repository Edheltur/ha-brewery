"""Serve or export the action-menu browser fixture."""

import argparse
import json
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from fixture_assets import compute_chunks, export, prepare, verify_chunks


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
    graph_check = parser.add_mutually_exclusive_group()
    graph_check.add_argument("--check-ha-graph", action="store_true")
    graph_check.add_argument("--print-ha-graph", action="store_true")
    parser.add_argument("--port", type=int, default=4182)
    parser.add_argument("--numeric-rows", action="store_true")
    parser.add_argument("--close-http-connections", action="store_true")
    parser.add_argument("--measurement-states", type=Path)
    parser.add_argument("--card", type=Path, help="Override the built card directory")
    parser.add_argument(
        "--export", type=Path, help="Copy the prepared fixture into a new directory"
    )
    parser.add_argument("--replace-export", action="store_true")
    parser.add_argument("--asset-prefix", choices=("/ha-brewery/preview",))
    args = parser.parse_args()
    if (args.asset_prefix or args.replace_export) and not args.export:
        parser.error("--asset-prefix and --replace-export require --export")
    frontend = args.frontend.resolve(strict=True)
    if args.check_ha_graph or args.print_ha_graph or args.export:
        chunks = compute_chunks(frontend)
        if args.print_ha_graph:
            sys.stdout.write(json.dumps(chunks, indent=2) + "\n")
            return
        verify_chunks(chunks)
        if args.check_ha_graph:
            return
    with TemporaryDirectory(prefix="brew-action-menus-") as directory:
        root = Path(directory)
        prepare(root, frontend, args.card, args.numeric_rows, args.measurement_states)
        if args.export:
            export(root, args.export, args.asset_prefix, frontend, args.replace_export)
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
