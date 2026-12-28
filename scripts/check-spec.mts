import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Data, Effect, FileSystem, Layer, Path } from "effect";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBoundaryError } from "../src/mcp-gateway-check/errors.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TLA_BIN = resolve(ROOT, "node_modules", ".bin", "tla");
const SPEC_DIR = resolve(ROOT, "spec");
const REPORT_PATH = resolve(ROOT, "spec-report.json");
const TIMEOUT_MS = 30_000;

class SpecCheckError extends Data.TaggedError("SpecCheckError")<{
  readonly message: string;
}> {}

interface SafetyResult {
  readonly config: string;
  readonly status: "checked" | "counterexample" | "not-checked";
  readonly distinct_states?: number;
  readonly min_states?: number;
  readonly queue_empty?: boolean;
  readonly reason?: string;
}

interface LivenessResult {
  readonly config: string;
  readonly status: "checked" | "counterexample" | "not-checked";
  readonly distinct_states?: number;
  readonly queue_empty?: boolean;
  readonly reason?: string;
}

interface CounterexampleResult {
  readonly config?: string;
  readonly name?: string;
  readonly status: "checked" | "counterexample" | "not-checked";
  readonly expected_invariant: string;
  readonly violated_invariant?: string;
  readonly guard_occurrences?: number;
  readonly trace_len?: number;
  readonly reason?: string;
}

const parseTlaOutput = (output: string) => {
  const completed = output.includes("Model checking completed. No error has been found.");
  const statesMatch = /(\d+) distinct states found, (\d+) states left on queue\./.exec(output);
  const totalStatesMatch = /with (\d+) total distinct states/.exec(output);
  const distinctStates = statesMatch ? Number(statesMatch[1]) : totalStatesMatch ? Number(totalStatesMatch[1]) : 0;
  const queueLeft = statesMatch ? Number(statesMatch[2]) : completed ? 0 : -1;
  const invMatch = /Error: Invariant (\S+) is violated\./.exec(output);
  const traceStates = [...output.matchAll(/^State \d+:/gm)];
  return {
    completed,
    distinctStates,
    queueEmpty: queueLeft === 0,
    violatedInvariant: invMatch?.[1],
    traceLen: traceStates.length,
  };
};

const runTla = (workDir: string, cfgName: string, specName = "UpstreamTrack.tla") => {
  const res = spawnSync(TLA_BIN, ["-workers", "1", "-config", resolve(workDir, cfgName), resolve(workDir, specName)], {
    cwd: workDir,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
  });
  return {
    output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`,
    failed: res.error !== undefined ? formatBoundaryError(res.error) : undefined,
  };
};

const FLIPS = [
  {
    name: "relist-before-create",
    invariant: "AtMostOneIssue",
    find: "  /\\ IF ReListBeforeCreate",
    replace: "  /\\ IF FALSE",
    cfg: `SPECIFICATION Spec
CONSTANTS
  MaxCrashes = 1
  ReListBeforeCreate = TRUE
  RepairMissingLabel = TRUE
INVARIANTS
  AtMostOneIssue
`,
  },
  {
    name: "repair-missing-label",
    invariant: "CurrentStageLabeled",
    find: "  /\\ (issueOpen = FALSE \\/ labeled = TRUE \\/ ~RepairMissingLabel)",
    replace: "  /\\ TRUE",
    cfg: `SPECIFICATION Spec
CONSTANTS
  MaxCrashes = 1
  ReListBeforeCreate = TRUE
  RepairMissingLabel = TRUE
INVARIANTS
  CurrentStageLabeled
`,
  },
  {
    name: "patch-uses-target-tag",
    invariant: "ValidStageMarker",
    find: `PatchIssue ==
  /\\ phase = "updating_unlabeled"
  /\\ issueTag' = targetTag`,
    replace: `PatchIssue ==
  /\\ phase = "updating_unlabeled"
  /\\ issueTag' = targetTag + 1`,
    cfg: `SPECIFICATION Spec
CONSTANTS
  MaxCrashes = 1
  ReListBeforeCreate = TRUE
  RepairMissingLabel = TRUE
INVARIANTS
  ValidStageMarker
`,
  },
] as const;

const countOccurrences = (text: string, needle: string): number => {
  let count = 0;
  let pos = 0;
  for (;;) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) return count;
    count += 1;
    pos = idx + needle.length;
  }
};

const main = Effect.scoped(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    const writeReport = process.argv.includes("--write-report");
    const workDir = yield* fs
      .makeTempDirectoryScoped({ prefix: "mcp-gateway-spec-tla-" })
      .pipe(Effect.mapError((failure) => new SpecCheckError({ message: formatBoundaryError(failure) })));
    const files = [
      "UpstreamTrack.tla",
      "UpstreamTrack.cfg",
      "UpstreamTrackLiveness.cfg",
      "UpstreamTrackTimeoutDup.cfg",
      "UpstreamTrackLostLabel.cfg",
    ];
    for (const file of files) {
      yield* fs
        .copyFile(pathMod.join(SPEC_DIR, file), pathMod.join(workDir, file))
        .pipe(Effect.mapError((failure) => new SpecCheckError({ message: formatBoundaryError(failure) })));
    }

    const safetyRaw = runTla(workDir, "UpstreamTrack.cfg");
    const safetyParsed = parseTlaOutput(safetyRaw.output);
    const safety: Array<SafetyResult> = [
      safetyRaw.failed !== undefined
        ? { config: "spec/UpstreamTrack.cfg", status: "not-checked", reason: safetyRaw.failed }
        : safetyParsed.completed && safetyParsed.queueEmpty && safetyParsed.distinctStates >= 30
          ? {
              config: "spec/UpstreamTrack.cfg",
              status: "checked",
              distinct_states: safetyParsed.distinctStates,
              min_states: 30,
              queue_empty: true,
            }
          : {
              config: "spec/UpstreamTrack.cfg",
              status: "not-checked",
              distinct_states: safetyParsed.distinctStates,
              queue_empty: safetyParsed.queueEmpty,
              reason: safetyParsed.violatedInvariant ?? "incomplete search",
            },
    ];

    const liveRaw = runTla(workDir, "UpstreamTrackLiveness.cfg");
    const liveParsed = parseTlaOutput(liveRaw.output);
    const liveness: Array<LivenessResult> = [
      liveRaw.failed !== undefined
        ? {
            config: "spec/UpstreamTrackLiveness.cfg",
            status: "not-checked",
            reason: liveRaw.failed,
          }
        : liveParsed.completed && liveParsed.queueEmpty && liveParsed.distinctStates >= 1
          ? {
              config: "spec/UpstreamTrackLiveness.cfg",
              status: "checked",
              distinct_states: liveParsed.distinctStates,
              queue_empty: true,
            }
          : {
              config: "spec/UpstreamTrackLiveness.cfg",
              status: "not-checked",
              distinct_states: liveParsed.distinctStates,
              queue_empty: liveParsed.queueEmpty,
              reason: liveParsed.violatedInvariant ?? "incomplete liveness search",
            },
    ];

    const weakerSpecs = [
      { file: "UpstreamTrackTimeoutDup.cfg", expected: "AtMostOneIssue" },
      { file: "UpstreamTrackLostLabel.cfg", expected: "CurrentStageLabeled" },
    ];
    const weaker: Array<CounterexampleResult> = [];
    for (const w of weakerSpecs) {
      const res = runTla(workDir, w.file);
      const parsed = parseTlaOutput(res.output);
      if (parsed.violatedInvariant && parsed.traceLen >= 1) {
        weaker.push({
          config: `spec/${w.file}`,
          status: "counterexample",
          expected_invariant: w.expected,
          violated_invariant: parsed.violatedInvariant,
          trace_len: parsed.traceLen,
        });
      } else {
        weaker.push({
          config: `spec/${w.file}`,
          status: "not-checked",
          expected_invariant: w.expected,
          reason: res.failed ?? "no counterexample found",
        });
      }
    }

    const baseTla = yield* fs
      .readFileString(pathMod.join(SPEC_DIR, "UpstreamTrack.tla"), "utf8")
      .pipe(Effect.mapError((failure) => new SpecCheckError({ message: formatBoundaryError(failure) })));
    const flips: Array<CounterexampleResult> = [];
    for (const flip of FLIPS) {
      const occurrences = countOccurrences(baseTla, flip.find);
      if (occurrences !== 1) {
        flips.push({
          name: flip.name,
          status: "not-checked",
          expected_invariant: flip.invariant,
          guard_occurrences: occurrences,
          reason: `expected 1 guard occurrence, found ${occurrences}`,
        });
        continue;
      }
      const flipDir = yield* fs
        .makeTempDirectoryScoped({ prefix: `mcp-gateway-flip-${flip.name}-` })
        .pipe(Effect.mapError((failure) => new SpecCheckError({ message: formatBoundaryError(failure) })));
      yield* fs
        .writeFileString(pathMod.join(flipDir, "UpstreamTrack.tla"), baseTla.replace(flip.find, flip.replace))
        .pipe(Effect.mapError((failure) => new SpecCheckError({ message: formatBoundaryError(failure) })));
      yield* fs
        .writeFileString(pathMod.join(flipDir, "flip.cfg"), flip.cfg)
        .pipe(Effect.mapError((failure) => new SpecCheckError({ message: formatBoundaryError(failure) })));
      const res = runTla(flipDir, "flip.cfg");
      const parsed = parseTlaOutput(res.output);
      if (parsed.violatedInvariant === flip.invariant && parsed.traceLen >= 1) {
        flips.push({
          name: flip.name,
          status: "counterexample",
          expected_invariant: flip.invariant,
          violated_invariant: parsed.violatedInvariant,
          guard_occurrences: occurrences,
          trace_len: parsed.traceLen,
        });
      } else {
        flips.push({
          name: flip.name,
          status: "not-checked",
          expected_invariant: flip.invariant,
          guard_occurrences: occurrences,
          reason: `expected violation of ${flip.invariant}, got ${parsed.violatedInvariant ?? "none"}`,
        });
      }
    }

    const report = { safety, liveness, weaker, flips };
    const reportJson = `${JSON.stringify(report, null, 2)}\n`;
    if (writeReport) {
      yield* fs
        .writeFileString(REPORT_PATH, reportJson)
        .pipe(Effect.mapError((failure) => new SpecCheckError({ message: formatBoundaryError(failure) })));
    }
    const ok =
      safety.every((s) => s.status === "checked") &&
      liveness.every((l) => l.status === "checked") &&
      weaker.every((w) => w.status === "counterexample" && w.violated_invariant === w.expected_invariant) &&
      flips.every((f) => f.status === "counterexample" && f.violated_invariant === f.expected_invariant);
    return { ok, reportJson };
  }),
).pipe(
  Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  Effect.match({
    onFailure: (failure) => {
      process.stderr.write(`${failure.message}\n`);
      process.exitCode = 1;
    },
    onSuccess: ({ ok, reportJson }) => {
      process.stdout.write(reportJson);
      process.exitCode = ok ? 0 : 1;
    },
  }),
);

void Effect.runPromise(main);
