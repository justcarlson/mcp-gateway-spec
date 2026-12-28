import { Effect, FileSystem, Path, Predicate, Schema } from "effect";
import { InputError, formatBoundaryError } from "./errors.mts";

export const DEFAULT_META_TOOLS: ReadonlyArray<string> = ["search", "describe", "call", "execute", "resume", "skills"];
export const DEFAULT_SEPARATOR = "_";

export type Namespace = "path" | "prefix" | "file" | "none";
export type NamespaceOption = "auto" | Namespace;
export type Discovery = "flat" | "progressive" | "code";
export type DiscoveryOption = "auto" | Discovery;
export type ToolApproval = "required" | "none" | null;
export type ToolKind = "query" | "mutation" | null;

export type JsonRecord = Readonly<Record<string, unknown>>;

export interface LiveMeta {
  readonly url?: string;
  readonly protocol: string;
  readonly mode: "stateless" | "session";
  readonly cache: Readonly<{ readonly ttlMs?: unknown; readonly cacheScope?: unknown }>;
}

export interface Tool {
  readonly raw: JsonRecord;
  readonly group: string | null;
  readonly name: string;
  readonly exposed: string;
  readonly source: string | null;
}

export interface Group {
  readonly slug: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly instructions: string | null;
  readonly source: string | null;
  readonly hasMetadata: boolean;
  readonly instructionsKnown: boolean;
  readonly tools: Array<Tool>;
}

export interface Inventory {
  readonly namespace: Namespace;
  discovery: Discovery;
  readonly tools: Array<Tool>;
  readonly groups: Map<string, Group>;
  readonly metaTools: ReadonlyArray<string>;
  readonly separator: string;
  skipped: Array<string>;
  live: Array<LiveMeta>;
}

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonString = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String));

export const charLen = (value: string): number => Array.from(value).length;

const isAsciiDigit = (code: number): boolean => code >= 48 && code <= 57;

const parseExactJson = (text: string): unknown => {
  let i = 0;
  const n = text.length;
  const skipWs = (): void => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c !== 32 && c !== 10 && c !== 13 && c !== 9) break;
      i++;
    }
  };
  const parseString = (): string => {
    const start = i++;
    while (i < n) {
      const c = text.charCodeAt(i++);
      if (c === 92) i++;
      else if (c === 34) return decodeJsonString(text.slice(start, i));
    }
    return decodeJsonString(text.slice(start));
  };
  const parseNumber = (): number | bigint => {
    const start = i;
    if (text.charCodeAt(i) === 45) i++;
    while (i < n && isAsciiDigit(text.charCodeAt(i))) i++;
    let isFloat = false;
    if (text.charCodeAt(i) === 46) {
      isFloat = true;
      i++;
      while (i < n && isAsciiDigit(text.charCodeAt(i))) i++;
    }
    const exp = text.charCodeAt(i);
    if (exp === 101 || exp === 69) {
      isFloat = true;
      i++;
      const sign = text.charCodeAt(i);
      if (sign === 43 || sign === 45) i++;
      while (i < n && isAsciiDigit(text.charCodeAt(i))) i++;
    }
    const raw = text.slice(start, i);
    if (!isFloat) {
      const num = Number(raw);
      return Number.isSafeInteger(num) ? num : BigInt(raw);
    }
    return Number(raw);
  };
  const parseValue = (): unknown => {
    skipWs();
    const c = text.charCodeAt(i);
    if (c === 34) return parseString();
    if (c === 123) {
      i++;
      const obj: Record<string, unknown> = {};
      skipWs();
      if (text.charCodeAt(i) === 125) {
        i++;
        return obj;
      }
      for (;;) {
        skipWs();
        const key = parseString();
        skipWs();
        i++;
        Object.defineProperty(obj, key, { value: parseValue(), enumerable: true, writable: true, configurable: true });
        skipWs();
        if (text.charCodeAt(i) === 125) {
          i++;
          return obj;
        }
        i++;
      }
    }
    if (c === 91) {
      i++;
      const arr: Array<unknown> = [];
      skipWs();
      if (text.charCodeAt(i) === 93) {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(parseValue());
        skipWs();
        if (text.charCodeAt(i) === 93) {
          i++;
          return arr;
        }
        i++;
      }
    }
    if (c === 116) {
      i += 4;
      return true;
    }
    if (c === 102) {
      i += 5;
      return false;
    }
    if (c === 110) {
      i += 4;
      return null;
    }
    return parseNumber();
  };
  return parseValue();
};

export const decodeJsonExact = (text: string): Effect.Effect<unknown, Schema.SchemaError> =>
  decodeJsonUnknown(text).pipe(Effect.map((parsed) => (/\d{16}/.test(text) ? parseExactJson(text) : parsed)));

export const isRecord = (value: unknown): value is JsonRecord => Predicate.isObject(value) && !Array.isArray(value);

export const canonicalJson = (value: unknown): string => {
  if (value === undefined) return "null";
  if (Predicate.isBigInt(value)) return value.toString();
  if (value === null || Predicate.isBoolean(value) || Predicate.isNumber(value) || Predicate.isString(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

export const stringifyJsonPretty = (value: unknown, level = 0): string => {
  if (value === undefined) return "null";
  if (Predicate.isBigInt(value)) return value.toString();
  if (value === null || Predicate.isBoolean(value) || Predicate.isNumber(value) || Predicate.isString(value)) {
    return JSON.stringify(value);
  }
  const pad = "  ".repeat(level);
  const inner = "  ".repeat(level + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map((item) => `${inner}${stringifyJsonPretty(item, level + 1)}`).join(",\n")}\n${pad}]`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${stringifyJsonPretty(v, level + 1)}`).join(",\n")}\n${pad}}`;
  }
  return JSON.stringify(value);
};

export const toolLeaf = (tool: Tool): string => {
  const idx = tool.name.lastIndexOf(".");
  return idx === -1 ? tool.name : tool.name.slice(idx + 1);
};

export const toolRef = (tool: Tool): string => (tool.group ? `${tool.group}/${tool.name}` : tool.name);

export const toolDescription = (tool: Tool): string => {
  const value = tool.raw.description;
  return Predicate.isString(value) ? value : "";
};

export const toolAnnotations = (tool: Tool): JsonRecord => {
  const value = tool.raw.annotations;
  return isRecord(value) ? value : {};
};

export const toolInputSchema = (tool: Tool): unknown => tool.raw.inputSchema;

export const toolApproval = (tool: Tool): ToolApproval => {
  const value = tool.raw.approval;
  return value === "required" || value === "none" ? value : null;
};

export const toolKind = (tool: Tool): ToolKind => {
  const value = tool.raw.kind;
  if (value === "query" || value === "mutation") return value;
  if (Predicate.isBoolean(tool.raw.readOnly)) {
    return tool.raw.readOnly ? "query" : "mutation";
  }
  return null;
};

export const isReviewedReadOnly = (tool: Tool): boolean =>
  tool.raw.kindConfirmed === true && toolKind(tool) === "query";

export const isMetaTool = (inv: Inventory, tool: Tool): boolean =>
  inv.discovery !== "flat" && tool.group === null && inv.metaTools.includes(tool.name);

const makeGroup = (
  slug: string,
  opts?: Partial<{
    readonly title: string | null;
    readonly description: string | null;
    readonly instructions: string | null;
    readonly source: string | null;
    readonly hasMetadata: boolean;
    readonly instructionsKnown: boolean;
  }>,
): Group => ({
  slug,
  title: opts?.title ?? null,
  description: opts?.description ?? null,
  instructions: opts?.instructions ?? null,
  source: opts?.source ?? null,
  hasMetadata: opts?.hasMetadata ?? false,
  instructionsKnown: opts?.instructionsKnown ?? true,
  tools: [],
});

const optString = (value: unknown): string | null => (Predicate.isString(value) ? value : null);

export const extractTools = (doc: unknown): ReadonlyArray<JsonRecord> | null => {
  if (Array.isArray(doc)) {
    const looksLikeTool =
      doc.length > 0 &&
      doc.every(
        (item) =>
          isRecord(item) && "name" in item && ("inputSchema" in item || "description" in item || "annotations" in item),
      );
    return looksLikeTool ? doc.filter(isRecord) : null;
  }
  if (!isRecord(doc)) return null;
  const target = isRecord(doc.result) ? doc.result : doc;
  const tools = target.tools;
  if (Array.isArray(tools) && tools.every(isRecord)) return tools;
  return null;
};

export const groupMetadata = (doc: unknown): Group | null => {
  if (!isRecord(doc) || !Array.isArray(doc.tools)) return null;
  if (isRecord(doc.group) && Predicate.isString(doc.group.slug)) {
    const g = doc.group;
    const slug = g.slug;
    if (!Predicate.isString(slug)) return null;
    return makeGroup(slug, {
      title: optString(g.title),
      description: optString(g.description),
      instructions: optString(g.instructions),
      source: optString(g.source),
      hasMetadata: true,
    });
  }
  if (Predicate.isString(doc.slug)) {
    const routers = Array.isArray(doc.routers) ? doc.routers : [];
    const root = routers.find((r): r is JsonRecord => isRecord(r) && r.path === "") ?? {};
    return makeGroup(doc.slug, {
      title: optString(root.title) ?? optString(doc.name),
      description: optString(root.description),
      instructions: optString(doc.instructions),
      source: optString(doc.source),
      hasMetadata: true,
      instructionsKnown: Object.prototype.hasOwnProperty.call(doc, "instructions"),
    });
  }
  return null;
};

export const buildInventory = (
  docs: ReadonlyArray<readonly [string, unknown]>,
  namespaceOpt: NamespaceOption = "auto",
  separator: string = DEFAULT_SEPARATOR,
  metaTools: ReadonlyArray<string> = DEFAULT_META_TOOLS,
  discoveryOpt: DiscoveryOption = "auto",
): Effect.Effect<Inventory, InputError> =>
  Effect.gen(function* () {
    const parsed: Array<{
      readonly label: string;
      readonly meta: Group | null;
      readonly tools: ReadonlyArray<JsonRecord>;
    }> = [];
    const skipped: Array<string> = [];
    for (const [label, doc] of docs) {
      const meta = groupMetadata(doc);
      const tools = extractTools(doc);
      if (tools === null) {
        skipped.push(label);
        continue;
      }
      parsed.push({ label, meta, tools });
    }
    if (parsed.length === 0) {
      return yield* new InputError({ message: "no tools/list data found in the input" });
    }
    const namespace: Namespace =
      namespaceOpt === "auto"
        ? parsed.every((p) => p.meta !== null)
          ? "path"
          : parsed.length > 1
            ? "file"
            : "none"
        : namespaceOpt;

    const inv: Inventory = {
      namespace,
      discovery: "flat",
      tools: [],
      groups: new Map(),
      metaTools,
      separator,
      skipped,
      live: [],
    };

    for (const { label, meta, tools } of parsed) {
      let groupSlug: string | null = null;
      if (namespace === "path") {
        if (meta === null) {
          return yield* new InputError({
            message: `${label}: path mode needs group documents (slug + tools)`,
          });
        }
        groupSlug = meta.slug;
        if (!inv.groups.has(groupSlug)) inv.groups.set(groupSlug, meta);
      } else if (namespace === "file") {
        groupSlug = label;
        if (!inv.groups.has(label)) inv.groups.set(label, makeGroup(label));
      }
      for (const raw of tools) {
        const name = raw.name;
        if (!Predicate.isString(name)) {
          return yield* new InputError({ message: `${label}: tool without a string name` });
        }
        const source = optString(raw.source) ?? meta?.source ?? null;
        let tool: Tool;
        if (namespace === "path" || namespace === "file") {
          const flat = name.replaceAll(".", separator);
          tool = {
            raw,
            group: groupSlug,
            name,
            exposed: `${groupSlug}${separator}${flat}`,
            source,
          };
        } else if (namespace === "prefix" && name.includes(separator)) {
          const idx = name.indexOf(separator);
          const prefix = name.slice(0, idx);
          const rest = name.slice(idx + separator.length);
          if (!inv.groups.has(prefix)) inv.groups.set(prefix, makeGroup(prefix));
          tool = { raw, group: prefix, name: rest, exposed: name, source };
        } else {
          tool = { raw, group: null, name, exposed: name, source };
        }
        inv.tools.push(tool);
        if (tool.group !== null) {
          const existing = inv.groups.get(tool.group) ?? makeGroup(tool.group);
          existing.tools.push(tool);
          inv.groups.set(tool.group, existing);
        }
      }
    }

    if (discoveryOpt === "auto") {
      if (namespace === "path") {
        inv.discovery = "progressive";
      } else {
        const top = new Set(inv.tools.filter((t) => t.group === null).map((t) => t.name));
        const metaHits = ["search", "describe", "call", "execute"].filter((m) => top.has(m)).length;
        inv.discovery = metaHits >= 2 ? "progressive" : "flat";
      }
    } else {
      inv.discovery = discoveryOpt;
    }
    return inv;
  });

const walkJsonFiles = (
  fs: FileSystem.FileSystem,
  pathMod: Path.Path,
  dir: string,
): Effect.Effect<Array<string>, InputError> =>
  Effect.gen(function* () {
    const entries = yield* fs
      .readDirectory(dir)
      .pipe(Effect.mapError((failure) => new InputError({ message: `${dir}: ${formatBoundaryError(failure)}` })));
    const out: Array<string> = [];
    for (const entry of entries) {
      const full = pathMod.join(dir, entry);
      const info = yield* fs
        .stat(full)
        .pipe(Effect.mapError((failure) => new InputError({ message: `${full}: ${formatBoundaryError(failure)}` })));
      if (info.type === "Directory") {
        const nested = yield* walkJsonFiles(fs, pathMod, full);
        out.push(...nested);
      } else if (info.type === "File" && entry.endsWith(".json")) {
        out.push(full);
      }
    }
    return out.sort();
  });

const fileStem = (pathMod: Path.Path, filePath: string): string => {
  const base = pathMod.basename(filePath);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
};

export const loadPath = (
  targetPath: string,
): Effect.Effect<Array<readonly [string, unknown]>, InputError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    const exists = yield* fs
      .exists(targetPath)
      .pipe(
        Effect.mapError((failure) => new InputError({ message: `${targetPath}: ${formatBoundaryError(failure)}` })),
      );
    if (!exists) {
      return yield* new InputError({ message: `${targetPath}: not found` });
    }
    const stat = yield* fs
      .stat(targetPath)
      .pipe(
        Effect.mapError((failure) => new InputError({ message: `${targetPath}: ${formatBoundaryError(failure)}` })),
      );
    let files: Array<string>;
    if (stat.type === "Directory") {
      files = yield* walkJsonFiles(fs, pathMod, targetPath);
      if (files.length === 0) {
        return yield* new InputError({ message: `${targetPath}: no .json files` });
      }
    } else if (stat.type === "File") {
      files = [targetPath];
    } else {
      return yield* new InputError({ message: `${targetPath}: not found` });
    }
    const stems = files.map((f) => fileStem(pathMod, f));
    const stemCounts = new Map<string, number>();
    for (const s of stems) {
      stemCounts.set(s, (stemCounts.get(s) ?? 0) + 1);
    }
    const docs: Array<readonly [string, unknown]> = [];
    for (const f of files) {
      let label = fileStem(pathMod, f);
      if ((stemCounts.get(label) ?? 0) > 1) {
        const rel = pathMod.relative(targetPath, f);
        const parts = rel.split(/[\\/]+/);
        const last = parts[parts.length - 1] ?? "";
        const dot = last.lastIndexOf(".");
        parts[parts.length - 1] = dot > 0 ? last.slice(0, dot) : last;
        label = parts.join("-");
      }
      const text = yield* fs
        .readFileString(f, "utf8")
        .pipe(Effect.mapError((failure) => new InputError({ message: `${f}: ${formatBoundaryError(failure)}` })));
      const parsed = yield* decodeJsonExact(text).pipe(
        Effect.mapError((failure) => new InputError({ message: `${f}: ${formatBoundaryError(failure)}` })),
      );
      docs.push([label, parsed]);
    }
    return docs;
  });
