# UpstreamTrack specification

## Bounds and assumptions

- Bounds: 1 revision moving from RC (`1`) to final (`2`), `issueCount \in 0..2`, `MaxCrashes = 1`, finite timeout/crash budget. Results are checked at these bounds by `tla-ts@0.0.33`, not proved unbounded.
- Assumptions:
  1. GitHub `GET /repos/{owner}/{repo}/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100&page=N` (paginated across all pages) returns the newly created issue on re-list after a timed-out `POST /issues` (stale/missing re-list lag is modeled by `cachedCount` vs `issueCount` and `UpstreamTrackTimeoutDup.cfg`).
  2. GitHub workflow concurrency serializes runs (`group: track-upstream`, `cancel-in-progress: false`).
  3. The marker comment `<!-- track-upstream <rev> <tag> -->` uniquely identifies the stage already applied to an issue.
- Weaker gaps and production backstops:
  - `UpstreamTrackTimeoutDup.cfg` (`ReListBeforeCreate = FALSE`): blind retry after `POST /issues` timeout creates a duplicate issue (`issueCount = 2`, violating `AtMostOneIssue`). Backstop: `scripts/track-upstream.mts` re-lists bot issues and reconciles by exact title `Track MCP <rev>` whenever a `POST /issues` fails with an unknown/timeout outcome.
  - `UpstreamTrackLostLabel.cfg` (`RepairMissingLabel = FALSE`): crashing between `PATCH` and `POST /labels` leaves an open issue unlabeled at the current tag, violating `CurrentStageLabeled`. Backstop: `plan()` checks `!labeled` even when the marker matches the current tag and re-applies `mcp-upstream`.

## Invariants

- `TypeOK`: all modeled variables stay inside their finite domains.
- `AtMostOneIssue`: at most one non-PR bot issue titled `Track MCP <rev>` exists (`issueCount <= 1`).
- `CurrentStageLabeled`: a run may only report `done` for an open issue when exactly one issue exists, its marker matches `upstreamTag`, and `mcp-upstream` is attached.
- `ValidStageMarker`: the recorded stage marker never moves ahead of the published upstream tag (`issueTag <= upstreamTag`).
- `EventuallyConverged` (liveness, `LiveSpec`): under weak fairness on reconciler actions, the issue eventually converges to one issue at the current upstream tag with `mcp-upstream` attached if open, and `emittedFinal` set when open at final.

## Action map

| Spec action                | Source function                              | `await` boundary                                               |
| -------------------------- | -------------------------------------------- | -------------------------------------------------------------- |
| `StartCreate`              | `scripts/track-upstream.mts:reconcileAction` | `plan()` sees `existing === undefined`                         |
| `CreateOk`                 | `scripts/track-upstream.mts:reconcileAction` | `POST /repos/{own}/issues` succeeds                            |
| `CreateTimeoutAfterCommit` | `scripts/track-upstream.mts:reconcileAction` | `POST /repos/{own}/issues` fails after remote commit           |
| `RetryAfterCreateTimeout`  | `scripts/track-upstream.mts:reconcileAction` | re-list `GET /repos/{own}/issues?state=all...` and match title |
| `StartNewTagUpdate`        | `scripts/track-upstream.mts:reconcileAction` | `DELETE /repos/{own}/issues/{n}/labels/{LABEL}`                |
| `PatchIssue`               | `scripts/track-upstream.mts:reconcileAction` | `PATCH /repos/{own}/issues/{n}`                                |
| `CrashBeforeLabelAdd`      | `scripts/track-upstream.mts:reconcileAction` | fault after `PATCH`, before `POST /labels`                     |
| `AddLabel`                 | `scripts/track-upstream.mts:reconcileAction` | `POST /repos/{own}/issues/{n}/labels`                          |
| `RepairLabel`              | `scripts/track-upstream.mts:plan`            | `relabel = newTag \|\| !labeled` then `POST /labels`           |
| `FinishNoop`               | `scripts/track-upstream.mts:plan`            | returns empty action list                                      |

## Guard flips and twins

| Flip                    | Invariant             | Twin test                                                                  | Last mutation check                  |
| ----------------------- | --------------------- | -------------------------------------------------------------------------- | ------------------------------------ |
| `relist-before-create`  | `AtMostOneIssue`      | `tests/upstream.test.mts` ("re-lists and reconciles after create timeout") | verified by `proof-pack.py mutation` |
| `repair-missing-label`  | `CurrentStageLabeled` | `tests/upstream.test.mts` ("repairs missing label after failed POST")      | verified by `proof-pack.py mutation` |
| `patch-uses-target-tag` | `ValidStageMarker`    | `tests/upstream.test.mts` ("sets marker only from observed release tag")   | verified by `proof-pack.py mutation` |
