"""Measure shipped JavaScript and CSS with deterministic gzip (level 9)."""

import gzip
import json
from pathlib import Path

build = Path(__file__).parent / "build"
results = {}
for variant in ("baseline", "menu", "fork", "upstream"):
    files = {}
    for path in sorted((build / variant).iterdir()):
        if path.suffix not in (".js", ".css"):
            continue
        data = path.read_bytes()
        files[path.name] = {"raw": len(data), "gzip": len(gzip.compress(data, mtime=0))}
    results[variant] = {
        "files": files,
        "total": {key: sum(file[key] for file in files.values()) for key in ("raw", "gzip")},
    }
for variant in results.values():
    variant["delta"] = {key: value - results["baseline"]["total"][key] for key, value in variant["total"].items()}
print(json.dumps(results, indent=2))
