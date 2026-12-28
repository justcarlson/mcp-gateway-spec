import { Match, Predicate } from "effect";
import {
  type Group,
  type Inventory,
  type JsonRecord,
  type Tool,
  canonicalJson,
  charLen,
  isMetaTool,
  isRecord,
  isReviewedReadOnly,
  toolAnnotations,
  toolApproval,
  toolDescription,
  toolInputSchema,
  toolKind,
  toolLeaf,
  toolRef,
} from "./model.mts";
import { type Rule, RULES, isMandatory, ruleUrl } from "./rules.mts";

export const MAX_EXPOSED = 64;
export const TARGET_EXPOSED = 48;
export const TARGET_LEAF = 32;
export const MAX_GROUP_TOOLS = 10;
export const FLAT_TOOLS = 10;
export const FLAT_TOKENS = 10_000;
export const HARD_FLAT_TOOLS = 50;
export const HARD_FLAT_TOKENS = 25_000;
export const DESC_MIN = 80;
export const DESC_TARGET = 1_024;
export const DESC_MAX = 4_096;
export const FIRST_SENTENCE_MAX = 160;
export const GROUP_DESC_MAX = 300;
export const INSTR_TARGET = 2_048;
export const INSTR_MAX = 4_096;

const MCP_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const SNAKE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SLUG_PATTERN = "^[a-z][a-z0-9]{1,19}$";
const SLUG = new RegExp(SLUG_PATTERN);
const API_VERSION = /^v\d+(?:(?:alpha|beta)\d*)?$/;
const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;

const READ_VERBS = new Set([
  "get",
  "list",
  "search",
  "find",
  "read",
  "query",
  "fetch",
  "lookup",
  "resolve",
  "check",
  "count",
  "describe",
  "show",
  "browse",
  "preview",
  "inspect",
  "view",
  "summarize",
  "analyze",
  "compare",
  "validate",
  "verify",
  "status",
  "ping",
  "download",
  "export",
  "explain",
  "diff",
  "watch",
  "poll",
  "estimate",
  "calculate",
  "convert",
  "render",
  "translate",
  "transcribe",
  "extract",
  "scrape",
  "crawl",
  "map",
  "discover",
  "recommend",
  "suggest",
  "test",
]);

const WRITE_VERBS = new Set([
  "create",
  "add",
  "insert",
  "update",
  "set",
  "edit",
  "modify",
  "patch",
  "rename",
  "move",
  "copy",
  "upsert",
  "delete",
  "remove",
  "cancel",
  "archive",
  "unarchive",
  "restore",
  "send",
  "post",
  "reply",
  "publish",
  "upload",
  "import",
  "sync",
  "run",
  "execute",
  "start",
  "stop",
  "restart",
  "pause",
  "resume",
  "enable",
  "disable",
  "toggle",
  "approve",
  "reject",
  "request",
  "subscribe",
  "unsubscribe",
  "confirm",
  "schedule",
  "trigger",
  "install",
  "uninstall",
  "deploy",
  "build",
  "write",
  "append",
  "clear",
  "reset",
  "apply",
  "submit",
  "grant",
  "revoke",
  "invite",
  "assign",
  "unassign",
  "merge",
  "lock",
  "unlock",
  "block",
  "unblock",
  "purge",
  "drop",
  "destroy",
  "kill",
  "reboot",
  "shutdown",
  "wipe",
  "play",
  "queue",
  "skip",
  "mark",
  "accept",
  "decline",
  "like",
  "follow",
  "unfollow",
  "star",
  "unstar",
  "pin",
  "unpin",
  "save",
  "store",
  "push",
  "commit",
  "close",
  "reopen",
  "tag",
  "label",
  "comment",
  "transfer",
  "click",
  "type",
  "press",
  "fill",
  "drag",
]);

const OTHER_VERBS = new Set([
  "open",
  "refresh",
  "scan",
  "generate",
  "take",
  "capture",
  "select",
  "navigate",
  "hover",
  "evaluate",
  "review",
  "wait",
]);

const DESTRUCTIVE = new Set([
  "delete",
  "remove",
  "purge",
  "drop",
  "destroy",
  "kill",
  "wipe",
  "revoke",
  "uninstall",
  "reset",
  "clear",
]);

const VERBS = new Set([...READ_VERBS, ...WRITE_VERBS, ...OTHER_VERBS]);
const ACTION_PARAMS = new Set(["action", "method", "operation", "op", "mode", "command", "cmd"]);
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const SCHEMA_DATA = new Set(["enum", "const", "default", "examples"]);
const TOKEN_FIELDS = new Set(["name", "title", "description", "inputSchema", "outputSchema", "annotations"]);

const HIDDEN_DIRECTIVES: ReadonlyArray<RegExp> = [
  /ignore (?:all |any )?(?:previous|prior|above|earlier) (?:instructions|messages)/i,
  /<\s*\/?\s*(?:important|system|instructions?)\s*>/i,
  /do not (?:tell|inform|mention|show)(?: this)? (?:to )?the user/i,
  /\bsystem prompt\b/i,
  /before (?:using|calling) any other tool/i,
];

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\bbearer\s+[A-Za-z0-9._~+/-]{24,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const PRIVATE_ENDPOINTS =
  /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|lan|home\.arpa|corp)\b/i;
const READ_ONLY_CLAIM = /\bread[- ]only\b/i;
const APPROVAL_CLAIM = /\b(?:writes?|changes?|mutations?)\b[^.]{0,30}\b(?:ask|need|require)s?\b[^.]{0,15}\bapproval/i;
const CREDENTIAL_PARAM =
  /^(?:api[_-]?key|apikey|access[_-]?token|oauth[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|secret|client[_-]?secret|private[_-]?key|authorization|bearer)$/i;

const NUMBER_FMT = new Intl.NumberFormat("en-US");

export type Severity = "error" | "warning" | "info";

export interface Finding {
  readonly rule: string;
  readonly severity: Severity;
  readonly message: string;
  readonly group: string | null;
  readonly tool: string | null;
  readonly source: string | null;
  readonly heuristic: boolean;
  waived: boolean;
  waiverReason: string | null;
}

export interface FindingDict {
  readonly rule: string;
  readonly level: Rule["level"];
  readonly severity: Severity;
  readonly target: string;
  readonly group: string | null;
  readonly tool: string | null;
  readonly message: string;
  readonly heuristic: boolean;
  readonly url: string;
  readonly source?: string;
  readonly waived?: true;
  readonly waiver_reason?: string | null;
}

export interface NotCheckedGap {
  readonly rules: ReadonlyArray<string>;
  readonly count: number;
  readonly of: string;
  readonly reason: string;
}

export const pyRepr = (value: string): string =>
  value.includes("'") && !value.includes('"')
    ? `"${value.replaceAll("\\", "\\\\")}"`
    : `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

export const findingTarget = (f: Finding): string => {
  if (f.group && f.tool) return `${f.group}/${f.tool}`;
  return f.tool ?? f.group ?? "*";
};

export const findingAsDict = (f: Finding): FindingDict => {
  const rule = RULES[f.rule];
  const level = rule ? rule.level : "MUST";
  const url = rule ? ruleUrl(rule) : "";
  return {
    rule: f.rule,
    level,
    severity: f.severity,
    target: findingTarget(f),
    group: f.group,
    tool: f.tool,
    message: f.message,
    heuristic: f.heuristic,
    url,
    ...(f.source ? { source: f.source } : {}),
    ...(f.waived ? { waived: true as const, waiver_reason: f.waiverReason } : {}),
  };
};

const defaultSeverity = (rule: Rule, heuristic: boolean): Severity =>
  Match.value(rule.level).pipe(
    Match.when("MUST", (): Severity => (heuristic ? "warning" : "error")),
    Match.when("MUST NOT", (): Severity => (heuristic ? "warning" : "error")),
    Match.when("SHOULD", (): Severity => (heuristic ? "info" : "warning")),
    Match.when("SHOULD NOT", (): Severity => (heuristic ? "info" : "warning")),
    Match.when("MAY", (): Severity => "info"),
    Match.exhaustive,
  );

export const makeFinding = (
  ruleId: string,
  message: string,
  opts?: {
    readonly tool?: Tool | undefined;
    readonly group?: string | null | undefined;
    readonly heuristic?: boolean | undefined;
    readonly source?: string | null | undefined;
    readonly severity?: Severity | undefined;
  },
): Finding => {
  const rule = RULES[ruleId];
  const heuristic = opts?.heuristic ?? false;
  const severity = opts?.severity ?? (rule ? defaultSeverity(rule, heuristic) : "error");
  return {
    rule: ruleId,
    severity,
    message,
    group: opts?.tool ? opts.tool.group : (opts?.group ?? null),
    tool: opts?.tool ? opts.tool.name : null,
    source: opts?.tool ? opts.tool.source : (opts?.source ?? null),
    heuristic,
    waived: false,
    waiverReason: null,
  };
};

export const words = (name: string): Array<string> => {
  const spaced = name.replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return spaced
    .split(/[\s_.-]+/)
    .filter((w) => w.length > 0)
    .map((w) => w.toLowerCase());
};

export const firstSentence = (text: string): string => {
  const trimmed = text.trim();
  const match = /(?<=[.!?])\s|\n/.exec(trimmed);
  return match ? trimmed.slice(0, match.index).trim() : trimmed;
};

export const tokens = (tool: Tool): number => {
  const keep: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(tool.raw)) {
    if (TOKEN_FIELDS.has(key)) keep[key] = value;
  }
  return Math.floor(charLen(canonicalJson(keep)) / 4);
};

const getProperties = (schema: unknown): JsonRecord =>
  isRecord(schema) && isRecord(schema.properties) ? schema.properties : {};

const walkSchema = (schema: unknown): Array<readonly [string, unknown]> => {
  const pairs: Array<readonly [string, unknown]> = [];
  const stack: Array<unknown> = [schema];
  while (stack.length > 0) {
    const node = stack.pop();
    if (isRecord(node)) {
      for (const [key, value] of Object.entries(node)) {
        pairs.push([key, value]);
        if (SCHEMA_MAPS.has(key) && isRecord(value)) {
          stack.push(...Object.values(value));
        } else if (!SCHEMA_DATA.has(key)) {
          stack.push(value);
        }
      }
    } else if (Array.isArray(node)) {
      stack.push(...node);
    }
  }
  return pairs;
};

const nameStyle = (name: string): "snake_case" | "kebab-case" | "camelCase" | null => {
  if (name.includes("_") && name === name.toLowerCase()) return "snake_case";
  if (name.includes("-")) return "kebab-case";
  const first = name[0];
  if (
    first !== undefined &&
    /[a-z][A-Z]/.test(name) &&
    first === first.toLowerCase() &&
    first !== first.toUpperCase()
  ) {
    return "camelCase";
  }
  return null;
};

const isPassthrough = (inv: Inventory, tool: Tool): boolean => {
  if (!tool.group) return false;
  const group = inv.groups.get(tool.group);
  return (
    group !== undefined &&
    group.tools.length > 1 &&
    group.tools.every((t) => inv.metaTools.includes(toolLeaf(t).toLowerCase()))
  );
};

const checkTextHazards = (
  text: string,
  opts: {
    readonly tool?: Tool | undefined;
    readonly group?: string | null | undefined;
    readonly source?: string | null | undefined;
  },
): Array<Finding> => {
  const out: Array<Finding> = [];
  for (const pattern of HIDDEN_DIRECTIVES) {
    const match = pattern.exec(text);
    if (match) {
      out.push(
        makeFinding("DESC-7", `possible hidden directive: ${pyRepr(match[0])}`, {
          ...opts,
          heuristic: true,
        }),
      );
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) {
      out.push(makeFinding("DESC-7", "possible secret in metadata", opts));
    }
  }
  const ep = PRIVATE_ENDPOINTS.exec(text);
  if (ep) {
    out.push(
      makeFinding("DESC-7", `private endpoint in metadata: ${pyRepr(ep[0])}`, {
        ...opts,
        heuristic: true,
      }),
    );
  }
  return out;
};

const checkNaming = (inv: Inventory, tool: Tool): Array<Finding> => {
  const out: Array<Finding> = [];
  const rawName = Predicate.isString(tool.raw.name) ? tool.raw.name : "";
  if (!MCP_NAME.test(rawName)) {
    out.push(
      makeFinding("NAME-1", `name ${pyRepr(rawName)} is not 1-128 characters of [A-Za-z0-9_.-]`, {
        tool,
      }),
    );
  }
  if (isMetaTool(inv, tool)) return out;
  const leaf = toolLeaf(tool);
  const segments = tool.name.split(".");
  if (!SNAKE.test(leaf)) {
    out.push(makeFinding("NAME-3", `${pyRepr(leaf)} is not snake_case`, { tool }));
  }
  for (const seg of segments.slice(0, -1)) {
    if (!IDENT.test(seg)) {
      out.push(makeFinding("NAME-3", `namespace segment ${pyRepr(seg)} is not an identifier`, { tool }));
    }
  }
  const versioned = segments.filter((seg) => {
    const w = words(seg);
    return w[0] !== undefined && API_VERSION.test(w[0]);
  });
  if (versioned.length > 0) {
    out.push(
      makeFinding("NAME-11", `${versioned.map(pyRepr).join(", ")} starts with an upstream API version`, { tool }),
    );
  }
  let leafWords = words(leaf);
  if (leafWords[0] !== undefined && API_VERSION.test(leafWords[0])) {
    leafWords = leafWords.slice(1);
  }
  if (tool.group) {
    const slugJoined = words(tool.group).join("");
    for (let k = 1; k < leafWords.length; k++) {
      if (leafWords.slice(0, k).join("") === slugJoined) {
        leafWords = leafWords.slice(k);
        out.push(makeFinding("NAME-7", `${pyRepr(leaf)} starts with the group slug ${pyRepr(tool.group)}`, { tool }));
        break;
      }
    }
  }
  const firstWord = leafWords[0];
  if (firstWord !== undefined && !VERBS.has(firstWord) && leafWords.length > 1) {
    out.push(
      makeFinding("NAME-4", `${pyRepr(leaf)} does not start with a known verb`, {
        tool,
        heuristic: true,
      }),
    );
  }
  if (
    (inv.metaTools.includes(leaf) || (tool.group !== null && inv.metaTools.includes(leaf.toLowerCase()))) &&
    !isPassthrough(inv, tool)
  ) {
    out.push(makeFinding("NAME-8", `${pyRepr(leaf)} reuses a meta-tool name (${inv.metaTools.join(", ")})`, { tool }));
  }
  const exposedLen = charLen(tool.exposed);
  const leafLen = charLen(leaf);
  if (exposedLen > MAX_EXPOSED) {
    out.push(
      makeFinding("NAME-5", `exposed name ${pyRepr(tool.exposed)} is ${exposedLen} characters (max ${MAX_EXPOSED})`, {
        tool,
      }),
    );
  } else if (exposedLen > TARGET_EXPOSED) {
    out.push(
      makeFinding(
        "NAME-6",
        `exposed name ${pyRepr(tool.exposed)} is ${exposedLen} characters (target ${TARGET_EXPOSED})`,
        { tool },
      ),
    );
  } else if (leafLen > TARGET_LEAF) {
    out.push(
      makeFinding("NAME-6", `tool name ${pyRepr(leaf)} is ${leafLen} characters (target ${TARGET_LEAF})`, { tool }),
    );
  }
  const ann = toolAnnotations(tool);
  const title = tool.raw.title || ann.title;
  if (!(Predicate.isString(title) && title.trim().length > 0)) {
    out.push(makeFinding("NAME-10", "no title", { tool }));
  }
  return out;
};

const checkDescription = (tool: Tool): Array<Finding> => {
  const out: Array<Finding> = [];
  const rawDesc = toolDescription(tool);
  const desc = rawDesc.trim();
  if (!desc) {
    out.push(makeFinding("DESC-1", "no description", { tool }));
  } else {
    const n = charLen(desc);
    if (n > DESC_MAX) {
      out.push(makeFinding("DESC-3", `description is ${n} characters (max ${DESC_MAX})`, { tool }));
    } else if (n > DESC_TARGET || n < DESC_MIN) {
      out.push(makeFinding("DESC-2", `description is ${n} characters (target ${DESC_MIN}-${DESC_TARGET})`, { tool }));
    }
    const firstLen = charLen(firstSentence(desc));
    if (firstLen > FIRST_SENTENCE_MAX) {
      out.push(makeFinding("DESC-4", `first sentence is ${firstLen} characters (max ${FIRST_SENTENCE_MAX})`, { tool }));
    }
  }
  const titleText = Predicate.isString(tool.raw.title) ? tool.raw.title : "";
  out.push(...checkTextHazards(`${rawDesc} ${titleText}`, { tool }));
  if (READ_ONLY_CLAIM.test(desc)) {
    const ann = toolAnnotations(tool);
    if (ann.readOnlyHint === false || ann.destructiveHint === true) {
      out.push(
        makeFinding("DESC-8", "description says read-only but readOnlyHint is false", {
          tool,
          heuristic: true,
        }),
      );
    } else if (toolApproval(tool) === "required" && ann.readOnlyHint !== true) {
      out.push(
        makeFinding("DESC-8", "description says read-only but the gateway requires approval", {
          tool,
          heuristic: true,
        }),
      );
    } else if (toolKind(tool) === "mutation") {
      out.push(
        makeFinding("DESC-8", "description says read-only but the gateway classes it as a mutation", {
          tool,
          heuristic: true,
        }),
      );
    }
  }
  return out;
};

const checkSchema = (tool: Tool): Array<Finding> => {
  const out: Array<Finding> = [];
  const schema = toolInputSchema(tool);
  if (!isRecord(schema) || schema.type !== "object") {
    out.push(makeFinding("SCHEMA-1", 'inputSchema is missing or its type is not "object"', { tool }));
    return out;
  }
  const props = getProperties(schema);
  const propKeys = Object.keys(props);
  if (propKeys.length === 0 && !schema.anyOf && !schema.oneOf && schema.additionalProperties !== false) {
    out.push(
      makeFinding("SCHEMA-2", "no-argument tool does not set additionalProperties: false", {
        tool,
      }),
    );
  }
  const undocumented = propKeys.filter((k) => {
    const v = props[k];
    return !(isRecord(v) && Boolean(v.description));
  });
  if (undocumented.length > 0) {
    const shown = undocumented.slice(0, 5).join(", ") + (undocumented.length > 5 ? " ..." : "");
    out.push(
      makeFinding("SCHEMA-3", `${undocumented.length} of ${propKeys.length} properties lack a description: ${shown}`, {
        tool,
      }),
    );
  }
  const walked = walkSchema(schema);
  if (walked.some(([k]) => k === "$ref" || k === "$defs" || k === "definitions")) {
    out.push(makeFinding("SCHEMA-5", "inputSchema uses $ref or $defs", { tool }));
  }
  const creds: Array<string> = [];
  for (const [nodeKey, node] of walked) {
    if (nodeKey === "properties" && isRecord(node)) {
      for (const key of Object.keys(node)) {
        if (CREDENTIAL_PARAM.test(key)) creds.push(key);
      }
    }
  }
  if (creds.length > 0) {
    creds.sort();
    out.push(
      makeFinding("SCHEMA-7", `input exposes credential parameters: ${creds.join(", ")}`, {
        tool,
        heuristic: true,
      }),
    );
  }
  for (const [key, spec] of Object.entries(props)) {
    if (ACTION_PARAMS.has(key.toLowerCase()) && isRecord(spec) && Array.isArray(spec.enum)) {
      const values = spec.enum.map((v) => String(v));
      const reads = values.filter((v) => {
        const w = words(v)[0];
        return w !== undefined && READ_VERBS.has(w);
      });
      const writes = values.filter((v) => {
        const w = words(v)[0];
        return w !== undefined && WRITE_VERBS.has(w);
      });
      if (reads.length > 0 && writes.length > 0) {
        out.push(
          makeFinding(
            "GRP-6",
            `${pyRepr(key)} mixes reads (${reads.slice(0, 3).join(", ")}) and writes (${writes.slice(0, 3).join(", ")})`,
            { tool, heuristic: true },
          ),
        );
      }
    }
  }
  return out;
};

const isWriteOnlyVerb = (verb: string): boolean => WRITE_VERBS.has(verb) && !READ_VERBS.has(verb);

const checkAnnotations = (tool: Tool): Array<Finding> => {
  const out: Array<Finding> = [];
  const ann = toolAnnotations(tool);
  const missing = HINTS.filter((h) => !Predicate.isBoolean(ann[h]));
  if (missing.length > 0) {
    out.push(makeFinding("ANN-1", `missing hints: ${missing.join(", ")}`, { tool }));
  }
  const readOnly = ann.readOnlyHint === true;
  const leafWords = words(toolLeaf(tool));
  const verb = leafWords[0] ?? "";
  if (isReviewedReadOnly(tool)) {
    if (readOnly && ann.destructiveHint === true) {
      out.push(
        makeFinding("ANN-2", "upstream sets readOnlyHint and destructiveHint; the gateway reviewed it as a read", {
          tool,
          heuristic: true,
          severity: "info",
        }),
      );
    } else if (ann.destructiveHint === true || ann.readOnlyHint === false) {
      out.push(
        makeFinding(
          "ANN-2",
          "the gateway reviewed it as a read, but upstream hints declare writes; confirm the review",
          {
            tool,
            heuristic: true,
            severity: "warning",
          },
        ),
      );
    }
    return out;
  }
  if (readOnly && ann.destructiveHint === true) {
    out.push(makeFinding("ANN-2", "readOnlyHint and destructiveHint are both true", { tool }));
  } else if (readOnly && (isWriteOnlyVerb(verb) || leafWords.some((w) => DESTRUCTIVE.has(w)))) {
    out.push(
      makeFinding("ANN-2", `readOnlyHint is true but the name suggests a write (${pyRepr(verb)})`, {
        tool,
        heuristic: true,
      }),
    );
  }
  if (toolApproval(tool) === "none") {
    const kind = toolKind(tool);
    if (kind === "mutation") {
      out.push(
        makeFinding("ANN-4", "runs without approval but the gateway classes it as a mutation", {
          tool,
        }),
      );
    } else if (ann.destructiveHint === true || ann.readOnlyHint === false) {
      out.push(makeFinding("ANN-4", "runs without approval but its hints declare writes", { tool }));
    } else if (kind === null && !readOnly) {
      out.push(makeFinding("ANN-4", "runs without approval but nothing classifies it as a read", { tool }));
    } else if (!readOnly && (isWriteOnlyVerb(verb) || leafWords.some((w) => DESTRUCTIVE.has(w)))) {
      out.push(
        makeFinding("ANN-4", `runs without approval but the name suggests a write (${pyRepr(verb)})`, {
          tool,
          heuristic: true,
        }),
      );
    }
  }
  return out;
};

export const checkTool = (inv: Inventory, tool: Tool): Array<Finding> => [
  ...checkNaming(inv, tool),
  ...checkDescription(tool),
  ...checkSchema(tool),
  ...checkAnnotations(tool),
];

export const checkGroup = (_inv: Inventory, group: Group): Array<Finding> => {
  const out: Array<Finding> = [];
  const src = group.source;
  if (!SLUG.test(group.slug)) {
    out.push(
      makeFinding("GRP-2", `slug ${pyRepr(group.slug)} does not match ${SLUG_PATTERN}`, {
        group: group.slug,
        source: src,
      }),
    );
  }
  if (group.tools.length > MAX_GROUP_TOOLS) {
    out.push(
      makeFinding("GRP-4", `${group.tools.length} tools (target <= ${MAX_GROUP_TOOLS})`, {
        group: group.slug,
        source: src,
      }),
    );
  }
  if (group.hasMetadata) {
    const rawDesc = group.description ?? "";
    const desc = rawDesc.trim();
    const gDescLen = charLen(desc);
    if (!desc) {
      out.push(makeFinding("DESC-9", "group has no description", { group: group.slug, source: src }));
    } else if (gDescLen > GROUP_DESC_MAX) {
      out.push(
        makeFinding("DESC-10", `group description is ${gDescLen} characters (max ${GROUP_DESC_MAX})`, {
          group: group.slug,
          source: src,
        }),
      );
    }
    out.push(
      ...checkTextHazards(`${desc} ${group.instructions ?? ""}`, {
        group: group.slug,
        source: src,
      }),
    );
    if (
      desc &&
      APPROVAL_CLAIM.test(desc) &&
      group.tools.length > 0 &&
      group.tools.every((t) => {
        const ann = toolAnnotations(t);
        const approval = toolApproval(t);
        return ann.readOnlyHint === true || approval === "none" || (approval === null && toolKind(t) === "query");
      })
    ) {
      out.push(
        makeFinding("DESC-8", "group description mentions approval for writes, but no tool needs approval", {
          group: group.slug,
          heuristic: true,
          source: src,
        }),
      );
    }
    const instr = (group.instructions ?? "").trim();
    const instrLen = charLen(instr);
    if (instrLen > INSTR_MAX) {
      out.push(
        makeFinding("DESC-12", `instructions are ${instrLen} characters (max ${INSTR_MAX})`, {
          group: group.slug,
          source: src,
        }),
      );
    } else if (instrLen > INSTR_TARGET) {
      out.push(
        makeFinding("DESC-11", `instructions are ${instrLen} characters (target ${INSTR_TARGET})`, {
          group: group.slug,
          source: src,
        }),
      );
    }
  }
  const styles = new Map<string, number>();
  for (const tool of group.tools) {
    for (const key of Object.keys(getProperties(toolInputSchema(tool)))) {
      const style = nameStyle(key);
      if (style !== null) styles.set(style, (styles.get(style) ?? 0) + 1);
    }
  }
  if (styles.size > 1) {
    const mix = [...styles.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([s, n]) => `${s} x${n}`)
      .join(", ");
    out.push(
      makeFinding("SCHEMA-4", `parameter names mix styles: ${mix}`, {
        group: group.slug,
        source: src,
      }),
    );
  }
  return out;
};

export const checkView = (inv: Inventory): Array<Finding> => {
  const out: Array<Finding> = [];
  const seen = new Map<string, Array<Tool>>();
  for (const tool of inv.tools) {
    const key = (inv.namespace === "path" ? `${tool.group}.${tool.name}` : tool.exposed).toLowerCase();
    const list = seen.get(key) ?? [];
    list.push(tool);
    seen.set(key, list);
  }
  for (const dupes of seen.values()) {
    const first = dupes[0];
    if (dupes.length > 1 && first !== undefined) {
      const names = [...new Set(dupes.map(toolRef))].sort().join(", ");
      out.push(
        makeFinding("NAME-2", `${dupes.length} tools share a name (ignoring case): ${names}`, {
          tool: first,
        }),
      );
    }
  }
  if (inv.discovery === "flat") {
    const count = inv.tools.length;
    const total = inv.tools.reduce((acc, t) => acc + tokens(t), 0);
    if (count > HARD_FLAT_TOOLS || total > HARD_FLAT_TOKENS) {
      out.push(
        makeFinding(
          "DISC-2",
          `flat view has ${count} tools and ~${NUMBER_FMT.format(total)} tokens of definitions (limit ${HARD_FLAT_TOOLS} tools / ${NUMBER_FMT.format(HARD_FLAT_TOKENS)} tokens)`,
        ),
      );
    } else if (count > FLAT_TOOLS || total > FLAT_TOKENS) {
      out.push(
        makeFinding(
          "DISC-1",
          `flat view has ${count} tools and ~${NUMBER_FMT.format(total)} tokens of definitions (target ${FLAT_TOOLS} tools / ${NUMBER_FMT.format(FLAT_TOKENS)} tokens)`,
        ),
      );
    }
  }
  return out;
};

export const checkLive = (inv: Inventory): Array<Finding> => {
  const out: Array<Finding> = [];
  for (const entry of inv.live) {
    if (entry.mode !== "stateless") continue;
    const missing: Array<string> = [];
    if (entry.cache.ttlMs === undefined || entry.cache.ttlMs === null) missing.push("ttlMs");
    if (entry.cache.cacheScope === undefined || entry.cache.cacheScope === null) missing.push("cacheScope");
    if (missing.length > 0) {
      out.push(makeFinding("CHG-11", `${entry.url ?? ""}: tools/list result has no ${missing.join(" or ")}`));
    }
  }
  return out;
};

export const notChecked = (inv: Inventory): Array<NotCheckedGap> => {
  const out: Array<NotCheckedGap> = [];
  const tools = inv.tools.filter((t) => toolApproval(t) === null && !isReviewedReadOnly(t) && !isMetaTool(inv, t));
  if (tools.length > 0) {
    out.push({ rules: ["ANN-4"], count: tools.length, of: "tools", reason: "no approval field" });
  }
  const groups = [...inv.groups.values()].filter((g) => g.hasMetadata && !g.instructionsKnown);
  if (groups.length > 0) {
    out.push({
      rules: ["DESC-11", "DESC-12"],
      count: groups.length,
      of: "groups",
      reason: "no instruction text",
    });
  }
  return out;
};

export const runChecks = (inv: Inventory): Array<Finding> => {
  const out: Array<Finding> = [];
  for (const tool of inv.tools) {
    out.push(...checkTool(inv, tool));
  }
  for (const group of inv.groups.values()) {
    out.push(...checkGroup(inv, group));
  }
  out.push(...checkView(inv));
  out.push(...checkLive(inv));
  return out;
};

export { isMandatory };
