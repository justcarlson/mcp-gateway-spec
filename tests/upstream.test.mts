import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Predicate, Result } from "effect";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkFrozen } from "../scripts/check-frozen.mts";
import { checkProfiles, parseProfile, pathForProfile, renderProfile } from "../scripts/conformance.mts";
import {
  GitHubError,
  GitHubService,
  type IssueRecord,
  LABEL,
  applyAction,
  newRevisions,
  parseReleases,
  planActions,
  runTrackUpstream,
} from "../scripts/track-upstream.mts";
import { applies, loadUpstream, parseUpstream, resolveRevision } from "../src/mcp-gateway-check/revisions.mts";
import { RULE_LIST, STATELESS } from "../src/mcp-gateway-check/rules.mts";
import { FIX, decodeJson, execCli, execJson, withTempDir } from "./helpers.mts";

const fsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const UP_FIX = join(FIX, "upstream");
const loaded = loadUpstream();
const REPO = "modelcontextprotocol/modelcontextprotocol";
const rels = () => parseReleases(decodeJson(readFileSync(join(UP_FIX, "releases.json"), "utf8")));
const log = (rev: string) => (rev === "2027-01-26" ? readFileSync(join(UP_FIX, `${rev}.mdx`), "utf8") : "");
const mkIssue = (body: string, labeled = true, state = "open"): IssueRecord => ({
  number: 7,
  title: "Track MCP 2027-01-26",
  body,
  state,
  labels: labeled ? [{ name: LABEL }] : [],
});

describe("RevisionWindowsAndProfiles", () => {
  it.effect("filters rule windows, defaults to target, rejects unknown/unsupported", () =>
    Effect.gen(function* () {
      assert.isTrue(applies("2025-11-25", null, "2025-11-25") && applies("2025-11-25", null, "draft"));
      assert.isFalse(applies("2026-07-28", null, "2025-11-25") || applies("2025-11-25", "2025-11-25", "2026-07-28"));
      assert.isTrue(applies("2025-11-25", "2025-11-25", "2025-11-25"));
      const old = yield* execJson("check", join(FIX, "good/executor-app.json"), "--mcp-revision", "2025-11-25");
      assert.strictEqual(old.code, 0);
      assert.deepStrictEqual(
        [...(old.doc.skipped_rules as Array<string>)].sort(),
        RULE_LIST.filter((r) => r.since === STATELESS)
          .map((r) => r.id)
          .sort(),
      );
      const def = yield* execJson("check", join(FIX, "good/executor-app.json"));
      assert.deepStrictEqual([def.doc.mcp_revision, def.doc.skipped_rules], [loaded.target, ["DISC-11"]]);
      assert.strictEqual(
        (yield* execJson("check", join(FIX, "good/executor-app.json"), "--mcp-revision", "draft")).doc.mcp_revision,
        "draft",
      );
      const bad = yield* execCli("check", join(FIX, "good/executor-app.json"), "--mcp-revision", "2030-01-01");
      assert.strictEqual(bad.exitCode, 2);
      assert.include(bad.stderr, "'2030-01-01' is unknown");
      const narrow = yield* parseUpstream(
        JSON.stringify({
          mcp: { repo: REPO, target: loaded.target, supported: ["2026-07-28"], revisions: loaded.revisions },
        }),
      );
      assert.isTrue(Result.isFailure(yield* Effect.result(resolveRevision(narrow, "2025-11-25"))));
      const ids = (
        decodeJson((yield* execCli("rules", "--format", "json", "--mcp-revision", "2025-11-25")).stdout) as Array<{
          id: string;
        }>
      ).map((r) => r.id);
      assert.include(ids, "DISC-11");
      assert.notInclude(ids, "DISC-10");
      for (const r of RULE_LIST) {
        assert.isTrue(Object.prototype.hasOwnProperty.call(loaded.revisions, r.since));
        assert.isTrue(r.until === null || Object.prototype.hasOwnProperty.call(loaded.revisions, r.until));
      }
    }),
  );

  it.effect("checks frozen profiles strictly and enforces post-tag immutability", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* checkProfiles(), []);
      const parsed = yield* parseProfile(readFileSync(pathForProfile("2025-11-25"), "utf8"));
      assert.isTrue(parsed.rules.some(([id]) => id === "DISC-11") && !parsed.rules.some(([id]) => id === "CHG-11"));
      const good = yield* renderProfile("2026-07-28");
      for (const bad of [
        good.replace("# FROZEN.", "# frozen"),
        good.replace("level: MUST}", "level: MUSTY}"),
        `${good}  - {id: NAME-1, level: MUST}\n`,
      ]) {
        assert.isTrue(Result.isFailure(yield* Effect.result(parseProfile(bad))));
      }
      yield* withTempDir((d) =>
        Effect.gen(function* () {
          const git = (...args: Array<string>) => spawnSync("git", ["-C", d, ...args], { stdio: "ignore" });
          git("init", "-q");
          git("config", "user.email", "t@example.com");
          git("config", "user.name", "t");
          mkdirSync(join(d, "conformance"));
          const f = join(d, "conformance", "mcp-2026-07-28.yaml");
          writeFileSync(f, "# FROZEN.\nfrozen_in: v9.9.9\n", "utf8");
          git("add", ".");
          git("commit", "-qm", "init");
          writeFileSync(f, "# FROZEN.\nfrozen_in: v9.9.9\nx\n", "utf8");
          assert.deepStrictEqual(yield* checkFrozen(d), []);
          writeFileSync(f, "# FROZEN.\nfrozen_in: v9.9.9\n", "utf8");
          git("tag", "v9.9.9");
          writeFileSync(f, "# FROZEN.\nfrozen_in: v9.9.9\nx\n", "utf8");
          const problems = yield* checkFrozen(d);
          assert.strictEqual(problems.length, 1);
          assert.include(problems[0]!, "changed after v9.9.9");
        }),
      );
    }).pipe(Effect.provide(fsLayer)),
  );
});

describe("UpstreamTrackingProtocol", () => {
  it.effect("plans create/update/reopen/relabel and dry-run", () =>
    Effect.gen(function* () {
      const r = rels();
      const [create] = planActions("o/r", REPO, loaded.revisions, r, [], (x) => log(x.rev));
      assert.isTrue(Predicate.isTagged(create, "Create"));
      const body = create!.body!;
      assert.include(body, "<!-- track-upstream 2027-01-26 2027-01-26-RC -->");
      assert.include(body, "Add the `example/ping` method.");
      assert.notInclude(body, "Not part of the summary");
      assert.deepStrictEqual(
        planActions("o/r", REPO, loaded.revisions, r, [mkIssue(body)], (x) => log(x.rev)),
        [],
      );
      assert.deepStrictEqual(
        planActions("o/r", REPO, loaded.revisions, r, [mkIssue(body, false, "closed")], (x) => log(x.rev)),
        [],
      );
      const [repair] = planActions("o/r", REPO, loaded.revisions, r, [mkIssue(body, false)], (x) => log(x.rev));
      assert.isTrue(Predicate.isTagged(repair, "Update") && repair.relabel && repair.body === null);
      const finalRel = {
        rev: "2027-01-26",
        tag: "2027-01-26",
        rc: false,
        url: "https://example.test/final",
        publishedAt: "2027-01-26T00:00:00Z",
      };
      assert.deepStrictEqual(
        newRevisions(loaded.revisions, [...r, finalRel]).map((x) => [x.rev, x.rc]),
        [["2027-01-26", false]],
      );
      yield* withTempDir((d) =>
        Effect.gen(function* () {
          const issuesFile = join(d, "issues.json");
          writeFileSync(issuesFile, "[]", "utf8");
          const fakeGh = Layer.succeed(
            GitHubService,
            GitHubService.of({ hasToken: true, request: () => Effect.succeed([]) }),
          );
          const dry = yield* runTrackUpstream({
            upstreamPath: join(UP_FIX, "..", "..", "..", "upstream.json"),
            dryRun: true,
            releasesFile: join(UP_FIX, "releases.json"),
            changelogDir: UP_FIX,
            issuesFile,
            ownRepo: "o/r",
          }).pipe(Effect.provide(Layer.mergeAll(fakeGh, fsLayer)));
          assert.include(dry.stdout, "would create issue 'Track MCP 2027-01-26'");
        }),
      );
    }),
  );

  it.effect(
    "re-lists and reconciles after create timeout (AtMostOneIssue twin) and repairs lost label (CurrentStageLabeled twin)",
    () =>
      Effect.gen(function* () {
        const r = rels();
        const [create] = planActions("o/r", REPO, loaded.revisions, r, [], (x) => log(x.rev));
        const body = create!.body!;
        const timeoutCalls: Array<string> = [];
        let committed: Array<IssueRecord> = [];
        const timeoutGh = Layer.succeed(
          GitHubService,
          GitHubService.of({
            hasToken: true,
            request: (method, path) => {
              timeoutCalls.push(`${method} ${path}`);
              committed = [mkIssue(body, true, "open")];
              return Effect.fail(new GitHubError({ message: "timeout after commit", ambiguous: true }));
            },
          }),
        );
        yield* applyAction("o/r", create!, () => Effect.succeed(committed)).pipe(Effect.provide(timeoutGh));
        assert.deepStrictEqual(timeoutCalls, ["POST /repos/o/r/issues"]);
        assert.strictEqual(committed.length, 1);

        const calls: Array<string> = [];
        let failPost = true;
        const labelGh = Layer.succeed(
          GitHubService,
          GitHubService.of({
            hasToken: true,
            request: (method) => {
              calls.push(method);
              return method === "POST" && failPost
                ? Effect.fail(new GitHubError({ message: "HTTP 500", status: 500, ambiguous: true }))
                : Effect.succeed({});
            },
          }),
        );
        const [upd] = planActions(
          "o/r",
          REPO,
          loaded.revisions,
          r,
          [mkIssue(body.replace("-RC -->", "-RC0 -->"))],
          (x) => log(x.rev),
        );
        assert.isTrue(Result.isFailure(yield* Effect.result(applyAction("o/r", upd!).pipe(Effect.provide(labelGh)))));
        assert.deepStrictEqual(calls, ["DELETE", "PATCH", "POST"]);
        calls.length = 0;
        failPost = false;
        const [repair] = planActions("o/r", REPO, loaded.revisions, r, [mkIssue(body, false)], (x) => log(x.rev));
        yield* applyAction("o/r", repair!).pipe(Effect.provide(labelGh));
        assert.deepStrictEqual(calls, ["POST"]);
        assert.include(body, "<!-- track-upstream 2027-01-26 2027-01-26-RC -->");
      }),
  );
});
