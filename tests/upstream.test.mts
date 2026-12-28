import { NodeFileSystem, NodeHttpClient, NodePath } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Predicate, Result } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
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
  parseTrackArgs,
  planActions,
  runTrackUpstream,
} from "../scripts/track-upstream.mts";
import { formatBoundaryError } from "../src/mcp-gateway-check/errors.mts";
import { isRecord } from "../src/mcp-gateway-check/model.mts";
import { applies, loadUpstream, parseUpstream, resolveRevision } from "../src/mcp-gateway-check/revisions.mts";
import { RULE_LIST, STATELESS } from "../src/mcp-gateway-check/rules.mts";
import { FIX, decodeJson, execCli, execJson, withTempDir, writeTxt } from "./helpers.mts";

const fsLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const UP = join(FIX, "upstream");
const loaded = loadUpstream();
const REPO = "modelcontextprotocol/modelcontextprotocol";
const rels = () => parseReleases(decodeJson(readFileSync(join(UP, "releases.json"), "utf8")));
const log = (rev: string) => (rev === "2027-01-26" ? readFileSync(join(UP, `${rev}.mdx`), "utf8") : "");
const plan = (issues: ReadonlyArray<IssueRecord>, rs = rels()) =>
  planActions("o/r", REPO, loaded.revisions, rs, issues, (x) => log(x.rev));
const mk = (body: string, labeled = true, state = "open", number = 7, title = "Track MCP 2027-01-26"): IssueRecord => ({
  number,
  title,
  body,
  state,
  labels: labeled ? [{ name: LABEL }] : [],
});
const runOpt = (ex: Record<string, unknown>) => ({
  upstreamPath: join(UP, "..", "..", "..", "upstream.json"),
  dryRun: true,
  releasesFile: join(UP, "releases.json"),
  changelogDir: UP,
  ownRepo: "o/r",
  ...ex,
});
const str = (v: unknown, fb = "") => (Predicate.isString(v) ? v : fb);
const sArr = (v: unknown) => (Array.isArray(v) ? v.filter(Predicate.isString) : []);

const fakeGh = (
  init: ReadonlyArray<IssueRecord>,
  opts?: { timeoutPost?: boolean; failLabel?: boolean; onPost?: (i: IssueRecord) => IssueRecord },
) => {
  const issues: Array<IssueRecord> = init.map((i) => ({ ...i, labels: [...i.labels] }));
  let [tp, fl, next] = [
    opts?.timeoutPost ?? false,
    opts?.failLabel ?? false,
    issues.reduce((m, i) => Math.max(m, i.number), 6) + 1,
  ];
  const layer = Layer.succeed(
    GitHubService,
    GitHubService.of({
      hasToken: true,
      request: (method, path, ro) =>
        Effect.suspend(() => {
          const b = isRecord(ro?.body) ? ro.body : undefined;
          if (method === "GET" && path.includes("/issues?")) {
            const p = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? "1");
            return Effect.succeed(issues.slice((p - 1) * 100, p * 100));
          }
          if (method === "POST" && path === "/repos/o/r/issues" && b) {
            const c: IssueRecord = {
              number: next++,
              title: str(b.title),
              body: str(b.body),
              state: "open",
              labels: sArr(b.labels).map((name) => ({ name })),
            };
            issues.push(opts?.onPost ? opts.onPost(c) : c);
            if (tp) {
              tp = false;
              return Effect.fail(new GitHubError({ message: "timeout after commit", ambiguous: true }));
            }
            return Effect.succeed(c);
          }
          const m = /^\/repos\/o\/r\/issues\/(\d+)(?:\/(labels)(?:\/(.+))?)?$/.exec(path);
          const i = m ? issues.findIndex((x) => x.number === Number(m[1])) : -1;
          if (!m || i === -1) return Effect.fail(new GitHubError({ message: "404", status: 404 }));
          const cur = issues[i]!;
          if (method === "DELETE" && m[3]) {
            if (!cur.labels.some((l) => l.name === m[3]))
              return Effect.fail(new GitHubError({ message: "404", status: 404 }));
            issues[i] = { ...cur, labels: cur.labels.filter((l) => l.name !== m[3]) };
            return Effect.succeed({});
          }
          if (method === "PATCH" && b) {
            issues[i] = { ...cur, body: str(b.body, cur.body), state: str(b.state, cur.state) };
            return Effect.succeed(issues[i]!);
          }
          if (method === "POST" && m[2] && b) {
            if (fl) {
              fl = false;
              return Effect.fail(new GitHubError({ message: "HTTP 500", status: 500, ambiguous: true }));
            }
            const labels = [...cur.labels];
            for (const name of sArr(b.labels)) if (!labels.some((l) => l.name === name)) labels.push({ name });
            issues[i] = { ...cur, labels };
            return Effect.succeed(labels);
          }
          return Effect.succeed([]);
        }),
    }),
  );
  return { issues, layer };
};

describe("RevisionWindowsAndProfiles", () => {
  it.effect("filters rule windows and checks frozen profiles", () =>
    Effect.gen(function* () {
      const appF = join(FIX, "good/executor-app.json");
      assert.isTrue(applies("2025-11-25", null, "2025-11-25") && applies("2025-11-25", null, "draft"));
      assert.isTrue(applies("2025-11-25", "2025-11-25", "2025-11-25"));
      assert.isFalse(applies("2026-07-28", null, "2025-11-25") || applies("2025-11-25", "2025-11-25", "2026-07-28"));
      const old = yield* execJson("check", appF, "--mcp-revision", "2025-11-25");
      assert.strictEqual(old.code, 0);
      const wantSkip = RULE_LIST.filter((r) => r.since === STATELESS)
        .map((r) => r.id)
        .sort();
      assert.deepStrictEqual([...(old.doc.skipped_rules as Array<string>)].sort(), wantSkip);
      const def = yield* execJson("check", appF);
      assert.strictEqual(def.doc.mcp_revision, loaded.target);
      assert.deepStrictEqual(def.doc.skipped_rules, ["DISC-11"]);
      assert.strictEqual((yield* execJson("check", appF, "--mcp-revision", "draft")).doc.mcp_revision, "draft");
      const bad = yield* execCli("check", appF, "--mcp-revision", "2030-01-01");
      assert.strictEqual(bad.exitCode, 2);
      assert.include(bad.stderr, "'2030-01-01' is unknown");
      const narCfg = {
        mcp: { repo: REPO, target: loaded.target, supported: ["2026-07-28"], revisions: loaded.revisions },
      };
      const nar = yield* parseUpstream(JSON.stringify(narCfg));
      assert.isTrue(Result.isFailure(yield* Effect.result(resolveRevision(nar, "2025-11-25"))));
      const rJson = (yield* execCli("rules", "--format", "json", "--mcp-revision", "2025-11-25")).stdout;
      const ids = (decodeJson(rJson) as Array<{ id: string }>).map((r) => r.id);
      assert.include(ids, "DISC-11");
      assert.notInclude(ids, "DISC-10");
      const revs = loaded.revisions;
      for (const r of RULE_LIST)
        assert.isTrue(Object.hasOwn(revs, r.since) && (!r.until || Object.hasOwn(revs, r.until)));
      assert.deepStrictEqual(yield* checkProfiles(), []);
      const p25 = yield* parseProfile(readFileSync(pathForProfile("2025-11-25"), "utf8"));
      assert.isTrue(p25.rules.some(([id]) => id === "DISC-11") && !p25.rules.some(([id]) => id === "CHG-11"));
      const g26 = yield* renderProfile("2026-07-28");
      for (const b of [
        g26.replace("# FROZEN.", "# frozen"),
        g26.replace("level: MUST}", "level: MUSTY}"),
        `${g26}  - {id: NAME-1, level: MUST}\n`,
      ])
        assert.isTrue(Result.isFailure(yield* Effect.result(parseProfile(b))));
      yield* withTempDir((d) =>
        Effect.gen(function* () {
          const g = (...a: Array<string>) => spawnSync("git", ["-C", d, ...a], { stdio: "ignore" });
          g("init", "-q");
          g("config", "user.email", "t@example.com");
          g("config", "user.name", "t");
          mkdirSync(join(d, "conformance"));
          const f = join(d, "conformance", "mcp-2026-07-28.yaml");
          writeFileSync(f, "# FROZEN.\nfrozen_in: v9.9.9\n", "utf8");
          g("add", ".");
          g("commit", "-qm", "init");
          writeFileSync(f, "# FROZEN.\nfrozen_in: v9.9.9\nx\n", "utf8");
          assert.deepStrictEqual(yield* checkFrozen(d), []);
          writeFileSync(f, "# FROZEN.\nfrozen_in: v9.9.9\n", "utf8");
          g("tag", "v9.9.9");
          writeFileSync(f, "# FROZEN.\nfrozen_in: v9.9.9\nx\n", "utf8");
          const ps = yield* checkFrozen(d);
          assert.deepStrictEqual([ps.length, ps[0]!.includes("changed after v9.9.9")], [1, true]);
        }),
      );
    }).pipe(Effect.provide(fsLayer)),
  );
});

describe("UpstreamTrackingProtocol", () => {
  it.effect("plans, reconciles across pages, respects closed stop, mutates twins, and validates args", () =>
    Effect.gen(function* () {
      const r = rels();
      const [create] = plan([]);
      assert.isTrue(Predicate.isTagged(create, "Create"));
      const body = create!.body!;
      const mrk = "<!-- track-upstream 2027-01-26 2027-01-26-RC -->";
      assert.include(body, mrk);
      assert.include(body, "Add the `example/ping` method.");
      assert.notInclude(body, "Not part of the summary");
      assert.deepStrictEqual([plan([mk(body)]), plan([mk(body, false, "closed")])], [[], []]);
      const [r0] = plan([mk(body, false)]);
      assert.isTrue(Predicate.isTagged(r0, "Update") && r0.relabel && r0.body === null);
      const fin = {
        rev: "2027-01-26",
        tag: "2027-01-26",
        rc: false,
        url: "https://example.test/final",
        publishedAt: "2027-01-26T00:00:00Z",
      };
      assert.deepStrictEqual(
        newRevisions(loaded.revisions, [...r, fin]).map((x) => [x.rev, x.rc]),
        [["2027-01-26", false]],
      );
      yield* withTempDir((d) =>
        runTrackUpstream(runOpt({ issuesFile: writeTxt(d, "issues.json", "[]") })).pipe(
          Effect.provide(Layer.mergeAll(fakeGh([]).layer, fsLayer)),
          Effect.map((res) => assert.include(res.stdout, "would create issue 'Track MCP 2027-01-26'")),
        ),
      );
      const tS = fakeGh([], { timeoutPost: true });
      yield* applyAction("o/r", create!).pipe(Effect.provide(tS.layer));
      assert.strictEqual(tS.issues.length, 1);
      assert.deepStrictEqual(tS.issues[0]!.labels, [{ name: LABEL }]);
      assert.include(tS.issues[0]!.body, mrk);
      const cS = fakeGh([], { timeoutPost: true, onPost: (i) => ({ ...i, state: "closed", labels: [] }) });
      yield* applyAction("o/r", create!).pipe(Effect.provide(cS.layer));
      assert.deepStrictEqual([cS.issues[0]!.state, cS.issues[0]!.labels], ["closed", []]);
      const uS = fakeGh([mk(body.replace("-RC -->", "-RC0 -->"))], { failLabel: true });
      const [upd] = plan(uS.issues);
      assert.isTrue(Result.isFailure(yield* Effect.result(applyAction("o/r", upd!).pipe(Effect.provide(uS.layer)))));
      assert.include(uS.issues[0]!.body, mrk);
      assert.notInclude(uS.issues[0]!.body, "-RC0 -->");
      assert.deepStrictEqual(uS.issues[0]!.labels, []);
      const [rep] = plan(uS.issues);
      yield* applyAction("o/r", rep!).pipe(Effect.provide(uS.layer));
      assert.deepStrictEqual(uS.issues[0]!.labels, [{ name: LABEL }]);
      const fill = Array.from({ length: 100 }, (_, i) => mk("x", true, "closed", 100 + i, `Old ${i}`));
      const pg = yield* runTrackUpstream(runOpt({})).pipe(
        Effect.provide(Layer.mergeAll(fakeGh([...fill, mk(body, true, "open", 201)]).layer, fsLayer)),
      );
      assert.include(pg.stdout, "no new MCP revisions");
      assert.isTrue(Result.isSuccess(yield* Effect.result(parseTrackArgs(["--help"]))));
      for (const b of [["--dry-rnu"], ["--dry-run=false"], ["--issues-file"], ["--issues-file", "--dry-run"]])
        assert.isTrue(Result.isFailure(yield* Effect.result(parseTrackArgs(b))));
    }),
  );

  it.live("times out when GitHub response body stalls", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const srv = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const s = createServer((_q, r) => void r.writeHead(200, { "Content-Type": "application/json" }).write("["));
            await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
            const a = s.address();
            return { s, url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}` };
          }),
          ({ s }) => Effect.promise(() => new Promise<void>((r) => s.close(() => r()))),
        );
        const redir = Layer.effect(
          HttpClient.HttpClient,
          Effect.map(HttpClient.HttpClient, (c) =>
            HttpClient.mapRequest(c, (q) => HttpClientRequest.setUrl(q, `${srv.url}/issues`)),
          ),
        ).pipe(Layer.provide(NodeHttpClient.layerNodeHttp));
        const res = yield* Effect.gen(function* () {
          return yield* (yield* GitHubService).request("GET", "/repos/o/r/issues");
        }).pipe(Effect.provide(GitHubService.layer(undefined, 0.1).pipe(Layer.provide(redir))), Effect.result);
        Result.match(res, {
          onSuccess: () => assert.fail("expected timeout"),
          onFailure: (e) => assert.include(formatBoundaryError(e), "timed out"),
        });
      }),
    ),
  );
});
