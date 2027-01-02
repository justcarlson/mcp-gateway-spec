# Learning more about Effect

This repository uses Effect TypeScript v4. Before writing Effect code, read
`node_modules/effect/AGENTS.md` in full and follow its relevant links. Consult
`node_modules/effect/src` for API details the guide does not cover.

## Code Review Rules

- Keep [SPEC.md](SPEC.md) product-neutral. Put product-specific mappings in
  [profiles/](profiles/). Keep rule IDs stable and align rule levels, MCP revision
  windows, and check coverage across the spec, its rule index, and the checker
  registry. Cite public evidence for rule changes and cover new automated checks
  with fixtures.
- Preserve released conformance profiles in `conformance/` and use `upstream.json`
  as the source of truth for MCP revisions. Scope conformance claims to a view
  and name the spec version and level. Include the checker report and the completed
  [change review checklist](templates/change-review-checklist.md).
- Use Effect v4 APIs. Model multi-state lifecycles with `Schema.TaggedUnion` and
  exhaustive `Match.valueTags`, or use an explicit `@xstate/effect` machine for
  transitions. Avoid chains of `.state` comparisons and lists of `.state` values
  used as guards. Oxlint flags common forms through `executor/no-state-guard-branching`.
- Run `just check` before pushing. Use public or synthetic fixtures and examples.
