import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Data, Effect, FileSystem, Layer, Path, Predicate, Result, Schema } from "effect";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBoundaryError } from "../src/mcp-gateway-check/errors.mts";
import { RULES } from "../src/mcp-gateway-check/rules.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = resolve(ROOT, "tests", "fixtures");
const UNLISTED = new Set(["manifest.json"]);
const OWN_TESTS = new Set(["upstream", "diff"]);

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const ManifestSchema = Schema.Struct({
  cases: Schema.Array(
    Schema.Struct({
      input: Schema.String,
      args: Schema.Array(Schema.String),
      exit: Schema.Number,
      rules: Schema.Array(Schema.String),
      note: Schema.optional(Schema.String),
    }),
  ),
});

const decodeManifest = Schema.decodeUnknownEffect(ManifestSchema);

class FixtureLintError extends Data.TaggedError("FixtureLintError")<{
  readonly message: string;
}> {}

const walkJson = (dir: string): Effect.Effect<Array<string>, FixtureLintError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    const entries = yield* fs
      .readDirectory(dir)
      .pipe(Effect.mapError((failure) => new FixtureLintError({ message: `${dir}: ${formatBoundaryError(failure)}` })));
    const out: Array<string> = [];
    for (const entry of entries) {
      const full = pathMod.join(dir, entry);
      const info = yield* fs
        .stat(full)
        .pipe(
          Effect.mapError((failure) => new FixtureLintError({ message: `${full}: ${formatBoundaryError(failure)}` })),
        );
      if (info.type === "Directory") {
        out.push(...(yield* walkJson(full)));
      } else if (info.type === "File" && entry.endsWith(".json")) {
        out.push(full);
      }
    }
    return out.sort();
  });

export const lintFixtures = (
  root: string = ROOT,
): Effect.Effect<Array<string>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    const fixDir = root === ROOT ? FIX : pathMod.join(root, "tests", "fixtures");
    const problems: Array<string> = [];
    const jsonFiles = yield* walkJson(fixDir);
    for (const file of jsonFiles) {
      const rel = pathMod.relative(root, file);
      const content = yield* fs
        .readFileString(file, "utf8")
        .pipe(
          Effect.mapError((failure) => new FixtureLintError({ message: `${rel}: ${formatBoundaryError(failure)}` })),
        );
      const parsed = yield* Effect.result(decodeJsonUnknown(content));
      if (Result.isFailure(parsed)) {
        problems.push(`${rel}: ${formatBoundaryError(parsed.failure)}`);
      }
    }
    const manifestPath = pathMod.join(fixDir, "manifest.json");
    const manifestText = yield* fs
      .readFileString(manifestPath, "utf8")
      .pipe(
        Effect.mapError(
          (failure) => new FixtureLintError({ message: `manifest.json: ${formatBoundaryError(failure)}` }),
        ),
      );
    const manifestRaw = yield* decodeJsonUnknown(manifestText).pipe(
      Effect.mapError((failure) => new FixtureLintError({ message: `manifest.json: ${formatBoundaryError(failure)}` })),
    );
    const manifest = yield* decodeManifest(manifestRaw).pipe(
      Effect.mapError((failure) => new FixtureLintError({ message: `manifest.json: ${formatBoundaryError(failure)}` })),
    );
    const used = new Set<string>();
    for (const item of manifest.cases) {
      const target = pathMod.join(fixDir, item.input);
      const exists = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));
      if (!exists) {
        problems.push(`manifest: ${item.input} does not exist`);
        continue;
      }
      const stat = yield* fs
        .stat(target)
        .pipe(
          Effect.mapError(
            (failure) => new FixtureLintError({ message: `${item.input}: ${formatBoundaryError(failure)}` }),
          ),
        );
      if (stat.type === "File") {
        used.add(target);
      } else if (stat.type === "Directory") {
        for (const f of yield* walkJson(target)) used.add(f);
      }
      if (!Predicate.isString(item.note) || item.note.length === 0) {
        problems.push(`manifest: ${item.input} has no note`);
      }
      for (const ruleId of item.rules) {
        const rule = RULES[ruleId];
        if (rule === undefined) {
          problems.push(`manifest: ${item.input} names unknown rule ${ruleId}`);
        } else if (!rule.checked) {
          problems.push(`manifest: ${item.input} names ${ruleId}, which the checker does not test`);
        }
      }
      if (item.exit === 0 && item.rules.length > 0 && item.input.startsWith("good/")) {
        problems.push(`manifest: good fixture ${item.input} expects findings`);
      }
    }
    for (const file of jsonFiles) {
      const rel = pathMod.relative(fixDir, file);
      const parts = rel.split(/[\\/]+/);
      const base = parts[parts.length - 1] ?? "";
      const top = parts[0] ?? "";
      if (UNLISTED.has(base) || OWN_TESTS.has(top) || used.has(file)) continue;
      problems.push(`${pathMod.relative(root, file)}: not used by tests/fixtures/manifest.json`);
    }
    return problems;
  }).pipe(Effect.catchTag("FixtureLintError", (err) => Effect.succeed([err.message])));

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const layer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
  void Effect.runPromise(
    lintFixtures().pipe(
      Effect.provide(layer),
      Effect.tap((problems) =>
        Effect.sync(() => {
          for (const p of problems) process.stderr.write(`${p}\n`);
          if (problems.length === 0) process.stdout.write("fixtures ok\n");
          process.exitCode = problems.length > 0 ? 1 : 0;
        }),
      ),
    ),
  );
}
