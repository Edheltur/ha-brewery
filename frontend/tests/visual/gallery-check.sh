#!/usr/bin/env bash
set -euo pipefail

output=dist/gallery-evidence
mkdir -p "$output"
base=http://127.0.0.1:48184/ha-brewery/preview/
fixture=frontend/tests/fixtures/action-menus
pages_root=dist/preview/ha-brewery
# Serve the parent directory to mount the exact Pages artifact at /ha-brewery/.
test "$(find "$pages_root" -mindepth 1 -maxdepth 1 -printf '%f\n')" = preview
test -z "$(find "$pages_root" \( -type l -o -name '.git*' -o -name '.env*' -o -name '*.pem' -o -name '*.key' \) -print -quit)"
export BREW_PREVIEW_SHA=$(git rev-parse HEAD)
export BREW_PREVIEW_HA=$(cat "$fixture/ha-frontend.txt")
# Verify the exported snapshot against the same calculator used when a session is saved.
PYTHONPATH=. uv run --no-sync python - "dist/preview/ha-brewery/preview/gallery/priming-saved.json" <<'PYTHON'
import json
import sys
from math import isclose
from pathlib import Path

from custom_components.brewery.domain.calculations.priming import calculate_priming

session = json.loads(Path(sys.argv[1]).read_text())
priming = session["priming"]
stored = priming.pop("calculation")
assert priming.pop("actual_mass_g") == 0
expected = calculate_priming(priming, session["volume_l"], session["target_vols"])
assert stored.keys() == expected.keys(), (stored, expected)
for key, value in expected.items():
    if isinstance(value, float):
        assert isclose(stored[key], value, rel_tol=1e-12), (key, stored[key], value)
    else:
        assert stored[key] == value, (key, stored[key], value)
print(json.dumps({"scene": "priming-saved", "verified_calculation": stored}))
PYTHON

python -m http.server 48184 --bind 127.0.0.1 --directory dist/preview >"$output/static-server.log" 2>&1 &
static_pid=$!
python "$fixture/serve.py" dist/preview-ha/hass_frontend \
  --card dist/card --measurement-states dist/preview-measurement-states.json \
  --port 48185 >"$output/fixture-server.log" 2>&1 &
fixture_pid=$!
trap 'kill "$static_pid" "$fixture_pid" 2>/dev/null || true' EXIT

for url in "${base}gallery/" http://127.0.0.1:48185/; do
  for attempt in {1..30}; do
    if curl --silent --fail --output /dev/null "$url"; then break; fi
    sleep 1
  done
  curl --silent --show-error --fail --output /dev/null "$url"
done

node frontend/tests/visual/gallery.cjs "$base" http://127.0.0.1:48185/ | tee "$output/smoke.jsonl"

node frontend/tests/visual/gallery-theme.cjs "$base" "$output/theme" http://127.0.0.1:48185/ | tee "$output/theme.jsonl"

# Same scenarios, cache handling and Resource Timing window as BREW-0362.
for run in 1 2 3; do
  BREW_PREVIEW_CACHE=1 BREW_POC_STANDALONE_THEME=1 BREW_POC_SCENARIOS=recipe,selector,measurement \
    node frontend/tests/visual/preview-poc.cjs "$base"
done | tee "$output/cold-warm.jsonl"

python - "$output/cold-warm.jsonl" <<'PY' | tee "$output/budget.json"
import json
import sys
from pathlib import Path
from statistics import median

records = [json.loads(line) for line in Path(sys.argv[1]).read_text().splitlines() if line.startswith("{")]
result = {}
for scenario in ("recipe", "selector", "measurement"):
    cold = [
        row["transferSize"] for row in records
        if row["scenario"] == scenario and row["cache"] == "cold"
    ]
    if len(cold) != 3:
        raise SystemExit(f"Expected three cold samples for {scenario}, got {cold}")
    result[scenario] = {"cold_bytes": cold, "median_bytes": median(cold)}
root = Path("dist/preview/ha-brewery/preview")
result["export_bytes"] = sum(path.stat().st_size for path in root.rglob("*") if path.is_file())
print(json.dumps(result, indent=2))
if result["export_bytes"] > 200_000_000 or any(
    result[scenario]["median_bytes"] > 6_000_000
    for scenario in ("recipe", "selector", "measurement")
):
    raise SystemExit("Gallery exceeds the BREW-0362 budget")
PY
