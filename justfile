# Show the available development recipes.
default:
    @just --list

# Install locked Python and Node.js dependencies.
[parallel]
setup: setup-backend setup-frontend

# Install with a trusted, same-filesystem uv cache shared by local checkouts.
setup-shared cache:
    UV_CACHE_DIR={{quote(cache)}} UV_LINK_MODE=hardlink just setup

# Install locked Python development dependencies.
setup-backend:
    uv sync --locked --no-progress

# Install locked frontend dependencies.
setup-frontend:
    npm ci --ignore-scripts

# Regenerate Python document models from the schemas.
generate:
    uv run --no-sync python scripts/generate_models.py

# Apply source formatting.
format: format-backend format-frontend

# Apply Python formatting.
format-backend:
    uv run --no-sync ruff format .

# Apply frontend formatting.
format-frontend:
    npm exec --no -- oxfmt frontend scripts/check_frontend_imports.cjs scripts/check_frontend_imports.test.cjs

# Check lint, formatting and Python architecture.
lint: lint-backend lint-frontend

# Check Python lint, formatting and architecture.
lint-backend: generate
    uv run --no-sync python scripts/check_integration_layout.py
    uv run --no-sync ruff check .
    uv run --no-sync ruff format --check .
    uv run --no-sync lint-imports --no-logo

# Check frontend lint and formatting.
lint-frontend:
    node frontend/libs/ha-css/cli.cjs
    node scripts/check_frontend_imports.cjs
    npm exec --no -- oxlint --vue-plugin --deny-warnings frontend scripts/check_frontend_imports.cjs scripts/check_frontend_imports.test.cjs
    npm exec --no -- oxfmt --check frontend scripts/check_frontend_imports.cjs scripts/check_frontend_imports.test.cjs

# Check Python and TypeScript types.
typecheck: typecheck-backend typecheck-frontend

# Check Python types.
typecheck-backend: generate
    uv run --no-sync mypy

# Check the card and the document mapper types.
typecheck-frontend:
    npm exec --no -- tsc --runExternalCode --noEmit -p frontend/tsconfig.json
    npm exec --no -- tsc --noEmit -p frontend/libs/document-mapper/tsconfig.json

# Run source tests and validate the document contracts.
test: contracts test-backend test-frontend

# Validate schemas, catalogs, examples and translations.
contracts:
    uv run --no-sync python -m scripts.validate_catalogs

# Run Python source tests.
test-backend: generate
    uv run --no-sync python -m unittest discover -q -s tests

# Run frontend source tests.
test-frontend: _frontend-tests

_frontend-tests workers="":
    node --test frontend/libs/ha-css/check.cjs frontend/libs/ha-css/native-controls-check.cjs frontend/libs/ha-css/waiting-text-check.cjs
    node --test scripts/check_frontend_imports.test.cjs
    node --test frontend/tests/visual/behavior-check.cjs
    npm exec --no -- vitest run --config frontend/vite.config.ts --dir frontend {{workers}}

# Run all source checks.
check: check-backend check-frontend

# Run Python lint, type checks, source tests and contract validation.
check-backend: lint-backend typecheck-backend test-backend contracts

# Run frontend lint, type checks and source tests.
check-frontend: lint-frontend typecheck-frontend test-frontend

# Build dist/brewery.zip from freshly generated inputs.
build: generate build-frontend
    uv run --no-sync python scripts/build.py

# Build the Lovelace card in dist/card.
build-frontend:
    npm exec --no -- vite build --logLevel warn --config frontend/vite.config.ts
    @echo "Built Lovelace card in dist/card."

# Smoke-test the existing HACS ZIP and its packaged imports.
check-package:
    uv run --no-sync python scripts/check_package.py

# Print Markdown with the model diagrams.
diagrams:
    @uv run --no-sync python scripts/model_diagrams.py

# Run the complete unittest suite in worker processes.
test-backend-parallel: generate _run-backend-tests

_run-backend-tests:
    uv run --no-sync python -m scripts.parallel_tests

[parallel]
_ci-backend-tests: _run-backend-tests contracts

_ci-backend: lint-backend typecheck-backend _ci-backend-tests

_ci-frontend: lint-frontend typecheck-frontend (_frontend-tests "--maxWorkers=3") build-frontend

[parallel]
_ci-check: _ci-backend _ci-frontend

# Validate both stacks, then package and smoke-test the fresh outputs.
ci: _ci-check build check-package

# Build the static browser fixture with the same card and pinned HA as Chromium.
build-preview: generate build-frontend
    rm -rf -- dist/preview-ha
    uv pip install --python .venv/bin/python --target dist/preview-ha -r frontend/tests/fixtures/action-menus/ha-frontend.txt
    PYTHONPATH=.:tests uv run --no-sync python frontend/tests/fixtures/action-menus/measurement-states.py dist/preview-measurement-states.json
    uv run --no-sync python frontend/tests/fixtures/action-menus/serve.py dist/preview-ha/hass_frontend --export dist/preview/ha-brewery/preview --replace-export --asset-prefix /ha-brewery/preview --measurement-states dist/preview-measurement-states.json

# Serve the already-built browser fixture over ordinary HTTP.
serve-preview port="4182":
    python -m http.server {{quote(port)}} --bind 127.0.0.1 --directory dist/preview
