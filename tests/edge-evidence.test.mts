import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runChecks } from "../src/mcp-gateway-check/checks.mts";
import { schemaBreaks } from "../src/mcp-gateway-check/diff.mts";
import { buildInventory, isMetaTool, toolApproval, toolKind } from "../src/mcp-gateway-check/model.mts";
import { fnmatchCase } from "../src/mcp-gateway-check/waivers.mts";
import { FIX, TODAY, execCli, execJson, findArr, rulesOf, tool, withTempDir, writeJson, writeTxt } from "./helpers.mts";

const BOTH = { readOnlyHint: true, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const WR = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const app = (tools: Array<Record<string, unknown>>, instructions?: string) => ({
  slug: "home",
  name: "Home",
  source: "authored",
  routers: [{ path: "", title: "Home", description: "Smart home device state and control." }],
  tools,
  ...(instructions !== undefined ? { instructions } : {}),
});
const ct = (n: string, ex: Record<string, unknown>, ins?: string) =>
  withTempDir((d) => execJson("check", writeJson(d, "h.json", app([tool(n, ex)], ins))));
const byRule = (doc: Record<string, unknown>, r: string) => findArr(doc).filter((x) => x.rule === r);
const wDoc = (items: ReadonlyArray<readonly [string, string]>) =>
  items
    .map(([r, t]) => `[[waiver]]\nrule = "${r}"\ntarget = "${t}"\nreason = "r"\nowner = "o"\nexpires = 2026-12-01\n`)
    .join("");

describe("EdgeCases & EvidenceRegressions", () => {
  it.effect("checks schema breaks, grouping, flat execute, cross-ns diff, waivers, and R1 regressions", () =>
    withTempDir((d) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          schemaBreaks(
            { type: "object", properties: { q: {} } },
            { type: "object", properties: { q: { type: "integer" } } },
          ),
          ["input.q: new type restriction ['integer']"],
        );
        const ds = { type: "object", properties: { definitions: { type: "string", description: "Words." } } };
        assert.isFalse(
          runChecks(yield* buildInventory([["t", { tools: [tool("get_word", { inputSchema: ds })] }]])).some(
            (f) => f.rule === "SCHEMA-5",
          ),
        );
        const same = yield* buildInventory([
          ["n0", { group: { slug: "notes", description: "N." }, tools: [tool("get_n0")] }],
          ["n1", { group: { slug: "notes", description: "N." }, tools: [tool("get_n1")] }],
        ]);
        const flat = yield* buildInventory([["t", { tools: [tool("execute"), tool("get_a")] }]]);
        assert.deepStrictEqual(
          [same.groups.get("notes")?.tools.length, flat.discovery, isMetaTool(flat, flat.tools[0]!)],
          [2, "flat", false],
        );
        for (const s of ["a", "b"]) {
          mkdirSync(join(d, s));
          writeJson(join(d, s), "tools.json", { tools: [tool(`get_${s}`)] });
        }
        assert.strictEqual(
          ((yield* execJson("check", d, "--namespace", "file")).doc.inventory as { groups: number }).groups,
          2,
        );
        const od = join(d, "old");
        mkdirSync(od);
        writeJson(od, "notes.json", { group: { slug: "notes" }, tools: [tool("get_note")] });
        const df = yield* execJson("diff", od, writeJson(d, "new.json", { tools: [tool("notes_get_note")] }));
        assert.deepStrictEqual([df.code, rulesOf(df.doc).includes("CHG-1")], [0, false]);
        const w1 = writeTxt(d, "w1.toml", wDoc([["CHG-11", "*"]]));
        const rv = yield* execJson(
          "check",
          join(FIX, "good/executor-app.json"),
          "--waivers",
          w1,
          "--today",
          TODAY,
          "--mcp-revision",
          "2025-11-25",
        );
        assert.deepStrictEqual([rv.code, rulesOf(rv.doc).includes("CONF-3")], [0, false]);
        const w2 = writeTxt(
          d,
          "w2.toml",
          '[[waiver]]\nrule = "NAME-1"\ntarget = "*"\nreason = 5\nowner = "o"\nexpires = 2026-12-01\n',
        );
        const br = yield* execCli("check", join(FIX, "good/executor-app.json"), "--waivers", w2, "--today", TODAY);
        assert.deepStrictEqual([br.exitCode, br.stderr.includes("reason must be a string")], [2, true]);
        const k = yield* buildInventory([["home", app([tool("set_light", { readOnly: false, annotations: WR })])]]);
        assert.strictEqual(toolKind(k.tools[0]!), "mutation");
        assert.strictEqual(toolApproval(k.tools[0]!), null);
        const mut = yield* ct("set_light", { readOnly: false, approval: "none", annotations: WR });
        assert.strictEqual(mut.code, 1);
        assert.isTrue(byRule(mut.doc, "ANN-4").some((f) => f.severity === "error"));
        const miss = yield* ct("set_light", { readOnly: false, annotations: WR }, "Use it.");
        assert.notInclude(rulesOf(miss.doc), "ANN-4");
        assert.deepStrictEqual((miss.doc.not_checked as Array<{ rules: Array<string> }>)[0]?.rules, ["ANN-4"]);
        const uc = byRule((yield* ct("get_x", { approval: "none", annotations: {} })).doc, "ANN-4");
        assert.strictEqual(uc[0]?.message, "runs without approval but nothing classifies it as a read");
        const ro = "Read-only view of the light state, with its ID, name, and brightness fields.";
        const cl = byRule(
          (yield* ct("get_light", { readOnly: false, description: ro, annotations: {} })).doc,
          "DESC-8",
        );
        assert.include(cl[0]?.message ?? "", "classes it as a mutation");
        const ann = (doc: Record<string, unknown>) =>
          findArr(doc)
            .filter((f) => f.rule.startsWith("ANN"))
            .map((f) => `${f.rule}:${f.severity}`);
        const rOk = yield* ct("get_live_context", {
          readOnly: true,
          approval: "none",
          annotations: BOTH,
          kindConfirmed: true,
        });
        assert.deepStrictEqual([rOk.code, ann(rOk.doc)], [0, ["ANN-2:info"]]);
        const rWn = yield* ct("get_records", {
          readOnly: true,
          kindConfirmed: true,
          approval: "none",
          annotations: { ...WR, destructiveHint: true },
        });
        assert.deepStrictEqual(ann(rWn.doc), ["ANN-2:warning"]);
        const un = yield* ct("get_live_context", { readOnly: true, approval: "none", annotations: BOTH });
        assert.strictEqual(un.code, 1);
        assert.includeMembers(rulesOf(un.doc), ["ANN-2", "ANN-4"]);
        assert.deepStrictEqual(
          (yield* ct("get_state", { readOnly: true, kindConfirmed: true }, "Use it.")).doc.not_checked,
          [],
        );
        assert.deepStrictEqual((yield* ct("get_state", { approval: "none" })).doc.not_checked, [
          { rules: ["DESC-11", "DESC-12"], count: 1, of: "groups", reason: "no instruction text" },
        ]);
        assert.deepStrictEqual(
          (yield* ct("get_state", { approval: "none" }, "Call get_state first.")).doc.not_checked,
          [],
        );
        const pTools = ["gateway_search", "gateway_describe", "gateway_call", "adapters_search", "adapters_get_status"];
        const pass = yield* buildInventory([["portal", { tools: pTools.map((n) => tool(n)) }]], "prefix");
        const sgl = yield* buildInventory([["portal", { tools: [tool("jira_search"), tool("get_x")] }]], "prefix");
        assert.deepStrictEqual(
          runChecks(pass)
            .filter((f) => f.rule === "NAME-8")
            .map((f) => `${f.group}/${f.tool}`),
          ["adapters/search"],
        );
        assert.deepStrictEqual(
          runChecks(sgl)
            .filter((f) => f.rule === "NAME-8")
            .map((f) => f.group),
          ["jira"],
        );
        const up = writeJson(d, "up.json", { tools: [tool("get_a")] });
        const ws = writeTxt(
          d,
          "ws.toml",
          wDoc([
            ["NAME-4", "*"],
            ["EDGE-3", "nothing"],
          ]),
        );
        const wc = writeTxt(
          d,
          "wc.toml",
          wDoc([
            ["EDGE-1", "*"],
            ["CHG-11", "*"],
          ]),
        );
        assert.strictEqual(
          byRule((yield* execJson("diff", up, up, "--mode", "sync", "--waivers", ws, "--today", TODAY)).doc, "CONF-3")
            .length,
          1,
        );
        assert.notInclude(rulesOf((yield* execJson("check", up, "--waivers", wc, "--today", TODAY)).doc), "CONF-3");
        const kd = yield* execJson(
          "diff",
          writeJson(d, "o.json", { tools: [tool("get_a", { readOnly: false })] }),
          writeJson(d, "n.json", { tools: [tool("get_a", { readOnly: true })] }),
        );
        assert.isTrue(findArr(kd.doc).some((f) => f.message === "kind changed from mutation to query"));
        const pt = yield* execJson(
          "diff",
          writeJson(d, "p1.json", { tools: [tool("constructor"), tool("toString")] }),
          writeJson(d, "p2.json", { tools: [tool("get_other")] }),
        );
        assert.strictEqual(byRule(pt.doc, "CHG-1").length, 2);
        const bi = (n: string, v: string) =>
          writeTxt(
            d,
            n,
            `{"tools":[{"name":"get_x","inputSchema":{"type":"object","properties":{"id":{"enum":[${v}],"description":"Id."}}}}]}`,
          );
        const [b1, b2] = [bi("b1.json", "9007199254740992"), bi("b2.json", "9007199254740993")];
        assert.include(rulesOf((yield* execJson("diff", b1, b2)).doc), "CHG-3");
        assert.include(rulesOf((yield* execJson("diff", b1, b2, "--mode", "sync")).doc), "EDGE-3");
        assert.notInclude(rulesOf((yield* ct("get_e", { description: `${"a".repeat(4095)}😀` })).doc), "DESC-3");
        assert.deepStrictEqual(
          [
            fnmatchCase("GRP-b", "GRP-[!a]"),
            fnmatchCase("GRP-^", "GRP-[^a]"),
            fnmatchCase("GRP-b", "GRP-[^a]"),
            fnmatchCase("GRP-8", "GRP-[8-1]"),
            fnmatchCase("GRP-]", "GRP-[]a]"),
            fnmatchCase("a\nb", "a*b"),
          ],
          [true, true, false, false, true, true],
        );
        assert.strictEqual((yield* execCli()).exitCode, 2);
        assert.strictEqual((yield* execCli("check", up, "--user-agent", "--all")).exitCode, 2);
        assert.strictEqual((yield* execCli("check", up, "--all=false")).exitCode, 2);
        for (const s of ["check", "diff", "rules"])
          assert.include((yield* execCli(s, "--help")).stdout, `usage: mcp-gateway-check ${s}`);
      }),
    ),
  );
});
