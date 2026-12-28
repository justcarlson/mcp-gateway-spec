import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { runChecks, words } from "../src/mcp-gateway-check/checks.mts";
import { buildInventory, isRecord } from "../src/mcp-gateway-check/model.mts";
import { RULE_LIST } from "../src/mcp-gateway-check/rules.mts";
import { FIX, TODAY, decodeJson, execCli, execJson, rulesOf, tool, withTempDir, writeJson } from "./helpers.mts";

type Case = { input: string; args: Array<string>; exit: number; rules: Array<string> };
const manifestRaw = decodeJson(readFileSync(join(FIX, "manifest.json"), "utf8"));
const cases = isRecord(manifestRaw) && Array.isArray(manifestRaw.cases) ? (manifestRaw.cases as Array<Case>) : [];
const hasRule = (doc: Record<string, unknown>, r: string) => rulesOf(doc).includes(r);
const invOf = (tools: Array<Record<string, unknown>>, ns: "auto" | "prefix" | "none" = "auto") =>
  buildInventory([["x", { tools }]], ns);
const grpOf = (slug: string, description: string, tools: Array<Record<string, unknown>>) =>
  buildInventory([["x", { group: { slug, description }, tools }]]);
const findArr = (doc: Record<string, unknown>) =>
  doc.findings as Array<{ rule: string; severity: string; message: string; tool: string }>;
const mkW = (d: string, body: string, name = "w.toml") => {
  const p = join(d, name);
  writeFileSync(p, body, "utf8");
  return p;
};
const wEntry = (rule: string, target: string, expires = "2027-01-31", reason = "r", owner = "gw") =>
  `[[waiver]]\nrule = "${rule}"\ntarget = "${target}"\nreason = "${reason}"\nowner = "${owner}"\nexpires = ${expires}\n`;

describe("FixtureManifest", () => {
  it.effect.each(cases)("case %#", (c) =>
    Effect.gen(function* () {
      const { code, doc } = yield* execJson("check", join(FIX, c.input), ...c.args);
      assert.strictEqual(code, c.exit);
      assert.deepStrictEqual(rulesOf(doc), c.rules);
    }),
  );
  it.effect.each(cases.filter((c) => c.input.startsWith("good/")))("good %#", (c) =>
    Effect.gen(function* () {
      const { doc } = yield* execJson("check", join(FIX, c.input), ...c.args);
      assert.deepStrictEqual(doc.findings, []);
      assert.strictEqual((doc.conformance as { level2: boolean }).level2, true);
    }),
  );
});

describe("Naming & Discovery & Hazards", () => {
  it.effect("checks word splitting, prefix, slug repeat, exposed length, discovery, and hazards", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(words("cmd_album_addPhotos"), ["cmd", "album", "add", "photos"]);
      assert.deepStrictEqual(words("resolve-library-id"), ["resolve", "library", "id"]);
      assert.deepStrictEqual(words("api.users.gmailUsersDraftsCreate"), [
        "api",
        "users",
        "gmail",
        "users",
        "drafts",
        "create",
      ]);
      assert.deepStrictEqual(words("HTTPRouters"), ["http", "routers"]);
      const prefixed = yield* invOf([tool("tracker_get_issue")], "prefix");
      assert.deepStrictEqual([prefixed.tools[0]?.group, prefixed.tools[0]?.name], ["tracker", "get_issue"]);
      assert.isTrue(
        runChecks(yield* grpOf("pihole", "DNS.", [tool("pi_hole_get_stats")])).some((f) => f.rule === "NAME-7"),
      );
      const longPath = yield* grpOf("docs", "Docs.", [tool("a".repeat(60))]);
      assert.strictEqual(longPath.tools[0]?.exposed, `docs_${"a".repeat(60)}`);
      assert.isTrue(runChecks(longPath).some((f) => f.rule === "NAME-5"));
      assert.deepStrictEqual(
        runChecks(yield* invOf([tool("v1_get_tweet")], "none")).map((f) => f.rule),
        ["NAME-11"],
      );
      const meta = yield* invOf(["search", "describe", "call", "execute"].map((n) => tool(n)));
      assert.strictEqual(meta.discovery, "progressive");
      assert.isFalse(runChecks(meta).some((f) => f.rule === "NAME-8"));
      const eleven = Array.from({ length: 11 }, (_, i) => tool(`get_item_${i}`));
      assert.isTrue(runChecks(yield* grpOf("big", "Big.", eleven)).some((f) => f.rule === "GRP-4"));
      const fake = `gh${"p_"}${"A1b2C3d4".repeat(5)}`;
      const sec = yield* invOf([tool("get_repo", { description: `Get a repo. Token ${fake}.` })]);
      assert.isTrue(runChecks(sec).some((f) => f.rule === "DESC-7" && f.severity === "error"));
      const priv = yield* invOf([tool("get_nas", { description: "Get NAS status from nas.home.arpa now." })]);
      assert.isTrue(runChecks(priv).some((f) => f.rule === "DESC-7"));
      yield* withTempDir((d) =>
        Effect.gen(function* () {
          const t12 = writeJson(d, "12.json", { tools: Array.from({ length: 12 }, (_, i) => tool(`get_item_${i}`)) });
          const t60 = writeJson(d, "60.json", { tools: Array.from({ length: 60 }, (_, i) => tool(`get_item_${i}`)) });
          assert.isTrue(hasRule((yield* execJson("check", t12)).doc, "DISC-1"));
          const r60 = yield* execJson("check", t60);
          assert.strictEqual(r60.code, 1);
          assert.isTrue(hasRule(r60.doc, "DISC-2"));
          assert.isFalse(hasRule((yield* execJson("check", t60, "--discovery", "progressive")).doc, "DISC-2"));
        }),
      );
    }),
  );
  it.effect.each([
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
  ] as const)("NAME-11 %s", ([name, expected]) =>
    Effect.gen(function* () {
      assert.strictEqual(
        runChecks(yield* invOf([tool(name)], "none")).some((f) => f.rule === "NAME-11"),
        expected,
      );
    }),
  );
});

describe("Waivers & Diff & Cli", () => {
  it.effect("handles waivers, globs, expiry, unused, and invalid inputs", () =>
    withTempDir((d) =>
      Effect.gen(function* () {
        const clash = join(FIX, "bad/executor-meta-clash.json");
        const good = join(FIX, "good/executor-app.json");
        const clear = yield* execJson(
          "check",
          clash,
          "--waivers",
          mkW(d, wEntry("GRP-2", "web-crawl") + wEntry("DESC-9", "web-crawl")),
          "--today",
          TODAY,
        );
        assert.strictEqual(clear.code, 0);
        const glob = yield* execJson(
          "check",
          clash,
          "--waivers",
          mkW(d, wEntry("NAME-*", "web-crawl/*")),
          "--today",
          TODAY,
        );
        assert.isFalse(rulesOf(glob.doc).some((r) => r === "NAME-7" || r === "NAME-8"));
        const exp = yield* execJson(
          "check",
          clash,
          "--waivers",
          mkW(d, wEntry("GRP-2", "web-crawl", "2026-01-01")),
          "--today",
          TODAY,
        );
        assert.strictEqual(exp.code, 1);
        assert.includeMembers(rulesOf(exp.doc), ["GRP-2", "CONF-3"]);
        const unused = yield* execJson(
          "check",
          good,
          "--waivers",
          mkW(d, wEntry("ANN-2", "nothing", "2027-01-01")),
          "--today",
          TODAY,
        );
        assert.deepStrictEqual(rulesOf(unused.doc), ["CONF-3"]);
        const head = '[[waiver]]\nrule = "GRP-2"\ntarget = "a"\nowner = "x"\n';
        for (const body of [
          `${head}expires = 2027-01-01\n`,
          `${head}reason = " "\nexpires = 2027-01-01\n`,
          `${head}reason = "r"\n`,
          `${head}reason = "r"\nexpires = 2028-01-01\n`,
          `${head}reason = "r"\nexpires = "soon"\n`,
          `${head.replace("GRP-2", "NOPE-1")}reason = "r"\nexpires = 2027-01-01\n`,
        ]) {
          const bad = yield* execCli("check", good, "--waivers", mkW(d, body), "--today", TODAY);
          assert.strictEqual(bad.exitCode, 2);
          assert.include(bad.stderr, "waiver #1");
        }
      }),
    ),
  );
  it.effect("diffs snapshots and enforces CLI contracts", () =>
    withTempDir((d) =>
      Effect.gen(function* () {
        const chg = yield* execJson(
          "diff",
          join(FIX, "diff/old.json"),
          join(FIX, "diff/new.json"),
          "--aliases",
          join(FIX, "diff/aliases.toml"),
        );
        assert.strictEqual(chg.code, 1);
        assert.isTrue(
          findArr(chg.doc).some(
            (f) => f.rule === "CHG-1" && f.message === "'tracker_list_labels' was removed with no alias",
          ),
        );
        assert.strictEqual(findArr(chg.doc).filter((f) => f.rule === "CHG-3").length, 3);
        assert.isTrue(hasRule(chg.doc, "CHG-9"));
        const noAlias = yield* execJson("diff", join(FIX, "diff/old.json"), join(FIX, "diff/new.json"));
        assert.strictEqual(findArr(noAlias.doc).filter((f) => f.rule === "CHG-1").length, 2);
        const same = yield* execJson("diff", join(FIX, "diff/old.json"), join(FIX, "diff/old.json"));
        assert.deepStrictEqual([same.code, same.doc.findings], [0, []]);
        const sync = yield* execJson(
          "diff",
          join(FIX, "diff/upstream.json"),
          join(FIX, "diff/edge.json"),
          "--mode",
          "sync",
          "--strip-prefix",
          "tracker_",
        );
        assert.strictEqual(sync.code, 1);
        assert.deepStrictEqual(
          findArr(sync.doc).map((f) => [f.rule, f.tool]),
          [["EDGE-3", "tracker_search_issues"]],
        );
        assert.strictEqual((yield* execCli("--version")).stdout.trim(), "mcp-gateway-check 0.2.0");
        assert.strictEqual((yield* execCli("check", "http://127.0.0.1:1/mcp", "--token", "x")).exitCode, 2);
        const short = yield* execCli(join(FIX, "bad/annotations.json"));
        assert.strictEqual(short.exitCode, 1);
        assert.include(short.stdout, "Level 1 FAIL");
        const missing = yield* execCli("check", "/nonexistent/tools.json");
        assert.strictEqual(missing.exitCode, 2);
        assert.include(missing.stderr, "not found");
        assert.strictEqual((yield* execCli("rules")).stdout.trim().split("\n").length, RULE_LIST.length);
        const wPath = mkW(d, wEntry("GRP-2", "*", "2027-01-01") + wEntry("DESC-9", "*", "2027-01-01"));
        assert.strictEqual(
          (yield* execCli("check", join(FIX, "bad/executor-meta-clash.json"), "--waivers", wPath, "--today", TODAY))
            .exitCode,
          0,
        );
        assert.strictEqual(
          (yield* execCli(
            "check",
            join(FIX, "bad/executor-meta-clash.json"),
            "--waivers",
            wPath,
            "--today",
            TODAY,
            "--fail-on",
            "warning",
          )).exitCode,
          1,
        );
        writeJson(d, "index.json", [{ slug: "a", name: "A", tools: 3 }]);
        writeJson(d, "a.json", {
          slug: "weather",
          routers: [{ path: "", description: "Weather." }],
          tools: [tool("get_forecast")],
        });
        const dirRes = yield* execJson("check", d);
        const dirInv = dirRes.doc.inventory as { skipped_inputs: Array<string>; namespace: string };
        assert.deepStrictEqual([dirInv.skipped_inputs, dirInv.namespace], [["index"], "path"]);
      }),
    ),
  );
});

const startServer = (opts: { stateless: boolean; sse: boolean; cache?: boolean; junk?: boolean }) =>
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
          const decoded = decodeJson(Buffer.concat(chunks).toString("utf8"));
          const body = isRecord(decoded) ? (decoded as Record<string, unknown>) : {};
          reqs.push({ headers: req.headers, body });
          const method = typeof body.method === "string" ? body.method : "";
          const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
          calls.push([method, sid]);
          if (req.headers.authorization !== "Bearer s3cret") return void res.writeHead(401).end();
          if (method === "notifications/initialized") return void res.writeHead(202).end();
          if (method === "tools/list" && !opts.stateless && sid !== "sess-1") {
            return void res.writeHead(opts.junk ? 200 : 400, { "Content-Type": "application/json" }).end("hello");
          }
          const cur = isRecord(body.params) ? body.params.cursor : undefined;
          const result =
            method === "initialize"
              ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
              : cur === "p2"
                ? pages[1]
                : pages[0];
          const payload = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
          if (method === "initialize") res.setHeader("Mcp-Session-Id", "sess-1");
          res.writeHead(200, { "Content-Type": opts.sse ? "text/event-stream" : "application/json" });
          res.end(opts.sse ? `event: message\ndata: ${payload}\n\n` : payload);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const addr = server.address();
      return { server, url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/mcp`, calls, reqs };
    }),
    ({ server }) => Effect.promise(() => new Promise<void>((r) => server.close(() => r()))),
  );

describe("Live (XState 6 + NodeHttpClient.layerNodeHttp)", () => {
  it.live("handles stateless, cache hints, user-agent precedence, fallback, SSE, and missing token", () =>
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
        const sRes = yield* execJson("check", st.url, "--token-env", "TEST_MCP_TOKEN");
        assert.strictEqual(sRes.code, 0);
        assert.strictEqual((sRes.doc.inventory as { tools: number }).tools, 2);
        assert.deepStrictEqual(
          st.calls.map((c) => c[0]),
          ["tools/list", "tools/list"],
        );
        assert.strictEqual(st.reqs[0]?.headers["mcp-method"], "tools/list");
        assert.strictEqual(st.reqs[0]?.headers["mcp-protocol-version"], "2026-07-28");
        assert.match(String(st.reqs[0]?.headers["user-agent"]), /^mcp-gateway-check\/\d+\.\d+\.\d+$/);
        const p0 = st.reqs[0]?.body.params;
        assert.isTrue(
          isRecord(p0) && isRecord(p0._meta) && p0._meta["io.modelcontextprotocol/protocolVersion"] === "2026-07-28",
        );
        yield* execJson(
          "check",
          st.url,
          "--token-env",
          "TEST_MCP_TOKEN",
          "--user-agent",
          "probe/1",
          "--header-env",
          "user-agent=TEST_UA",
        );
        assert.strictEqual(st.reqs[st.reqs.length - 1]?.headers["user-agent"], "edge-check/2");
        assert.isFalse(
          hasRule((yield* execJson("check", st.url, st.url, "--token-env", "TEST_MCP_TOKEN")).doc, "GRP-2"),
        );
        assert.strictEqual((yield* execCli("check", st.url, "--token-env", "UNSET_TOKEN_VAR_FOR_TEST")).exitCode, 2);
        const nc = yield* startServer({ stateless: true, sse: false, cache: false });
        assert.deepStrictEqual(rulesOf((yield* execJson("check", nc.url, "--token-env", "TEST_MCP_TOKEN")).doc), [
          "CHG-11",
        ]);
        const old = yield* execJson("check", nc.url, "--token-env", "TEST_MCP_TOKEN", "--mcp-revision", "2025-11-25");
        assert.strictEqual(old.code, 0);
        assert.include(old.doc.skipped_rules as Array<string>, "CHG-11");
        const sse = yield* startServer({ stateless: false, sse: true });
        const fb = yield* execJson("check", sse.url, "--token-env", "TEST_MCP_TOKEN");
        assert.strictEqual(fb.code, 0);
        assert.deepStrictEqual(
          sse.calls.map((c) => c[0]),
          ["tools/list", "initialize", "notifications/initialized", "tools/list", "tools/list"],
        );
        assert.strictEqual(sse.calls[sse.calls.length - 1]?.[1], "sess-1");
        const junk = yield* startServer({ stateless: false, sse: false, junk: true });
        const jk = yield* execJson("check", junk.url, "--token-env", "TEST_MCP_TOKEN");
        assert.strictEqual((jk.doc.inventory as { live: Array<{ mode: string }> }).live[0]?.mode, "session");
        assert.include(
          junk.calls.map((c) => c[0]),
          "initialize",
        );
        const dir = yield* startServer({ stateless: false, sse: false });
        assert.strictEqual(
          (yield* execJson("check", dir.url, "--token-env", "TEST_MCP_TOKEN", "--mcp-revision", "2025-11-25")).code,
          0,
        );
        assert.deepStrictEqual(
          dir.calls.map((c) => c[0]),
          ["initialize", "notifications/initialized", "tools/list", "tools/list"],
        );
      }),
    ),
  );
});
