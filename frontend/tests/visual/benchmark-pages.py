"""Measure paired behavior runs with peak aggregate RSS on Linux."""

import json
import os
import shutil
import statistics
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit


def _tree_rss_kib(root):
    processes = {}
    for stat in Path("/proc").glob("[0-9]*/stat"):
        try:
            fields = stat.read_text().rsplit(")", 1)[1].split()
        except FileNotFoundError, ProcessLookupError, PermissionError:
            continue
        processes.setdefault(int(fields[1]), []).append(
            (int(stat.parent.name), int(fields[21]))
        )
    total = 0
    pending = [root]
    while pending:
        for pid, rss in processes.get(pending.pop(), ()):
            total += rss
            pending.append(pid)
    return total * os.sysconf("SC_PAGE_SIZE") // 1024


def _evidence(report):
    # A page's HTTP responses can arrive in a different order and use a different local port.
    return [
        (
            page["sha"],
            sorted(
                (
                    asset["source"],
                    asset["file"],
                    urlsplit(asset["url"]).path,
                    asset["status"],
                    asset["sha256"],
                )
                for asset in page["assets"]
            ),
        )
        for page in report["http"]
    ]


def _main():
    node = shutil.which("node")
    if node is None:
        sys.exit("Node.js is required")
    directory = Path(sys.argv[1])
    directory.mkdir(parents=True, exist_ok=False)
    runner = Path(__file__).with_name("behavior.cjs")
    reference = None
    samples = {"1": [], "2": []}
    failed = False
    for run, slots in enumerate(("1", "2", "2", "1", "1", "2"), 1):
        output = directory / f"{run}-{slots}.log"
        start = time.monotonic()
        peak = 0
        with (
            output.open("w") as log,
            subprocess.Popen(  # noqa: S603
                [node, str(runner), *sys.argv[2:]],
                stdout=log,
                stderr=subprocess.STDOUT,
                env={**os.environ, "BREW_BEHAVIOR_PAGES": slots},
            ) as child,
        ):
            while child.poll() is None:
                # Include the runner itself, plus all descendants at each sample.
                peak = max(peak, _tree_rss_kib(child.pid))
                time.sleep(0.1)
        seconds = time.monotonic() - start
        record = {
            "run": run,
            "slots": slots,
            "seconds": round(seconds, 2),
            "peak_rss_mib": round(peak / 1024, 1),
            "exit": child.returncode,
        }
        if child.returncode == 0:
            report = json.loads(output.read_text().splitlines()[-1])
            actual = _evidence(report)
            if reference is None:
                reference = actual
            record.update(
                pages=len(actual),
                responses=sum(len(assets) for _, assets in actual),
                evidence_equal=actual == reference,
            )
            samples[slots].append(seconds)
            failed |= actual != reference
        else:
            failed = True
        print(json.dumps(record), flush=True)  # noqa: T201
    for slots, durations in samples.items():
        if durations:
            print(f"{slots} page(s): median {statistics.median(durations):.2f}s")  # noqa: T201
    return int(failed)


if __name__ == "__main__":
    sys.exit(_main())
