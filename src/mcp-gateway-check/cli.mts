import { Effect, FileSystem, Match, Path, Predicate } from "effect";
import { type HttpClient } from "effect/http";
import { type Finding, type NotCheckedGap, notChecked, pyRepr, runChecks } from "./checks.mts";
import { CHANGE_RULES, SYNC_RULES, diffChange, diffSync } from "./diff.mts";
import { InputError, formatBoundaryError } from "./errors.mts";
import { USER_AGENT, fetchTools } from "./live.mts";
import {
  DEFAULT_META_TOOLS,
  DEFAULT_SEPARATOR,
  type DiscoveryOption,
  type Inventory,
  type NamespaceOption,
  buildInventory,
  isRecord,
  loadPath,
} from "./model.mts";
import { toJson, toText } from "./report.mts";
import { TARGET, loadUpstream, protocolFor, resolveRevision } from "./revisions.mts";
import { RULE_LIST, RULES, ruleAppliesTo, ruleAsDict } from "./rules.mts";
import { VERSION } from "./version.mts";
import { applyWaivers, loadWaivers, parseIsoDate, parseTomlDocument } from "./waivers.mts";

export const EXIT_OK = 0;
export const EXIT_FINDINGS = 1;
export const EXIT_INPUT = 2;

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface CommonOptions {
  readonly mcpRevision: string;
  readonly namespace: NamespaceOption;
  readonly separator: string;
  readonly discovery: DiscoveryOption;
  readonly metaTools: string;
  readonly tokenEnv: string;
  readonly headerEnv: Array<string>;
  readonly userAgent: string;
  readonly format: "text" | "json";
  readonly waivers?: string | undefined;
  readonly failOn: "error" | "warning";
  readonly all: boolean;
  readonly today?: string | undefined;
}

type ParsedCommand =
  | { readonly _tag: "Version" }
  | { readonly _tag: "Help"; readonly text: string; readonly exitCode: number }
  | {
      readonly _tag: "Rules";
      readonly format: "text" | "json";
      readonly mcpRevision?: string | undefined;
    }
  | { readonly _tag: "Check"; readonly inputs: ReadonlyArray<string>; readonly opts: CommonOptions }
  | {
      readonly _tag: "Diff";
      readonly oldPath: string;
      readonly newPath: string;
      readonly mode: "change" | "sync";
      readonly aliases?: string | undefined;
      readonly stripPrefix: string;
      readonly opts: CommonOptions;
    };

const NAMESPACES: ReadonlyArray<NamespaceOption> = ["auto", "path", "prefix", "file", "none"];
const DISCOVERIES: ReadonlyArray<DiscoveryOption> = ["auto", "flat", "progressive", "code"];
const FORMATS: ReadonlyArray<"text" | "json"> = ["text", "json"];
const FAIL_ONS: ReadonlyArray<"error" | "warning"> = ["error", "warning"];
const MODES: ReadonlyArray<"change" | "sync"> = ["change", "sync"];

const HELP_TEXT = `usage: mcp-gateway-check [-h] [--version] {check,diff,rules} ...

Check MCP gateway tool surfaces against mcp-gateway-spec.

commands:
  check   check a tools/list file, a directory, or a live URL
  diff    compare two snapshots (change review or edge sync)
  rules   list every rule ID

options:
  -h, --help  show this help message and exit
  --version   show program's version number and exit`;

const COMMON_HELP = `  --mcp-revision REV            MCP revision: dated revision, 'draft', or 'target'
  --namespace {auto,path,prefix,file,none}
                                how tools map to groups (default: auto)
  --separator SEPARATOR         gateway prefix separator for --namespace prefix
  --discovery {auto,flat,progressive,code}
                                how the view is served to clients (default: auto)
  --meta-tools META_TOOLS       comma-separated meta-tool names
  --token-env TOKEN_ENV         bearer token env var for URLs (default: MCP_TOKEN)
  --header-env HEADER=ENVVAR    send HEADER with the value of ENVVAR (repeatable)
  --user-agent USER_AGENT       User-Agent for URLs (--header-env User-Agent=ENV wins)
  --format {text,json}          output format (default: text)
  --waivers WAIVERS             TOML waiver file
  --fail-on {error,warning}     lowest unwaived severity that exits 1 (default: error)
  --all                         show every finding in text output`;

const CHECK_HELP_TEXT = `usage: mcp-gateway-check check [-h] inputs [inputs ...] [options]

check a tools/list file, a directory, or a live URL

positional arguments:
  inputs                        JSON file, directory of JSON files, or http(s) URL

options:
  -h, --help                    show this help message and exit
${COMMON_HELP}`;

const DIFF_HELP_TEXT = `usage: mcp-gateway-check diff [-h] old new [options]

compare two snapshots (change review or edge sync)

positional arguments:
  old                           baseline or upstream snapshot
  new                           candidate or edge snapshot

options:
  -h, --help                    show this help message and exit
  --mode {change,sync}          diff mode (default: change)
  --aliases ALIASES             TOML file with an [aliases] table: old = "new"
  --strip-prefix STRIP_PREFIX   edge prefix to remove before matching (sync mode)
${COMMON_HELP}`;

const RULES_HELP_TEXT = `usage: mcp-gateway-check rules [-h] [--format {text,json}] [--mcp-revision REV]

list every rule ID

options:
  -h, --help                    show this help message and exit
  --format {text,json}          output format (default: text)
  --mcp-revision REV            list only rules that apply to this revision`;

const todayIso = (): string => {
  const now = new Date();
  const y = String(now.getFullYear()).padStart(4, "0");
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};

const defaultCommon = (): CommonOptions => ({
  mcpRevision: TARGET,
  namespace: "auto",
  separator: DEFAULT_SEPARATOR,
  discovery: "auto",
  metaTools: DEFAULT_META_TOOLS.join(","),
  tokenEnv: "MCP_TOKEN",
  headerEnv: [],
  userAgent: USER_AGENT,
  format: "text",
  failOn: "error",
  all: false,
});

const choose = <T extends string>(
  flag: string,
  value: string,
  allowed: ReadonlyArray<T>,
): Effect.Effect<T, InputError> => {
  const found = allowed.find((item) => item === value);
  if (found !== undefined) return Effect.succeed(found);
  return Effect.fail(
    new InputError({
      message: `argument ${flag}: invalid choice: ${pyRepr(value)} (choose from ${allowed.join(", ")})`,
    }),
  );
};

const parseCommonFlag = (
  arg: string,
  inlineVal: string | undefined,
  takeValue: () => Effect.Effect<string, InputError>,
  opts: CommonOptions,
): Effect.Effect<CommonOptions | null, InputError> =>
  Effect.gen(function* () {
    if (arg === "--mcp-revision") return { ...opts, mcpRevision: yield* takeValue() };
    if (arg === "--namespace")
      return { ...opts, namespace: yield* choose("--namespace", yield* takeValue(), NAMESPACES) };
    if (arg === "--separator") return { ...opts, separator: yield* takeValue() };
    if (arg === "--discovery")
      return { ...opts, discovery: yield* choose("--discovery", yield* takeValue(), DISCOVERIES) };
    if (arg === "--meta-tools") return { ...opts, metaTools: yield* takeValue() };
    if (arg === "--token-env") return { ...opts, tokenEnv: yield* takeValue() };
    if (arg === "--header-env") return { ...opts, headerEnv: [...opts.headerEnv, yield* takeValue()] };
    if (arg === "--user-agent") return { ...opts, userAgent: yield* takeValue() };
    if (arg === "--format") return { ...opts, format: yield* choose("--format", yield* takeValue(), FORMATS) };
    if (arg === "--waivers") return { ...opts, waivers: yield* takeValue() };
    if (arg === "--fail-on") return { ...opts, failOn: yield* choose("--fail-on", yield* takeValue(), FAIL_ONS) };
    if (arg === "--all") {
      if (inlineVal !== undefined) {
        return yield* new InputError({ message: `argument --all: ignored explicit argument ${pyRepr(inlineVal)}` });
      }
      return { ...opts, all: true };
    }
    if (arg === "--today") return { ...opts, today: yield* parseIsoDate(yield* takeValue()) };
    return null;
  });

const splitInlineFlag = (token: string): readonly [string, string | undefined] => {
  if (!token.startsWith("--")) return [token, undefined];
  const eq = token.indexOf("=");
  return eq === -1 ? [token, undefined] : [token.slice(0, eq), token.slice(eq + 1)];
};

const isMissingArgToken = (next: string | undefined): next is undefined =>
  next === undefined || (next.startsWith("-") && next !== "-");

const parseArgs = (rawArgv: ReadonlyArray<string>): Effect.Effect<ParsedCommand, InputError> =>
  Effect.gen(function* () {
    const argv = [...rawArgv];
    const first = argv[0];
    if (first !== undefined && first !== "check" && first !== "diff" && first !== "rules" && !first.startsWith("-")) {
      argv.unshift("check");
    }
    if (argv.length === 0) return { _tag: "Help" as const, text: HELP_TEXT, exitCode: EXIT_INPUT };
    const head = argv[0];
    if (head === "--version") return { _tag: "Version" as const };
    if (head === "-h" || head === "--help") return { _tag: "Help" as const, text: HELP_TEXT, exitCode: EXIT_OK };

    if (head === "rules") {
      let format: "text" | "json" = "text";
      let mcpRevision: string | undefined;
      for (let i = 1; i < argv.length; i++) {
        const raw = argv[i] ?? "";
        if (raw === "-h" || raw === "--help") {
          return { _tag: "Help" as const, text: RULES_HELP_TEXT, exitCode: EXIT_OK };
        }
        const [flag, inlineVal] = splitInlineFlag(raw);
        const takeValue = (): Effect.Effect<string, InputError> => {
          if (inlineVal !== undefined) return Effect.succeed(inlineVal);
          const next = argv[++i];
          if (isMissingArgToken(next))
            return Effect.fail(new InputError({ message: `argument ${flag}: expected one argument` }));
          return Effect.succeed(next);
        };
        if (flag === "--format") {
          format = yield* choose("--format", yield* takeValue(), FORMATS);
        } else if (flag === "--mcp-revision") {
          mcpRevision = yield* takeValue();
        } else {
          return yield* new InputError({ message: `unrecognized arguments: ${raw}` });
        }
      }
      return { _tag: "Rules" as const, format, mcpRevision };
    }

    if (head === "check") {
      let opts = defaultCommon();
      const inputs: Array<string> = [];
      let endOfOpts = false;
      for (let i = 1; i < argv.length; i++) {
        const raw = argv[i] ?? "";
        if (!endOfOpts && raw === "--") {
          endOfOpts = true;
          continue;
        }
        if (!endOfOpts && (raw === "-h" || raw === "--help")) {
          return { _tag: "Help" as const, text: CHECK_HELP_TEXT, exitCode: EXIT_OK };
        }
        if (!endOfOpts && raw.startsWith("-")) {
          const [flag, inlineVal] = splitInlineFlag(raw);
          const takeValue = (): Effect.Effect<string, InputError> => {
            if (inlineVal !== undefined) return Effect.succeed(inlineVal);
            const next = argv[++i];
            if (isMissingArgToken(next))
              return Effect.fail(new InputError({ message: `argument ${flag}: expected one argument` }));
            return Effect.succeed(next);
          };
          const updated = yield* parseCommonFlag(flag, inlineVal, takeValue, opts);
          if (updated === null) return yield* new InputError({ message: `unrecognized arguments: ${raw}` });
          opts = updated;
        } else {
          inputs.push(raw);
        }
      }
      if (inputs.length === 0)
        return yield* new InputError({ message: "the following arguments are required: inputs" });
      return { _tag: "Check" as const, inputs, opts };
    }

    if (head === "diff") {
      let opts = defaultCommon();
      let mode: "change" | "sync" = "change";
      let aliases: string | undefined;
      let stripPrefix = "";
      const pos: Array<string> = [];
      let endOfOpts = false;
      for (let i = 1; i < argv.length; i++) {
        const raw = argv[i] ?? "";
        if (!endOfOpts && raw === "--") {
          endOfOpts = true;
          continue;
        }
        if (!endOfOpts && (raw === "-h" || raw === "--help")) {
          return { _tag: "Help" as const, text: DIFF_HELP_TEXT, exitCode: EXIT_OK };
        }
        if (!endOfOpts && raw.startsWith("-")) {
          const [flag, inlineVal] = splitInlineFlag(raw);
          const takeValue = (): Effect.Effect<string, InputError> => {
            if (inlineVal !== undefined) return Effect.succeed(inlineVal);
            const next = argv[++i];
            if (isMissingArgToken(next))
              return Effect.fail(new InputError({ message: `argument ${flag}: expected one argument` }));
            return Effect.succeed(next);
          };
          if (flag === "--mode") {
            mode = yield* choose("--mode", yield* takeValue(), MODES);
          } else if (flag === "--aliases") {
            aliases = yield* takeValue();
          } else if (flag === "--strip-prefix") {
            stripPrefix = yield* takeValue();
          } else {
            const updated = yield* parseCommonFlag(flag, inlineVal, takeValue, opts);
            if (updated === null) return yield* new InputError({ message: `unrecognized arguments: ${raw}` });
            opts = updated;
          }
        } else {
          pos.push(raw);
        }
      }
      const oldPath = pos[0];
      const newPath = pos[1];
      if (oldPath === undefined || newPath === undefined || pos.length > 2) {
        return yield* new InputError({
          message: "diff requires exactly two positional arguments: old new",
        });
      }
      return { _tag: "Diff" as const, oldPath, newPath, mode, aliases, stripPrefix, opts };
    }

    return yield* new InputError({ message: `unrecognized arguments: ${head ?? ""}` });
  });

const urlLabel = (url: string): string => {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  const host = parsed?.hostname ?? "";
  const first = host.split(".")[0] ?? "";
  const cleaned = first
    .replaceAll(/[^a-z0-9]/g, "")
    .replace(/^[0-9]+/, "")
    .slice(0, 20);
  return cleaned.length >= 2 ? cleaned : "live";
};

const loadSource = (
  source: string,
  opts: CommonOptions,
  revision: string,
): Effect.Effect<
  Array<readonly [string, unknown]>,
  InputError,
  HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    if (source.startsWith("http://") || source.startsWith("https://")) {
      const headerEntries: Array<readonly [string, string]> = [];
      for (const item of opts.headerEnv) {
        const eq = item.indexOf("=");
        if (eq === -1) {
          return yield* new InputError({
            message: `--header-env ${pyRepr(item)}: use HEADER=ENVVAR`,
          });
        }
        headerEntries.push([item.slice(0, eq), item.slice(eq + 1)]);
      }
      const headerEnvs = Object.fromEntries(headerEntries);
      const protocol = protocolFor(loadUpstream(), revision);
      const doc = yield* fetchTools(source, {
        tokenEnv: opts.tokenEnv,
        headerEnvs,
        protocol,
        userAgent: opts.userAgent,
      });
      return [[urlLabel(source), { tools: doc.tools, live: { ...doc.live, url: source } }]];
    }
    return yield* loadPath(source);
  });

const loadInventory = (
  sources: ReadonlyArray<string>,
  opts: CommonOptions,
  revision: string,
): Effect.Effect<Inventory, InputError, HttpClient.HttpClient | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const docs: Array<readonly [string, unknown]> = [];
    const seen = new Set<string>();
    for (const source of sources) {
      const loaded = yield* loadSource(source, opts, revision);
      for (const [base, doc] of loaded) {
        let label = base;
        let n = 1;
        while (seen.has(label)) {
          n += 1;
          label = `${base}${n}`;
        }
        seen.add(label);
        docs.push([label, doc]);
      }
    }
    const meta = opts.metaTools
      .split(",")
      .map((m) => m.trim())
      .filter((m) => m.length > 0);
    const inv = yield* buildInventory(docs, opts.namespace, opts.separator, meta, opts.discovery);
    const liveEntries: Inventory["live"] = [];
    for (const [, doc] of docs) {
      if (isRecord(doc) && isRecord(doc.live)) {
        const mode = doc.live.mode === "stateless" ? "stateless" : "session";
        const protocol = Predicate.isString(doc.live.protocol) ? doc.live.protocol : "";
        const cache = isRecord(doc.live.cache) ? doc.live.cache : {};
        const url = Predicate.isString(doc.live.url) ? doc.live.url : undefined;
        liveEntries.push({
          ...(url !== undefined ? { url } : {}),
          protocol,
          mode,
          cache: { ttlMs: cache.ttlMs ?? null, cacheScope: cache.cacheScope ?? null },
        });
      }
    }
    inv.live = liveEntries;
    return inv;
  });

const loadAliases = (
  path: string | undefined,
): Effect.Effect<Record<string, string>, InputError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    if (path === undefined) return {};
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs
      .readFileString(path, "utf8")
      .pipe(Effect.mapError((failure) => new InputError({ message: `${path}: ${formatBoundaryError(failure)}` })));
    const doc = yield* parseTomlDocument(path, text);
    const table = doc.aliases === undefined ? {} : doc.aliases;
    if (!isRecord(table)) {
      return yield* new InputError({
        message: `${path}: [aliases] must map old names to new names`,
      });
    }
    const entries: Array<readonly [string, string]> = [];
    for (const [k, v] of Object.entries(table)) {
      if (!Predicate.isString(v)) {
        return yield* new InputError({
          message: `${path}: [aliases] must map old names to new names`,
        });
      }
      entries.push([k, v]);
    }
    return Object.fromEntries(entries);
  });

const finishReport = (
  inv: Inventory | null,
  rawFindings: ReadonlyArray<Finding>,
  opts: CommonOptions,
  revision: string,
  evaluated: ReadonlySet<string>,
  isTty: boolean,
): Effect.Effect<CliResult, InputError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const today = opts.today ?? todayIso();
    const skipped = RULE_LIST.filter((r) => !ruleAppliesTo(r, revision)).map((r) => r.id);
    const skippedSet = new Set(skipped);
    let findings: Array<Finding> = rawFindings.filter((f) => !skippedSet.has(f.rule));
    if (opts.waivers !== undefined) {
      const notRun = new Set<string>(skipped);
      for (const id of Object.keys(RULES)) {
        if (!evaluated.has(id)) notRun.add(id);
      }
      const waivers = yield* loadWaivers(opts.waivers, today);
      findings = applyWaivers(findings, waivers, today, notRun);
    }
    const gaps: Array<NotCheckedGap> = [];
    for (const gap of inv !== null ? notChecked(inv) : []) {
      const remaining = gap.rules.filter((r) => !skippedSet.has(r));
      if (remaining.length > 0) gaps.push({ ...gap, rules: remaining });
    }
    const stdout =
      opts.format === "json"
        ? toJson(inv, findings, revision, skipped, gaps)
        : toText(
            inv,
            findings,
            revision,
            skipped,
            gaps,
            opts.all ? 0 : 5,
            isTty && !Object.prototype.hasOwnProperty.call(process.env, "NO_COLOR"),
          );
    const failing = opts.failOn === "error" ? new Set(["error"]) : new Set(["error", "warning"]);
    const failed = findings.some((f) => !f.waived && failing.has(f.severity));
    return { exitCode: failed ? EXIT_FINDINGS : EXIT_OK, stdout: `${stdout}\n`, stderr: "" };
  });

export const runCli = (
  argv: ReadonlyArray<string>,
  isTty = Boolean(process.stdout.isTTY),
): Effect.Effect<CliResult, never, HttpClient.HttpClient | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const cmd = yield* parseArgs(argv);
    const upstream = loadUpstream();
    return yield* Match.value(cmd).pipe(
      Match.tag("Version", () =>
        Effect.succeed({ exitCode: EXIT_OK, stdout: `mcp-gateway-check ${VERSION}\n`, stderr: "" }),
      ),
      Match.tag("Help", ({ text, exitCode }) => Effect.succeed({ exitCode, stdout: `${text}\n`, stderr: "" })),
      Match.tag("Rules", ({ format, mcpRevision }) =>
        Effect.gen(function* () {
          const resolved = mcpRevision !== undefined ? yield* resolveRevision(upstream, mcpRevision) : undefined;
          const listed = RULE_LIST.filter((r) => resolved === undefined || ruleAppliesTo(r, resolved));
          if (format === "json") {
            return {
              exitCode: EXIT_OK,
              stdout: `${JSON.stringify(listed.map(ruleAsDict), null, 2)}\n`,
              stderr: "",
            };
          }
          const lines = listed.map((r) => {
            const kind = (r.checked ? "checked" : "manual").padEnd(8);
            const win = `${r.since}..${r.until ?? ""}`.padEnd(23);
            return `${r.id.padEnd(10)} ${r.level.padEnd(10)} ${kind} ${win} ${r.title}`;
          });
          return { exitCode: EXIT_OK, stdout: `${lines.join("\n")}\n`, stderr: "" };
        }),
      ),
      Match.tag("Check", ({ inputs, opts }) =>
        Effect.gen(function* () {
          const revision = yield* resolveRevision(upstream, opts.mcpRevision);
          const inv = yield* loadInventory(inputs, opts, revision);
          const checked = new Set(
            RULE_LIST.filter((r) => r.checked && !CHANGE_RULES.has(r.id) && !SYNC_RULES.has(r.id)).map((r) => r.id),
          );
          if (inv.live.length === 0) checked.delete("CHG-11");
          return yield* finishReport(inv, runChecks(inv), opts, revision, checked, isTty);
        }),
      ),
      Match.tag("Diff", ({ oldPath, newPath, mode, aliases, stripPrefix, opts }) =>
        Effect.gen(function* () {
          const revision = yield* resolveRevision(upstream, opts.mcpRevision);
          const oldInv = yield* loadInventory([oldPath], opts, revision);
          const newInv = yield* loadInventory([newPath], opts, revision);
          const findings =
            mode === "sync"
              ? diffSync(oldInv, newInv, stripPrefix)
              : diffChange(oldInv, newInv, yield* loadAliases(aliases));
          return yield* finishReport(
            null,
            findings,
            opts,
            revision,
            mode === "sync" ? SYNC_RULES : CHANGE_RULES,
            isTty,
          );
        }),
      ),
      Match.exhaustive,
    );
  }).pipe(
    Effect.catchTag("InputError", (err) =>
      Effect.succeed({
        exitCode: EXIT_INPUT,
        stdout: "",
        stderr: `mcp-gateway-check: ${err.message}\n`,
      }),
    ),
  );
