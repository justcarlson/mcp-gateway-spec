# One deterministic gate. CI runs `just check` in its single `ci-ok` job.
# Needs node >= 24.22, pnpm, git (with tags, for the frozen-profile guard), and uv (for check-jsonschema).

set shell := ["bash", "-euo", "pipefail", "-c"]

jsonschema := "check-jsonschema@0.39.0"

default: check

check: typecheck lint fmt test spec fixtures docs profiles frozen tracking schema build smoke

typecheck:
    pnpm exec tsrs --noEmit --fast

lint:
    TSRS_FAST=1 pnpm exec oxlint --type-aware --type-check --deny-warnings .

fmt:
    pnpm exec oxfmt --check .

test:
    pnpm exec vitest run

spec:
    node scripts/check-spec.mts

fixtures:
    node scripts/lint-fixtures.mts

docs:
    node scripts/check-docs.mts

profiles:
    node scripts/conformance.mts --check

frozen:
    node scripts/check-frozen.mts

tracking:
    node scripts/track-upstream.mts --dry-run --releases-file tests/fixtures/upstream/releases.json --changelog-dir tests/fixtures/upstream --issues-file tests/fixtures/upstream/issues.json

schema:
    uvx {{jsonschema}} --schemafile upstream.schema.json upstream.json

build:
    pnpm build
    pnpm run build:check

smoke:
    #!/usr/bin/env bash
    set -euo pipefail
    dir=$(mktemp -d)
    trap 'rm -rf "$dir"' EXIT
    cp dist/mcp-gateway-check.mjs "$dir/mcp-gateway-check.mjs"
    mkdir -p "$dir/empty-home"
    out=$(cd / && env -i PATH="$PATH" HOME="$dir/empty-home" "$dir/mcp-gateway-check.mjs" --version)
    test "$out" = "mcp-gateway-check 0.2.0"
    echo "offline smoke ok: $out"
