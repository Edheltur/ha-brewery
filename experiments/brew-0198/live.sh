#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
: "${BREW_HA_PYTHON:?Point to a venv with HA 2026.11.0 and Frontend 20261028.4}"
config=$(mktemp -d)
mkdir -p "$config/www/poc"
cp build/baseline/* "$config/www/poc/"
cat > "$config/configuration.yaml" <<'YAML'
homeassistant:
frontend:
  extra_module_url:
    - /local/poc/brewery-card.js
http:
  server_port: 8198
  server_host: 127.0.0.1
config:
lovelace:
  resource_mode: yaml
  dashboards:
    lovelace-brew:
      mode: yaml
      title: Brewery PoC
      filename: dashboard.yaml
  resources:
    - url: /local/poc/brewery-card.js
      type: module
YAML
cat > "$config/dashboard.yaml" <<'YAML'
views:
  - title: Brewery PoC
    cards:
      - type: custom:brewery-card
YAML
if [[ ${BREW_HA_LOOPBACK_ONLY:-0} == 1 ]]; then
  cat > "$config/local_ha.py" <<'PY'
import sys
import ifaddr
from ifaddr import Adapter, IP
from homeassistant.__main__ import main

# Adapter enumeration may be unavailable in the executor.
ifaddr.get_adapters = lambda: [Adapter("lo", "lo", [IP("127.0.0.1", 8, "lo")], 1)]
sys.exit(main())
PY
  launcher=("$config/local_ha.py")
else
  launcher=(-m homeassistant)
fi
"$BREW_HA_PYTHON" "${launcher[@]}" -c "$config" >"$config/ha.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
for attempt in $(seq 1 60); do
  if curl --noproxy '*' -fsS http://127.0.0.1:8198/api/onboarding >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
node live-registration.cjs
