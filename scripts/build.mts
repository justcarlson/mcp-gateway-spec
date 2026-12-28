import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Data, Effect, FileSystem, Layer, Path } from "effect";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { formatBoundaryError } from "../src/mcp-gateway-check/errors.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = resolve(ROOT, "src", "mcp-gateway-check", "bin.mts");
const OUT_FILE = resolve(ROOT, "dist", "mcp-gateway-check.mjs");
const SHEBANG = "#!/usr/bin/env node\n";

class BuildError extends Data.TaggedError("BuildError")<{
  readonly message: string;
}> {}

const normalizeShebang = (source: string): string => {
  const stripped = source.replace(/^(?:#![^\n]*\n)+/, "");
  return `${SHEBANG}${stripped}`;
};

const bundleTo = (outFile: string): Effect.Effect<string, BuildError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    yield* fs
      .makeDirectory(pathMod.dirname(outFile), { recursive: true })
      .pipe(Effect.mapError((failure) => new BuildError({ message: formatBoundaryError(failure) })));
    yield* Effect.tryPromise({
      try: async () => {
        const build = await rolldown({ input: ENTRY, platform: "node" });
        await build.write({ file: outFile, format: "esm", codeSplitting: false, minify: true });
        await build.close();
      },
      catch: (failure) => new BuildError({ message: formatBoundaryError(failure) }),
    });
    const raw = yield* fs
      .readFileString(outFile, "utf8")
      .pipe(Effect.mapError((failure) => new BuildError({ message: formatBoundaryError(failure) })));
    const normalized = normalizeShebang(raw);
    if (normalized !== raw) {
      yield* fs
        .writeFileString(outFile, normalized)
        .pipe(Effect.mapError((failure) => new BuildError({ message: formatBoundaryError(failure) })));
    }
    yield* fs
      .chmod(outFile, 0o755)
      .pipe(Effect.mapError((failure) => new BuildError({ message: formatBoundaryError(failure) })));
    return normalized;
  });

const main = Effect.scoped(
  Effect.gen(function* () {
    const checkOnly = process.argv.includes("--check");
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    if (checkOnly) {
      const dir = yield* fs
        .makeTempDirectoryScoped({ prefix: "mcp-gateway-build-" })
        .pipe(Effect.mapError((failure) => new BuildError({ message: formatBoundaryError(failure) })));
      const candidate = pathMod.join(dir, "mcp-gateway-check.mjs");
      const fresh = yield* bundleTo(candidate);
      const existing = yield* fs
        .readFileString(OUT_FILE, "utf8")
        .pipe(Effect.mapError((failure) => new BuildError({ message: formatBoundaryError(failure) })));
      const info = yield* fs
        .stat(OUT_FILE)
        .pipe(Effect.mapError((failure) => new BuildError({ message: formatBoundaryError(failure) })));
      if (existing !== fresh) {
        return yield* new BuildError({
          message: "dist/mcp-gateway-check.mjs is out of date; run pnpm build",
        });
      }
      if ((info.mode & 0o111) !== 0o111) {
        return yield* new BuildError({
          message: "dist/mcp-gateway-check.mjs is missing executable mode 0755",
        });
      }
      return "dist/mcp-gateway-check.mjs is up to date\n";
    }
    const content = yield* bundleTo(OUT_FILE);
    if (content.startsWith("#!/usr/bin/env node\n#!/usr/bin/env node")) {
      return yield* new BuildError({
        message: "double shebang detected in dist/mcp-gateway-check.mjs",
      });
    }
    return `built ${OUT_FILE} (${Buffer.byteLength(content, "utf8")} bytes, mode 0755)\n`;
  }),
).pipe(
  Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  Effect.match({
    onFailure: (failure) => {
      process.stderr.write(`${failure.message}\n`);
      process.exitCode = 1;
    },
    onSuccess: (msg) => {
      process.stdout.write(msg);
      process.exitCode = 0;
    },
  }),
);

void Effect.runPromise(main);
