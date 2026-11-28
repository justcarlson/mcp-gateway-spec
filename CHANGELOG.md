# Changelog

All notable changes to this spec and its checker. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [SemVer](https://semver.org/) as described in [docs/versioning.md](docs/versioning.md).

## [Unreleased]

### Added

- [SEC-7](SPEC.md#sec-7) **MUST**, manual (**Breaking**): a view that serves untrusted third-party content screens it for prompt injection server-side, with the vendor's managed screening (Model Armor `GOOGLE_MCP_SERVER`, `INSPECT_AND_BLOCK`, payload logging off) or a documented self-owned step with recorded risk acceptance.
- [SEC-8](SPEC.md#sec-8) **MUST NOT**, manual (**Breaking**): an AI agent reads a local mirror of screened upstream data to avoid the managed endpoint.
- [SEC-9](SPEC.md#sec-9) **SHOULD**, manual: vendor data stays within retention limits (30 days for provider-restricted technical data) and is redacted per session.
- Sources S67 and S68. Checklist items for SEC-7 and SEC-8.
- [profiles/executor.md](profiles/executor.md): a Google Workspace remote MCP servers section with the static `is_agentic` OAuth client, drafts-only Gmail, vendor waivers, and Model Armor block and elicitation handling for unattended callers.

### Changed

- The upstream tracking workflow runs weekly (Mondays) instead of daily. Dependabot checks GitHub Actions monthly.
- CI runs on pull requests and manual dispatch only, and adds a `ci-ok` job that fails unless every other job passed.

### Upstream

- No change.

## [0.2.0] - 2026-10-31

Four new SHOULD rules from a live miss: a phone client did not use a meta-tool-only gateway to read a shared post until the user named the gateway, and the answer needed a second tool that nothing pointed to. New SHOULD rules make this a minor release. Level 1 does not change. The conformance profiles stay as frozen in 0.1.0, so they do not list the new rules.

### Added

- [NAME-11](SPEC.md#name-11) **SHOULD NOT**, checked: a tool name or path segment starts with an upstream API version, such as `v1_twitter_tweet`. The checker skips the version word before it applies NAME-4 and NAME-7 to the rest of the name.
- [DISC-12](SPEC.md#disc-12) **SHOULD**, manual: a view that exposes only meta-tools states its capability categories in one short, stable line, in the search tool description and in the server instructions.
- [DISC-13](SPEC.md#disc-13) **SHOULD**, manual: a tool that is usually followed by another names that tool in its description.
- [DISC-14](SPEC.md#disc-14) **SHOULD**, manual: a view gives one entry tool or routing skill for tasks that start from a URL.
- Checklist items for the new rules in the tool description, change review, and new-client setup templates. An Executor profile note on version prefixes.
- [docs/upstream-agent.md](docs/upstream-agent.md): a runbook for an agent that updates the repo for a new MCP revision, and the T3 Code webhook task and GitHub webhook that start it.
- `scripts/track_upstream.py` labels tracking issues `mcp-upstream`. When an issue moves to a new upstream tag, such as RC to final, it applies the label again so the webhook fires once per stage. A run after a failed label call adds the missing label.

### Changed

- The upstream tracking workflow runs daily instead of weekly, one run at a time.
- `scripts/track_upstream.py` reads closed tracking issues too. It reopens one only when upstream ships a new tag for it.

### Upstream

- No change. Supported MCP revisions: **2026-07-28** (target), 2025-11-25.

## [0.1.1] - 2026-10-30

Checker and profile fixes from a live check of a 38-app deployment and its edge. No rule changes; the conformance profiles stay as frozen in 0.1.0.

### Fixed

- The checker no longer reads Executor's `readOnly` field as the approval state. It is the tool's kind. Approval now comes only from an `approval` field (`"required"` or `"none"`); a tool without one has unknown approval. ANN-4 now fails a mutation that runs without approval, such as a tool under `never()`, and a tool with no classification that runs without approval.
- A tool with `kindConfirmed: true` and kind `query` counts as reviewed under ANN-3. Its upstream hints no longer give ANN-2 or ANN-4 errors. Hints that say both read-only and destructive give an info finding for the server owner; hints that declare writes give a warning to confirm the review.
- NAME-8 no longer flags a group of two or more tools that are all meta-tools, such as a gateway behind an edge. It still flags a meta-tool name in an ordinary group.
- `diff --mode sync --waivers` no longer reports CONF-3 "matched nothing" for waivers on rules that `diff` does not check. `check` likewise ignores waivers for the change rules, manual rules, and CHG-11 on file input.
- DESC-8 and CHG-9 read the tool kind, so a read-only claim on a mutation and a mutation-to-query change are still caught without `approval`.
- Live checks send `User-Agent: mcp-gateway-check/<version>`. Requests without one got a 403 from Cloudflare's browser integrity check.

### Added

- `--user-agent VALUE`. A `--header-env User-Agent=ENV` header wins over it.
- A "not checked" list in text and JSON reports: rules that had no data, such as ANN-4 for tools with no `approval` field and DESC-11 and DESC-12 for groups with no instruction text. These rules have not passed.
- [profiles/executor.md](profiles/executor.md): the dump fields and where each comes from, what `kinds` changes, no per-tool description or annotation override in the apps SDK, one-to-one `renameTools` and the wrapper cost of CHG-1 aliases, a Limitations section, the admin-group VIEW-6 and no-read-only-variant VIEW-8 deviations, account reuse, and a pre-deploy check with a scratch app.
- [profiles/cloudflare-portals.md](profiles/cloudflare-portals.md): portals drop server instructions (DISC-10 and DISC-11 cannot pass at a portal edge) and keep `title` and `outputSchema` after sync, verified on 2026-10-30. Also the User-Agent note, NAME-8 at a gateway edge, and a NAME-4 waiver example.

### Upstream

- No change. Supported MCP revisions: **2026-07-28** (target), 2025-11-25.

## [0.1.0] - 2026-10-30

First release.

### Added

- [SPEC.md](SPEC.md): 116 rules in 13 families, each with an ID, a level, a reason, sources, and an MCP revision window. Conformance levels 1 to 3 and a waiver format.
- Six decision records in [docs/decisions/](docs/decisions/).
- Profiles for Executor, Cloudflare MCP server portals, and flat-list proxies.
- Templates: tool description, group, view, change review checklist, new-client setup checklist.
- `mcp-gateway-check`: checks files, directories, and live endpoints (stateless 2026-07-28 requests with an initialize fallback). Text and JSON output, waivers with expiry, `diff` for change review and edge sync, `--mcp-revision`.
- Frozen conformance profiles [conformance/mcp-2026-07-28.yaml](conformance/mcp-2026-07-28.yaml) and [conformance/mcp-2025-11-25.yaml](conformance/mcp-2025-11-25.yaml).
- Research notes with a "verified on" date for each source.
- Agent skill: [SKILL.md](SKILL.md).
- Weekly workflows that track upstream MCP releases and check links.

### Upstream

- Supported MCP revisions: **2026-07-28** (target), 2025-11-25. Pinned by tag and commit in [upstream.json](upstream.json).
- Rules new in 2026-07-28: DISC-8, DISC-10, VIEW-1, VIEW-5, CHG-11. DISC-11 applies to 2025-11-25 only.

[0.2.0]: https://github.com/justcarlson/mcp-gateway-spec/releases/tag/v0.2.0
[0.1.1]: https://github.com/justcarlson/mcp-gateway-spec/releases/tag/v0.1.1
[0.1.0]: https://github.com/justcarlson/mcp-gateway-spec/releases/tag/v0.1.0
