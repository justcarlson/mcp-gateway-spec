import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Data, Effect, FileSystem, Layer, Path } from "effect";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBoundaryError } from "../src/mcp-gateway-check/errors.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FROZEN_IN = /^frozen_in: (\S+)$/m;

class FrozenCheckError extends Data.TaggedError("FrozenCheckError")<{
  readonly message: string;
}> {}

const runGit = (repo: string, args: ReadonlyArray<string>): { readonly status: number; readonly stdout: string } => {
  const res = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  return { status: res.status ?? 1, stdout: res.stdout ?? "" };
};

export const checkFrozen = (
  repo: string = ROOT,
): Effect.Effect<Array<string>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    const dir = pathMod.join(repo, "conformance");
    const entries = yield* fs
      .readDirectory(dir)
      .pipe(Effect.mapError((failure) => new FrozenCheckError({ message: formatBoundaryError(failure) })));
    const files = entries.filter((name) => name.startsWith("mcp-") && name.endsWith(".yaml")).sort();
    const problems: Array<string> = [];
    for (const name of files) {
      const full = pathMod.join(dir, name);
      const rel = pathMod.relative(repo, full).replaceAll("\\", "/");
      const content = yield* fs
        .readFileString(full, "utf8")
        .pipe(
          Effect.mapError((failure) => new FrozenCheckError({ message: `${rel}: ${formatBoundaryError(failure)}` })),
        );
      const match = FROZEN_IN.exec(content);
      if (!match || match[1] === undefined) {
        problems.push(`${rel}: no frozen_in line`);
        continue;
      }
      const tag = match[1];
      if (runGit(repo, ["rev-parse", "-q", "--verify", `refs/tags/${tag}`]).status !== 0) {
        continue;
      }
      const tagged = runGit(repo, ["show", `${tag}:${rel}`]);
      if (tagged.status !== 0) {
        problems.push(`${rel}: frozen_in ${tag}, but the file is not in that tag`);
      } else if (tagged.stdout !== content) {
        problems.push(`${rel}: changed after ${tag}; released profiles are frozen. Add a new profile instead.`);
      }
    }
    return problems;
  }).pipe(Effect.catchTag("FrozenCheckError", (err) => Effect.succeed([err.message])));

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const repoIdx = args.indexOf("--repo");
  const repo = repoIdx !== -1 && args[repoIdx + 1] !== undefined ? resolve(args[repoIdx + 1] ?? ROOT) : ROOT;
  const layer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
  void Effect.runPromise(
    checkFrozen(repo).pipe(
      Effect.provide(layer),
      Effect.tap((problems) =>
        Effect.sync(() => {
          for (const p of problems) process.stderr.write(`${p}\n`);
          if (problems.length === 0) process.stdout.write("frozen profiles unchanged\n");
          process.exitCode = problems.length > 0 ? 1 : 0;
        }),
      ),
    ),
  );
}
