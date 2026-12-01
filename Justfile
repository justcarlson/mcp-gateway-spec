# One deterministic gate. CI runs `just check` in its single `ci-ok` job.
# Needs python >= 3.12, uv and git (with tags, for the frozen-profile guard).
# Tool versions are pinned below.

set shell := ["bash", "-euo", "pipefail", "-c"]

ruff := "ruff@0.17.3"
jsonschema := "check-jsonschema@0.39.0"

default: check

check: test fixtures docs profiles frozen tracking lint schema build

test:
    PYTHONPATH=src python3 -m unittest discover -s tests

fixtures:
    python3 scripts/lint_fixtures.py

docs:
    python3 scripts/check_docs.py

profiles:
    python3 scripts/conformance.py --check

frozen:
    python3 scripts/check_frozen.py

tracking:
    python3 scripts/track_upstream.py --dry-run --releases-file tests/fixtures/upstream/releases.json --changelog-dir tests/fixtures/upstream --issues-file tests/fixtures/upstream/issues.json

lint:
    uvx {{ruff}} check src tests scripts
    uvx {{ruff}} format --check src tests scripts

schema:
    uvx {{jsonschema}} --schemafile upstream.schema.json upstream.json

build:
    uv build --out-dir "$(mktemp -d)"
