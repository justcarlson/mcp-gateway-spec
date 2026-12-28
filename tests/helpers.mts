import { NodeFileSystem, NodeHttpClient, NodePath } from "@effect/platform-node";
import { assert } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/mcp-gateway-check/cli.mts";
import { isRecord } from "../src/mcp-gateway-check/model.mts";

export const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
export const FIX = resolve(ROOT, "tests", "fixtures");
export const TODAY = "2026-10-30";

export const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const runtimeLayer = Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeFileSystem.layer, NodePath.layer);

export const execCli = (...argv: ReadonlyArray<string>) => runCli(argv, false).pipe(Effect.provide(runtimeLayer));

export const execJson = (...argv: ReadonlyArray<string>) =>
  execCli(...argv, "--format", "json").pipe(
    Effect.map((res) => {
      const parsed = decodeJson(res.stdout);
      assert.isTrue(isRecord(parsed));
      return { code: res.exitCode, doc: parsed as Record<string, unknown>, stderr: res.stderr };
    }),
  );

export const rulesOf = (doc: Record<string, unknown>): Array<string> => {
  const findings = Array.isArray(doc.findings) ? doc.findings : [];
  const out = new Set<string>();
  for (const item of findings) {
    if (isRecord(item) && !item.waived && typeof item.rule === "string") out.add(item.rule);
  }
  return [...out].sort();
};

export const tool = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name,
  title: name.replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase()),
  description: "Get a thing from the test service and return it with its ID, name, and status fields.",
  inputSchema: { type: "object", additionalProperties: false },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  ...extra,
});

export const withTempDir = <A, E, R>(fn: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "mcp-gw-test-"))),
    fn,
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );

export const writeJson = (dir: string, name: string, doc: unknown): string => {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(doc), "utf8");
  return p;
};
