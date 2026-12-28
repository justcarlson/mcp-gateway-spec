import { NodeHttpClient } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { runChecks, words } from "../src/mcp-gateway-check/checks.mts";
import { formatBoundaryError } from "../src/mcp-gateway-check/errors.mts";
import { fetchTools } from "../src/mcp-gateway-check/live.mts";
import { buildInventory, isRecord } from "../src/mcp-gateway-check/model.mts";
import { RULE_LIST } from "../src/mcp-gateway-check/rules.mts";
import {
  FIX,
  TODAY,
  decodeJson,
  execCli,
  execJson,
  findArr,
  rulesOf,
  tool,
  withTempDir,
  writeJson,
  writeTxt,
} from "./helpers.mts";

type Case = { input: string; args: Array<string>; exit: number; rules: Array<string> };
const rawM = decodeJson(readFileSync(join(FIX, "manifest.json"), "utf8"));
const cases = isRecord(rawM) && Array.isArray(rawM.cases) ? (rawM.cases as Array<Case>) : [];
const invOf = (t: Array<Record<string, unknown>>, ns: "auto" | "prefix" | "none" = "auto") =>
  buildInventory([["x", { tools: t }]], ns);
const grpOf = (slug: string, description: string, t: Array<Record<string, unknown>>) =>
  buildInventory([["x", { group: { slug, description }, tools: t }]]);
const wE = (rule: string, target: string, exp = "2027-01-31", r = "r", o = "gw") =>
  `[[waiver]]\nrule = "${rule}"\ntarget = "${target}"\nreason = "${r}"\nowner = "${o}"\nexpires = ${exp}\n`;
const T = ["--token-env", "TEST_MCP_TOKEN"] as const;

describe("FixtureManifest", () => {
  it.effect.each(cases)("case %#", (c) =>
    execJson("check", join(FIX, c.input), ...c.args).pipe(
      Effect.map((r) => assert.deepStrictEqual([r.code, rulesOf(r.doc)], [c.exit, c.rules])),
    ),
  );
  it.effect.each(cases.filter((c) => c.input.startsWith("good/")))("good %#", (c) =>
    execJson("check", join(FIX, c.input), ...c.args).pipe(
      Effect.map((r) =>
        assert.deepStrictEqual([r.doc.findings, (r.doc.conformance as { level2: boolean }).level2], [[], true]),
      ),
    ),
  );
});

describe("Naming, Discovery, Waivers, Diff & CLI", () => {
  it.effect("checks naming, discovery, hazards, and NAME-11", () =>
    Effect.gen(function* () {
      const wp: ReadonlyArray<readonly [string, Array<string>]> = [
        ["cmd_album_addPhotos", ["cmd", "album", "add", "photos"]],
        ["resolve-library-id", ["resolve", "library", "id"]],
        ["api.users.gmailUsersDraftsCreate", ["api", "users", "gmail", "users", "drafts", "create"]],
        ["HTTPRouters", ["http", "routers"]],
      ];
      for (const [i, e] of wp) assert.deepStrictEqual(words(i), e);
      const px = yield* invOf([tool("tracker_get_issue")], "prefix");
      assert.deepStrictEqual([px.tools[0]?.group, px.tools[0]?.name], ["tracker", "get_issue"]);
      assert.isTrue(
        runChecks(yield* grpOf("pihole", "DNS.", [tool("pi_hole_get_stats")])).some((f) => f.rule === "NAME-7"),
      );
      const lp = yield* grpOf("docs", "Docs.", [tool("a".repeat(60))]);
      assert.isTrue(
        lp.tools[0]?.exposed === `docs_${"a".repeat(60)}` && runChecks(lp).some((f) => f.rule === "NAME-5"),
      );
      const meta = yield* invOf(["search", "describe", "call", "execute"].map((n) => tool(n)));
      assert.deepStrictEqual(
        [meta.discovery, runChecks(meta).some((f) => f.rule === "NAME-8")],
        ["progressive", false],
      );
      const g11 = yield* grpOf(
        "big",
        "Big.",
        Array.from({ length: 11 }, (_, i) => tool(`get_item_${i}`)),
      );
      assert.isTrue(runChecks(g11).some((f) => f.rule === "GRP-4"));
      const sec = yield* invOf([
        tool("get_repo", { description: `Get a repo. Token ${`gh${"p_"}${"A1b2C3d4".repeat(5)}`}.` }),
      ]);
      assert.isTrue(runChecks(sec).some((f) => f.rule === "DESC-7" && f.severity === "error"));
      const priv = yield* invOf([tool("get_nas", { description: "Get NAS status from nas.home.arpa now." })]);
      assert.isTrue(runChecks(priv).some((f) => f.rule === "DESC-7"));
      const vc: ReadonlyArray<readonly [string, boolean]> = [
        ["v1_twitter_tweet", true],
        ["v2beta_get_user", true],
        ["v1alpha2_list_items", true],
        ["api.v1.list_users", true],
        ["v3GetUser", true],
        ["get_v1_config", false],
        ["vault_get_secret", false],
        ["v_get_item", false],
        ["verify_token", false],
        ["get_issue", false],
      ];
      for (const [n, e] of vc)
        assert.strictEqual(
          runChecks(yield* invOf([tool(n)], "none")).some((f) => f.rule === "NAME-11"),
          e,
        );
      yield* withTempDir((d) =>
        Effect.gen(function* () {
          const t12 = writeJson(d, "12.json", { tools: Array.from({ length: 12 }, (_, i) => tool(`get_item_${i}`)) });
          const t60 = writeJson(d, "60.json", { tools: Array.from({ length: 60 }, (_, i) => tool(`get_item_${i}`)) });
          assert.include(rulesOf((yield* execJson("check", t12)).doc), "DISC-1");
          const r60 = yield* execJson("check", t60);
          assert.deepStrictEqual([r60.code, rulesOf(r60.doc).includes("DISC-2")], [1, true]);
          assert.notInclude(rulesOf((yield* execJson("check", t60, "--discovery", "progressive")).doc), "DISC-2");
        }),
      );
    }),
  );

  it.effect("handles waivers, diff, and CLI contracts", () =>
    withTempDir((d) =>
      Effect.gen(function* () {
        const clash = join(FIX, "bad/executor-meta-clash.json");
        const good = join(FIX, "good/executor-app.json");
        const w = (b: string) => writeTxt(d, "w.toml", b);
        const cj = (p: string, b: string) => execJson("check", p, "--waivers", w(b), "--today", TODAY);
        assert.strictEqual((yield* cj(clash, wE("GRP-2", "web-crawl") + wE("DESC-9", "web-crawl"))).code, 0);
        assert.isFalse(
          rulesOf((yield* cj(clash, wE("NAME-*", "web-crawl/*"))).doc).some((r) => r === "NAME-7" || r === "NAME-8"),
        );
        const exp = yield* cj(clash, wE("GRP-2", "web-crawl", "2026-01-01"));
        assert.strictEqual(exp.code, 1);
        assert.includeMembers(rulesOf(exp.doc), ["GRP-2", "CONF-3"]);
        assert.deepStrictEqual(rulesOf((yield* cj(good, wE("ANN-2", "nothing", "2027-01-01"))).doc), ["CONF-3"]);
        const h = '[[waiver]]\nrule = "GRP-2"\ntarget = "a"\nowner = "x"\n';
        for (const b of [
          `${h}expires = 2027-01-01\n`,
          `${h}reason = " "\nexpires = 2027-01-01\n`,
          `${h}reason = "r"\n`,
          `${h}reason = "r"\nexpires = 2028-01-01\n`,
          `${h}reason = "r"\nexpires = "soon"\n`,
          `${h.replace("GRP-2", "NOPE-1")}reason = "r"\nexpires = 2027-01-01\n`,
        ]) {
          const bad = yield* execCli("check", good, "--waivers", w(b), "--today", TODAY);
          assert.deepStrictEqual([bad.exitCode, bad.stderr.includes("waiver #1")], [2, true]);
        }
        const df = (...a: Array<string>) => execJson("diff", ...a);
        const [oldF, newF] = [join(FIX, "diff/old.json"), join(FIX, "diff/new.json")];
        const chg = yield* df(oldF, newF, "--aliases", join(FIX, "diff/aliases.toml"));
        assert.strictEqual(chg.code, 1);
        assert.strictEqual(findArr(chg.doc).filter((f) => f.rule === "CHG-3").length, 3);
        assert.include(rulesOf(chg.doc), "CHG-9");
        assert.isTrue(
          findArr(chg.doc).some(
            (f) => f.rule === "CHG-1" && f.message === "'tracker_list_labels' was removed with no alias",
          ),
        );
        assert.strictEqual(findArr((yield* df(oldF, newF)).doc).filter((f) => f.rule === "CHG-1").length, 2);
        const same = yield* df(oldF, oldF);
        assert.deepStrictEqual([same.code, same.doc.findings], [0, []]);
        const sync = yield* df(
          join(FIX, "diff/upstream.json"),
          join(FIX, "diff/edge.json"),
          "--mode",
          "sync",
          "--strip-prefix",
          "tracker_",
        );
        assert.deepStrictEqual(
          [sync.code, findArr(sync.doc).map((f) => [f.rule, f.tool])],
          [1, [["EDGE-3", "tracker_search_issues"]]],
        );
        const wp = w(wE("GRP-2", "*", "2027-01-01") + wE("DESC-9", "*", "2027-01-01"));
        assert.strictEqual((yield* execCli("--version")).stdout.trim(), "mcp-gateway-check 0.2.0");
        assert.strictEqual((yield* execCli("check", "http://127.0.0.1:1/mcp", "--token", "x")).exitCode, 2);
        const sh = yield* execCli(join(FIX, "bad/annotations.json"));
        assert.deepStrictEqual([sh.exitCode, sh.stdout.includes("Level 1 FAIL")], [1, true]);
        const ms = yield* execCli("check", "/nonexistent/tools.json");
        assert.deepStrictEqual([ms.exitCode, ms.stderr.includes("not found")], [2, true]);
        assert.strictEqual((yield* execCli("rules")).stdout.trim().split("\n").length, RULE_LIST.length);
        assert.strictEqual((yield* execCli("check", clash, "--waivers", wp, "--today", TODAY)).exitCode, 0);
        assert.strictEqual(
          (yield* execCli("check", clash, "--waivers", wp, "--today", TODAY, "--fail-on", "warning")).exitCode,
          1,
        );
        writeJson(d, "index.json", [{ slug: "a", name: "A", tools: 3 }]);
        writeJson(d, "a.json", {
          slug: "weather",
          routers: [{ path: "", description: "Weather." }],
          tools: [tool("get_forecast")],
        });
        const inv = (yield* execJson("check", d)).doc.inventory as { skipped_inputs: Array<string>; namespace: string };
        assert.deepStrictEqual([inv.skipped_inputs, inv.namespace], [["index"], "path"]);
      }),
    ),
  );
});

const startServer = (opts: {
  stateless: boolean;
  sse: boolean;
  cache?: boolean;
  junk?: boolean;
  custom?: Record<string, unknown>;
  stall?: boolean;
}) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const calls: Array<readonly [string, string | undefined]> = [];
      const reqs: Array<{ headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];
      const raw = [{ tools: [tool("get_a")], nextCursor: "p2" }, { tools: [tool("get_b")] }];
      const pages = opts.cache === false ? raw : raw.map((p) => ({ ...p, ttlMs: 60000, cacheScope: "private" }));
      const server = createServer((req, res) => {
        const chunks: Array<Buffer> = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (opts.stall) return void res.writeHead(200, { "Content-Type": "application/json" }).write("{");
          const dec = decodeJson(Buffer.concat(chunks).toString("utf8"));
          const body = isRecord(dec) ? (dec as Record<string, unknown>) : {};
          reqs.push({ headers: req.headers, body });
          const method = typeof body.method === "string" ? body.method : "";
          const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
          calls.push([method, sid]);
          if (req.headers.authorization !== "Bearer s3cret") return void res.writeHead(401).end();
          if (method === "notifications/initialized") return void res.writeHead(202).end();
          if (method === "tools/list" && !opts.stateless && sid !== "sess-1")
            return void res.writeHead(opts.junk ? 200 : 400, { "Content-Type": "application/json" }).end("hello");
          const cur = isRecord(body.params) ? body.params.cursor : undefined;
          const result =
            method === "initialize"
              ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
              : (opts.custom ?? (cur === "p2" ? pages[1] : pages[0]));
          const p = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
          if (method === "initialize") res.setHeader("Mcp-Session-Id", "sess-1");
          res
            .writeHead(200, { "Content-Type": opts.sse ? "text/event-stream" : "application/json" })
            .end(opts.sse ? `event: message\ndata: ${p}\n\n` : p);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const a = server.address();
      return { server, url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}/mcp`, calls, reqs };
    }),
    ({ server }) => Effect.promise(() => new Promise<void>((r) => server.close(() => r()))),
  );

describe("Live (XState 6 + NodeHttpClient.layerNodeHttp)", () => {
  it.live("handles stateless, cache hints, UA precedence, fallback, SSE, validation, and body timeout", () =>
    Effect.scoped(
      Effect.gen(function* () {
        process.env.TEST_MCP_TOKEN = "s3cret";
        process.env.TEST_UA = "edge-check/2";
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            delete process.env.TEST_MCP_TOKEN;
            delete process.env.TEST_UA;
          }),
        );
        const st = yield* startServer({ stateless: true, sse: false });
        const sR = yield* execJson("check", st.url, ...T);
        assert.deepStrictEqual(
          [sR.code, (sR.doc.inventory as { tools: number }).tools, st.calls.map((c) => c[0])],
          [0, 2, ["tools/list", "tools/list"]],
        );
        assert.deepStrictEqual(
          [st.reqs[0]?.headers["mcp-method"], st.reqs[0]?.headers["mcp-protocol-version"]],
          ["tools/list", "2026-07-28"],
        );
        assert.match(String(st.reqs[0]?.headers["user-agent"]), /^mcp-gateway-check\/\d+\.\d+\.\d+$/);
        const p0 = st.reqs[0]?.body.params;
        assert.isTrue(
          isRecord(p0) && isRecord(p0._meta) && p0._meta["io.modelcontextprotocol/protocolVersion"] === "2026-07-28",
        );
        yield* execJson("check", st.url, ...T, "--user-agent", "probe/1", "--header-env", "user-agent=TEST_UA");
        assert.strictEqual(st.reqs[st.reqs.length - 1]?.headers["user-agent"], "edge-check/2");
        assert.notInclude(rulesOf((yield* execJson("check", st.url, st.url, ...T)).doc), "GRP-2");
        assert.strictEqual((yield* execCli("check", st.url, "--token-env", "UNSET_TOKEN_VAR_FOR_TEST")).exitCode, 2);
        const nc = yield* startServer({ stateless: true, sse: false, cache: false });
        const nR = yield* execJson("check", nc.url, ...T);
        assert.deepStrictEqual(
          [rulesOf(nR.doc), (nR.doc.inventory as { live: Array<{ cache: unknown }> }).live[0]?.cache],
          [["CHG-11"], { ttlMs: null, cacheScope: null }],
        );
        const old = yield* execJson("check", nc.url, ...T, "--mcp-revision", "2025-11-25");
        assert.deepStrictEqual([old.code, (old.doc.skipped_rules as Array<string>).includes("CHG-11")], [0, true]);
        for (const custom of [{ tools: [null] }, { tools: [tool("get_a")], nextCursor: 123 }]) {
          const srv = yield* startServer({ stateless: true, sse: false, custom });
          assert.strictEqual((yield* execCli("check", srv.url, ...T)).exitCode, 2);
        }
        const stl = yield* startServer({ stateless: true, sse: false, stall: true });
        const sr = yield* fetchTools(stl.url, { tokenEnv: "TEST_MCP_TOKEN", timeoutSec: 0.1 }).pipe(
          Effect.provide(NodeHttpClient.layerNodeHttp),
          Effect.result,
        );
        Result.match(sr, {
          onSuccess: () => assert.fail("expected timeout"),
          onFailure: (e) => assert.include(formatBoundaryError(e), "timed out"),
        });
        const sse = yield* startServer({ stateless: false, sse: true });
        assert.deepStrictEqual(
          [
            (yield* execJson("check", sse.url, ...T)).code,
            sse.calls.map((c) => c[0]),
            sse.calls[sse.calls.length - 1]?.[1],
          ],
          [0, ["tools/list", "initialize", "notifications/initialized", "tools/list", "tools/list"], "sess-1"],
        );
        const jk = yield* startServer({ stateless: false, sse: false, junk: true });
        assert.strictEqual(
          ((yield* execJson("check", jk.url, ...T)).doc.inventory as { live: Array<{ mode: string }> }).live[0]?.mode,
          "session",
        );
        assert.include(
          jk.calls.map((c) => c[0]),
          "initialize",
        );
        const dr = yield* startServer({ stateless: false, sse: false });
        assert.deepStrictEqual(
          [(yield* execJson("check", dr.url, ...T, "--mcp-revision", "2025-11-25")).code, dr.calls.map((c) => c[0])],
          [0, ["initialize", "notifications/initialized", "tools/list", "tools/list"]],
        );
      }),
    ),
  );
});
