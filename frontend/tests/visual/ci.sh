#!/usr/bin/env bash
set -euo pipefail
fixture=frontend/tests/visual
output=dist/visual-comparison
mkdir -p "$output"
[[ "$BASE" =~ ^[a-f0-9]{40}$ && "$HEAD" =~ ^[a-f0-9]{40}$ ]]
[[ "$HEAD" == "$(git rev-parse HEAD)" ]]
controls=false
if [[ "$GITHUB_EVENT_NAME" == pull_request ]]; then
  BASE=$(git merge-base "$BASE" "$HEAD")
  # Explicit requests only. Never evaluate text from a PR as shell or options.
  plan=$(node -p 'require(process.env.GITHUB_EVENT_PATH).pull_request.body || ""')
  field() { sed -n "s/^Brew-$1: *//p" <<< "$plan" | tr '\r\n' '  '; }
  CHECKS=$(field checks)
  STRICT=$(field strict)
  REPORT=$(field report)
  HEAD_ONLY=$(field head-only)
  files=$(git diff --name-only --no-renames "$BASE" "$HEAD" -- \
    .github/workflows/visual-comparison.yml 'package*.json' frontend/vite.config.ts \
    frontend/libs/visual-tools "$fixture" frontend/tests/fixtures/action-menus ':!frontend/tests/fixtures/action-menus/data' \
    ':!*.md' ":!$fixture/spacing-scenarios.cjs" ":!$fixture/operation-scenarios.cjs" \
    ":!$fixture/subjects" ":!$fixture/brew-0201")
  if [[ -n "$files" ]]; then controls=true; fi
fi
echo "BASE=$BASE HEAD=$HEAD controls=$controls"
[[ "$CHECKS$STRICT$REPORT$HEAD_ONLY" != *$'\n'* ]]
echo "checks=$CHECKS strict=$STRICT report=$REPORT head-only=$HEAD_ONLY"
read -ra checks <<< "$CHECKS"
read -ra strict <<< "$STRICT"
read -ra report <<< "$REPORT"
read -ra fresh <<< "$HEAD_ONLY"
args=()
for pair in "${strict[@]}"; do args+=(--strict "$pair"); done
for pair in "${report[@]}"; do args+=(--report "$pair"); done
for pair in "${fresh[@]}"; do args+=(--head-only "$pair"); done
if ! $controls && (( ${#args[@]} + ${#checks[@]} == 0 )); then
  echo 'No visual checks requested' | tee "$output/plan.txt"
  exit 0
fi
if [[ ${1:-} == --plan ]]; then
  echo 'run=true' >> "$GITHUB_OUTPUT"
  exit 0
fi
if [[ ${1:-} == --setup ]]; then
  python -m pip install -r frontend/tests/fixtures/action-menus/ha-frontend.txt &
  ha_pid=$!
  npm ci --ignore-scripts &
  npm_pid=$!
fi
if [[ -z "${BREW_CHROMIUM:-}" ]]; then
  export BREW_CHROMIUM
  BREW_CHROMIUM=$(command -v google-chrome)
  npm install --prefix "$RUNNER_TEMP/visual-browser" --no-save 'playwright@1.57.0'
fi
if [[ ${1:-} == --setup ]]; then
  wait "$npm_pid"
  wait "$ha_pid"
  export BREW_HA_FRONTEND
  BREW_HA_FRONTEND=$(python -c 'from pathlib import Path; import hass_frontend; print(Path(hass_frontend.__file__).parent)')
fi
export BREW_VISUAL_NODE_MODULES="$PWD/node_modules"
if $controls; then
  python frontend/tests/fixtures/action-menus/serve.py "$BREW_HA_FRONTEND" --check-ha-graph
  # Reject a bad candidate plan before building even the control revisions.
  node -e 'require("./" + process.argv[1]).validateChecks(process.argv.slice(2))' "$fixture/behavior.cjs" "${checks[@]}"
  export HEAD BREW_VISUAL_CACHE
  BREW_VISUAL_CACHE=$(mktemp -d)
  trap 'rm -rf -- "$BREW_VISUAL_CACHE"' EXIT
  node "$fixture/control.cjs" "$HEAD" "$output/controls"
fi
if [[ "${checks[*]}" == all ]]; then checks=(); all=true; else all=false; fi
if (( ${#args[@]} )); then
  if $all; then args+=(--behavior); fi
  for name in "${checks[@]}"; do args+=(--check "$name"); done
  if ! git diff --quiet "$BASE" "$HEAD" -- package-lock.json frontend/libs; then
    unset BREW_VISUAL_NODE_MODULES
  fi
  node "$fixture/compare.cjs" "$BASE" "$HEAD" "${args[@]}" --output "$output/candidate"
elif $all || (( ${#checks[@]} )); then
  node "$fixture/behavior.cjs" "$HEAD" "${checks[@]}" 2>&1 | tee "$output/behavior.log"
fi
