import { NodeFileSystem, NodeHttpClient, NodePath } from "@effect/platform-node";
import { Data, Effect, FileSystem, Layer, Path, Predicate, Schema } from "effect";
import { type HttpClient } from "effect/http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { runCli } from "../src/mcp-gateway-check/cli.mts";
import { formatBoundaryError } from "../src/mcp-gateway-check/errors.mts";
import { isRecord } from "../src/mcp-gateway-check/model.mts";
import { RULE_LIST, RULES } from "../src/mcp-gateway-check/rules.mts";
import { SPEC_VERSION } from "../src/mcp-gateway-check/version.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES = resolve(ROOT, "templates");

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

class DocCheckError extends Data.TaggedError("DocCheckError")<{
  readonly message: string;
}> {}

export const checkSpec = (
  root: string = ROOT,
): Effect.Effect<Array<string>, DocCheckError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    const spec = yield* fs
      .readFileString(pathMod.join(root, "SPEC.md"), "utf8")
      .pipe(Effect.mapError((failure) => new DocCheckError({ message: `SPEC.md: ${formatBoundaryError(failure)}` })));
    const problems: Array<string> = [];
    const headings = [...spec.matchAll(/^#### ([A-Z]+-\d+)$/gm)].map((m) => m[1] ?? "");
    const headingSet = new Set(headings);
    if (headings.length !== headingSet.size) {
      problems.push("SPEC.md: duplicate rule heading");
    }
    const registryIds = new Set(Object.keys(RULES));
    const diff = [
      ...[...headingSet].filter((id) => !registryIds.has(id)),
      ...[...registryIds].filter((id) => !headingSet.has(id)),
    ].sort();
    if (diff.length > 0) {
      problems.push(`SPEC.md: headings and registry differ: [${diff.map((d) => `'${d}'`).join(", ")}]`);
    }
    for (const rule of RULE_LIST) {
      const marker = `#### ${rule.id}\n`;
      const idx = spec.indexOf(marker);
      if (idx === -1) continue;
      const after = spec.slice(idx + marker.length);
      const nextIdx = after.indexOf("\n#### ");
      const block = nextIdx === -1 ? after : after.slice(0, nextIdx);
      const windowText =
        rule.until === null
          ? `MCP ${rule.since}+`
          : rule.until === rule.since
            ? `MCP ${rule.since} only`
            : `MCP ${rule.since} to ${rule.until}`;
      const testText = rule.checked ? "checked" : "manual";
      if (!block.startsWith(`**${rule.level}** · ${testText} · ${windowText} · `)) {
        problems.push(`SPEC.md ${rule.id}: level, checked flag or window differs from the registry`);
      }
      if (!block.includes("*Why:*")) {
        problems.push(`SPEC.md ${rule.id}: no *Why:*`);
      }
      if (!/\*Source:\*.*\[S\d+\]/.test(block)) {
        problems.push(`SPEC.md ${rule.id}: no *Source:* with an [S<n>] reference`);
      }
    }
    const indexPart = spec.split("## 17. Rule index")[1] ?? "";
    const index = indexPart.split("\n## ")[0] ?? "";
    const rows = [
      ...index.matchAll(
        /^\| \[([A-Z]+-\d+)\]\(#[a-z]+-\d+\) \| ([A-Z ]+) \| (\w+) \| ([\d-]+) \| ([\d-]*) \| (.+) \|$/gm,
      ),
    ].map((m) => [m[1] ?? "", m[2] ?? "", m[3] ?? "", m[4] ?? "", m[5] ?? "", m[6] ?? ""].join("|"));
    const expected = RULE_LIST.map((r) =>
      [r.id, r.level, r.checked ? "checked" : "manual", r.since, r.until ?? "", r.title].join("|"),
    );
    if (rows.length !== expected.length || rows.some((row, i) => row !== expected[i])) {
      problems.push("SPEC.md: rule index does not match the registry");
    }
    const cited = new Set([...spec.matchAll(/\[(S\d+)\](?!:)/g)].map((m) => m[1] ?? ""));
    const defined = new Set([...spec.matchAll(/^\[(S\d+)\]: /gm)].map((m) => m[1] ?? ""));
    const missing = [...cited].filter((s) => !defined.has(s)).sort();
    if (missing.length > 0) {
      problems.push(`SPEC.md: sources cited but undefined: [${missing.map((s) => `'${s}'`).join(", ")}]`);
    }
    const unused = [...defined].filter((s) => !cited.has(s)).sort();
    if (unused.length > 0) {
      problems.push(`SPEC.md: sources defined but unused: [${unused.map((s) => `'${s}'`).join(", ")}]`);
    }
    return problems;
  });

const readJsonBlock = (
  name: string,
): Effect.Effect<Record<string, unknown>, DocCheckError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    const text = yield* fs
      .readFileString(pathMod.join(TEMPLATES, name), "utf8")
      .pipe(Effect.mapError((failure) => new DocCheckError({ message: `${name}: ${formatBoundaryError(failure)}` })));
    const match = /```json\n([\s\S]*?)\n```/.exec(text);
    if (!match || match[1] === undefined) {
      return yield* new DocCheckError({ message: `${name}: no fenced json block found` });
    }
    const raw = yield* decodeJsonUnknown(match[1]).pipe(
      Effect.mapError((failure) => new DocCheckError({ message: `${name}: ${formatBoundaryError(failure)}` })),
    );
    if (!isRecord(raw)) {
      return yield* new DocCheckError({ message: `${name}: json block must be an object` });
    }
    return { ...raw };
  });

export const checkTemplates = (): Effect.Effect<
  Array<string>,
  DocCheckError,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathMod = yield* Path.Path;
      const problems: Array<string> = [];
      const doc = yield* readJsonBlock("group.md");
      const toolDoc = yield* readJsonBlock("tool-description.md");
      doc.tools = [toolDoc];
      const tmp = yield* fs
        .makeTempDirectoryScoped({ prefix: "mcp-gateway-docs-" })
        .pipe(Effect.mapError((failure) => new DocCheckError({ message: formatBoundaryError(failure) })));
      yield* fs
        .writeFileString(pathMod.join(tmp, "tracker.json"), JSON.stringify(doc))
        .pipe(Effect.mapError((failure) => new DocCheckError({ message: formatBoundaryError(failure) })));
      const res = yield* runCli(["check", tmp, "--namespace", "path", "--format", "json"], false);
      const reportRaw = yield* decodeJsonUnknown(res.stdout).pipe(
        Effect.mapError((failure) => new DocCheckError({ message: formatBoundaryError(failure) })),
      );
      const findings = isRecord(reportRaw) && Array.isArray(reportRaw.findings) ? reportRaw.findings : [];
      if (res.exitCode !== 0 || findings.length > 0) {
        problems.push(`templates: the tool and group examples do not pass the checker: ${JSON.stringify(findings)}`);
      }
      const viewText = yield* fs
        .readFileString(pathMod.join(TEMPLATES, "view.toml"), "utf8")
        .pipe(Effect.mapError((failure) => new DocCheckError({ message: formatBoundaryError(failure) })));
      const view = yield* Effect.try({
        try: () => parseToml(viewText),
        catch: (failure) => new DocCheckError({ message: `templates/view.toml: ${formatBoundaryError(failure)}` }),
      });
      if (view.spec_version !== SPEC_VERSION) {
        const foundVer = Predicate.isString(view.spec_version) ? view.spec_version : JSON.stringify(view.spec_version);
        problems.push(`templates/view.toml: spec_version ${foundVer} is not ${SPEC_VERSION}`);
      }
      const entries = Array.isArray(view.view) ? view.view : [];
      for (const entry of entries) {
        if (isRecord(entry) && Array.isArray(entry.pinned) && entry.pinned.length > 5) {
          const name = Predicate.isString(entry.name) ? entry.name : "";
          problems.push(`templates/view.toml: view ${name} pins more than 5 tools`);
        }
      }
      return problems;
    }),
  );

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const layer = Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeFileSystem.layer, NodePath.layer);
  void Effect.runPromise(
    Effect.gen(function* () {
      const specProblems = yield* checkSpec();
      const templateProblems = yield* checkTemplates();
      return [...specProblems, ...templateProblems];
    }).pipe(
      Effect.provide(layer),
      Effect.catchTag("DocCheckError", (err) => Effect.succeed([err.message])),
      Effect.tap((problems) =>
        Effect.sync(() => {
          for (const p of problems) process.stderr.write(`${p}\n`);
          if (problems.length === 0) {
            process.stdout.write(`spec and templates match the registry (${RULE_LIST.length} rules)\n`);
          }
          process.exitCode = problems.length > 0 ? 1 : 0;
        }),
      ),
    ),
  );
}
