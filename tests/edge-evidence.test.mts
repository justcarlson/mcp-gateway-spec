import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runChecks } from "../src/mcp-gateway-check/checks.mts";
import { schemaBreaks } from "../src/mcp-gateway-check/diff.mts";
import { buildInventory, isMetaTool, toolApproval, toolKind } from "../src/mcp-gateway-check/model.mts";
import { FIX, TODAY, execCli, execJson, rulesOf, tool, withTempDir, writeJson } from "./helpers.mts";

const BOTH = { readOnlyHint: true, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const findArr = (doc: Record<string, unknown>) =>
  doc.findings as Array<{ rule: string; severity: string; message: string }>;
const app = (tools: Array<Record<string, unknown>>, instructions?: string) => ({
  slug: "home",
  name: "Home",
  source: "authored",
  routers: [{ path: "", title: "Home", description: "Smart home device state and control." }],
  tools,
  ...(instructions !== undefined ? { instructions } : {}),
});
const checkApp = (doc: Record<string, unknown>, ...extra: Array<string>) =>
  withTempDir((d) => execJson("check", writeJson(d, "home.json", doc), ...extra));

describe("EdgeCases & EvidenceRegressions", () => {
  it.effect("schema breaks, grouping, flat execute, cross-namespace diff, and waiver rules", () =>
    withTempDir((d) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          schemaBreaks(
            { type: "object", properties: { q: {} } },
            { type: "object", properties: { q: { type: "integer" } } },
          ),
          ["input.q: new type restriction ['integer']"],
        );
        const defsSchema = { type: "object", properties: { definitions: { type: "string", description: "Words." } } };
        assert.isFalse(
          runChecks(yield* buildInventory([["t", { tools: [tool("get_word", { inputSchema: defsSchema })] }]])).some(
            (f) => f.rule === "SCHEMA-5",
          ),
        );
        const sameSlug = yield* buildInventory([
          ["n0", { group: { slug: "notes", description: "Notes." }, tools: [tool("get_n0")] }],
          ["n1", { group: { slug: "notes", description: "Notes." }, tools: [tool("get_n1")] }],
        ]);
        assert.strictEqual(sameSlug.groups.get("notes")?.tools.length, 2);
        const flatExec = yield* buildInventory([["t", { tools: [tool("execute"), tool("get_a")] }]]);
        assert.strictEqual(flatExec.discovery, "flat");
        assert.isFalse(isMetaTool(flatExec, flatExec.tools[0]!));
        for (const sub of ["a", "b"]) {
          mkdirSync(join(d, sub));
          writeJson(join(d, sub), "tools.json", { tools: [tool(`get_${sub}`)] });
        }
        assert.strictEqual(
          ((yield* execJson("check", d, "--namespace", "file")).doc.inventory as { groups: number }).groups,
          2,
        );
        const oldDir = join(d, "old");
        mkdirSync(oldDir);
        writeJson(oldDir, "notes.json", { group: { slug: "notes" }, tools: [tool("get_note")] });
        const diff = yield* execJson("diff", oldDir, writeJson(d, "new.json", { tools: [tool("notes_get_note")] }));
        assert.strictEqual(diff.code, 0);
        assert.isFalse(rulesOf(diff.doc).includes("CHG-1"));
        const wRev = join(d, "w1.toml");
        writeFileSync(
          wRev,
          '[[waiver]]\nrule = "CHG-11"\ntarget = "*"\nreason = "r"\nowner = "o"\nexpires = 2026-12-01\n',
        );
        const revRes = yield* execJson(
          "check",
          join(FIX, "good/executor-app.json"),
          "--waivers",
          wRev,
          "--today",
          TODAY,
          "--mcp-revision",
          "2025-11-25",
        );
        assert.strictEqual(revRes.code, 0);
        assert.isFalse(rulesOf(revRes.doc).includes("CONF-3"));
        const wBad = join(d, "w2.toml");
        writeFileSync(
          wBad,
          '[[waiver]]\nrule = "NAME-1"\ntarget = "*"\nreason = 5\nowner = "o"\nexpires = 2026-12-01\n',
        );
        const badRes = yield* execCli(
          "check",
          join(FIX, "good/executor-app.json"),
          "--waivers",
          wBad,
          "--today",
          TODAY,
        );
        assert.strictEqual(badRes.exitCode, 2);
        assert.include(badRes.stderr, "reason must be a string");
      }),
    ),
  );

  it.effect("approval, reviewed kind, instructions, portal edge, diff waivers, and kind change", () =>
    Effect.gen(function* () {
      const kindInv = yield* buildInventory([
        ["home", app([tool("set_light", { readOnly: false, annotations: WRITE })])],
      ]);
      assert.deepStrictEqual([toolKind(kindInv.tools[0]!), toolApproval(kindInv.tools[0]!)], ["mutation", null]);
      const mut = yield* checkApp(app([tool("set_light", { readOnly: false, approval: "none", annotations: WRITE })]));
      assert.strictEqual(mut.code, 1);
      assert.isTrue(findArr(mut.doc).some((f) => f.rule === "ANN-4" && f.severity === "error"));
      const miss = yield* checkApp(app([tool("set_light", { readOnly: false, annotations: WRITE })], "Use it."));
      assert.isFalse(rulesOf(miss.doc).includes("ANN-4"));
      assert.deepStrictEqual((miss.doc.not_checked as Array<{ rules: Array<string> }>)[0]?.rules, ["ANN-4"]);
      const unclass = yield* checkApp(app([tool("get_x", { approval: "none", annotations: {} })]));
      assert.deepStrictEqual(
        findArr(unclass.doc)
          .filter((f) => f.rule === "ANN-4")
          .map((f) => f.message),
        ["runs without approval but nothing classifies it as a read"],
      );
      const roDesc = "Read-only view of the light state, with its ID, name, and brightness fields.";
      const claim = yield* checkApp(
        app([tool("get_light", { readOnly: false, description: roDesc, annotations: {} })]),
      );
      assert.isTrue(
        findArr(claim.doc).some((f) => f.rule === "DESC-8" && f.message.includes("classes it as a mutation")),
      );
      const revOk = yield* checkApp(
        app([tool("get_live_context", { readOnly: true, approval: "none", annotations: BOTH, kindConfirmed: true })]),
      );
      assert.strictEqual(revOk.code, 0);
      assert.deepStrictEqual(
        findArr(revOk.doc)
          .filter((f) => f.rule.startsWith("ANN"))
          .map((f) => [f.rule, f.severity]),
        [["ANN-2", "info"]],
      );
      const revWarn = yield* checkApp(
        app([
          tool("get_records", {
            readOnly: true,
            kindConfirmed: true,
            approval: "none",
            annotations: { ...WRITE, destructiveHint: true },
          }),
        ]),
      );
      assert.deepStrictEqual(
        findArr(revWarn.doc)
          .filter((f) => f.rule.startsWith("ANN"))
          .map((f) => [f.rule, f.severity]),
        [["ANN-2", "warning"]],
      );
      assert.deepStrictEqual(
        (yield* checkApp(app([tool("get_state", { readOnly: true, kindConfirmed: true })], "Use it."))).doc.not_checked,
        [],
      );
      const unrev = yield* checkApp(
        app([tool("get_live_context", { readOnly: true, approval: "none", annotations: BOTH })]),
      );
      assert.strictEqual(unrev.code, 1);
      assert.includeMembers(rulesOf(unrev.doc), ["ANN-2", "ANN-4"]);
      assert.deepStrictEqual((yield* checkApp(app([tool("get_state", { approval: "none" })]))).doc.not_checked, [
        { rules: ["DESC-11", "DESC-12"], count: 1, of: "groups", reason: "no instruction text" },
      ]);
      assert.deepStrictEqual(
        (yield* checkApp(app([tool("get_state", { approval: "none" })], "Call get_state first."))).doc.not_checked,
        [],
      );
      const pass = yield* buildInventory(
        [
          [
            "portal",
            {
              tools: [
                "gateway_search",
                "gateway_describe",
                "gateway_call",
                "adapters_search",
                "adapters_get_status",
              ].map((n) => tool(n)),
            },
          ],
        ],
        "prefix",
      );
      assert.deepStrictEqual(
        runChecks(pass)
          .filter((f) => f.rule === "NAME-8")
          .map((f) => `${f.group}/${f.tool}`),
        ["adapters/search"],
      );
      const single = yield* buildInventory([["portal", { tools: [tool("jira_search"), tool("get_x")] }]], "prefix");
      assert.deepStrictEqual(
        runChecks(single)
          .filter((f) => f.rule === "NAME-8")
          .map((f) => f.group),
        ["jira"],
      );
      yield* withTempDir((d) =>
        Effect.gen(function* () {
          const up = writeJson(d, "up.json", { tools: [tool("get_a")] });
          const wSync = join(d, "ws.toml");
          writeFileSync(
            wSync,
            '[[waiver]]\nrule = "NAME-4"\ntarget = "*"\nreason = "r"\nowner = "e"\nexpires = 2026-12-01\n[[waiver]]\nrule = "EDGE-3"\ntarget = "nothing"\nreason = "r"\nowner = "o"\nexpires = 2026-12-01\n',
          );
          assert.strictEqual(
            findArr(
              (yield* execJson("diff", up, up, "--mode", "sync", "--waivers", wSync, "--today", TODAY)).doc,
            ).filter((f) => f.rule === "CONF-3").length,
            1,
          );
          const wChk = join(d, "wc.toml");
          writeFileSync(
            wChk,
            '[[waiver]]\nrule = "EDGE-1"\ntarget = "*"\nreason = "r"\nowner = "o"\nexpires = 2026-12-01\n[[waiver]]\nrule = "CHG-11"\ntarget = "*"\nreason = "r"\nowner = "o"\nexpires = 2026-12-01\n',
          );
          assert.isFalse(
            rulesOf((yield* execJson("check", up, "--waivers", wChk, "--today", TODAY)).doc).includes("CONF-3"),
          );
          const kd = yield* execJson(
            "diff",
            writeJson(d, "o.json", { tools: [tool("get_a", { readOnly: false })] }),
            writeJson(d, "n.json", { tools: [tool("get_a", { readOnly: true })] }),
          );
          assert.isTrue(findArr(kd.doc).some((f) => f.message === "kind changed from mutation to query"));
        }),
      );
    }),
  );
});
