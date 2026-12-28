import { Predicate } from "effect";
import { type Finding, makeFinding, pyRepr } from "./checks.mts";
import {
  type Inventory,
  type Tool,
  isRecord,
  isReviewedReadOnly,
  toolAnnotations,
  toolApproval,
  toolDescription,
  toolInputSchema,
  toolKind,
  toolRef,
} from "./model.mts";

export const CHANGE_RULES: ReadonlySet<string> = new Set(["CHG-1", "CHG-2", "CHG-3", "CHG-4", "CHG-9"]);
export const SYNC_RULES: ReadonlySet<string> = new Set(["EDGE-3"]);

const formatPyList = (items: ReadonlyArray<string>): string => `[${items.map(pyRepr).join(", ")}]`;

const schemaTypes = (schema: Record<string, unknown>): Set<string> => {
  const t = schema.type;
  if (Predicate.isString(t)) return new Set([t]);
  if (Array.isArray(t)) return new Set(t.filter(Predicate.isString));
  return new Set();
};

const isSubset = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
};

const equalSets = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && isSubset(a, b);

const deepEqual = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

export const canonicalJson = (value: unknown): string => {
  if (value === undefined) return "null";
  if (value === null || Predicate.isBoolean(value) || Predicate.isNumber(value) || Predicate.isString(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

export const schemaBreaks = (oldSchema: unknown, newSchema: unknown, path = ""): Array<string> => {
  if (!isRecord(oldSchema) || !isRecord(newSchema)) return [];
  const out: Array<string> = [];
  const where = path || "input";
  const oldT = schemaTypes(oldSchema);
  const newT = schemaTypes(newSchema);
  const widenedInt = oldT.size === 1 && oldT.has("integer") && newT.has("number");
  if (oldT.size > 0 && newT.size > 0 && !isSubset(oldT, newT) && !widenedInt) {
    out.push(`${where}: type ${formatPyList([...oldT].sort())} became ${formatPyList([...newT].sort())}`);
  } else if (
    newT.size > 0 &&
    oldT.size === 0 &&
    !("enum" in oldSchema) &&
    !("const" in oldSchema) &&
    !("$ref" in oldSchema) &&
    !("anyOf" in oldSchema) &&
    !("oneOf" in oldSchema) &&
    !("allOf" in oldSchema)
  ) {
    out.push(`${where}: new type restriction ${formatPyList([...newT].sort())}`);
  }
  const oldEnum = oldSchema.enum;
  const newEnum = newSchema.enum;
  if (Array.isArray(oldEnum) && Array.isArray(newEnum)) {
    const lost = oldEnum.filter((v) => !newEnum.some((n) => deepEqual(n, v)));
    if (lost.length > 0) {
      out.push(`${where}: enum values removed: ${lost.slice(0, 5).map(String).join(", ")}`);
    }
  } else if ("enum" in newSchema && !("enum" in oldSchema)) {
    out.push(`${where}: new enum restriction`);
  }
  const oldProps = isRecord(oldSchema.properties) ? oldSchema.properties : {};
  const newProps = isRecord(newSchema.properties) ? newSchema.properties : {};
  const oldReq = new Set(Array.isArray(oldSchema.required) ? oldSchema.required.filter(Predicate.isString) : []);
  const newReq = new Set(Array.isArray(newSchema.required) ? newSchema.required.filter(Predicate.isString) : []);
  for (const key of Object.keys(oldProps)) {
    if (!Object.prototype.hasOwnProperty.call(newProps, key)) {
      out.push(`${where}.${key}: property removed`);
    }
  }
  const addedReq = [...newReq].filter((k) => !oldReq.has(k)).sort();
  for (const key of addedReq) {
    out.push(`${where}.${key}: now required`);
  }
  if (
    oldSchema.additionalProperties !== false &&
    newSchema.additionalProperties === false &&
    Object.keys(oldProps).length > 0
  ) {
    out.push(`${where}: additionalProperties became false`);
  }
  for (const key of Object.keys(oldProps)) {
    if (Object.prototype.hasOwnProperty.call(newProps, key)) {
      out.push(...schemaBreaks(oldProps[key], newProps[key], `${where}.${key}`));
    }
  }
  if (isRecord(oldSchema.items) && isRecord(newSchema.items)) {
    out.push(...schemaBreaks(oldSchema.items, newSchema.items, `${where}[]`));
  }
  return out;
};

export const outputBreaks = (oldSchema: unknown, newSchema: unknown, path = ""): Array<string> => {
  if (!isRecord(oldSchema)) return [];
  if (!isRecord(newSchema)) return ["outputSchema removed"];
  const out: Array<string> = [];
  const where = path || "output";
  const oldProps = isRecord(oldSchema.properties) ? oldSchema.properties : {};
  const newProps = isRecord(newSchema.properties) ? newSchema.properties : {};
  for (const key of Object.keys(oldProps)) {
    if (!Object.prototype.hasOwnProperty.call(newProps, key)) {
      out.push(`${where}.${key}: field removed`);
    } else {
      const oProp = oldProps[key];
      const nProp = newProps[key];
      const o = isRecord(oProp) ? schemaTypes(oProp) : new Set<string>();
      const n = isRecord(nProp) ? schemaTypes(nProp) : new Set<string>();
      if (o.size > 0 && n.size > 0 && !equalSets(o, n)) {
        out.push(`${where}.${key}: type ${formatPyList([...o].sort())} became ${formatPyList([...n].sort())}`);
      }
      out.push(...outputBreaks(oProp, nProp, `${where}.${key}`));
    }
  }
  const oldReq = new Set(Array.isArray(oldSchema.required) ? oldSchema.required.filter(Predicate.isString) : []);
  const newReq = new Set(Array.isArray(newSchema.required) ? newSchema.required.filter(Predicate.isString) : []);
  const droppedReq = [...oldReq].filter((k) => !newReq.has(k)).sort();
  for (const key of droppedReq) {
    out.push(`${where}.${key}: no longer guaranteed`);
  }
  return out;
};

const indexInventory = (inv: Inventory, stripPrefix = "", byExposed = false): Map<string, Tool> => {
  const out = new Map<string, Tool>();
  for (const t of inv.tools) {
    let key = inv.namespace === "path" && !byExposed ? toolRef(t) : t.exposed;
    if (stripPrefix && key.startsWith(stripPrefix)) {
      key = key.slice(stripPrefix.length);
    }
    out.set(key, t);
  }
  return out;
};

const isDeprecated = (tool: Tool): boolean => toolDescription(tool).trimStart().toLowerCase().startsWith("deprecated");

export const diffChange = (
  oldInv: Inventory,
  newInv: Inventory,
  aliases: Readonly<Record<string, string>>,
): Array<Finding> => {
  const byExposed = oldInv.namespace !== newInv.namespace;
  const before = indexInventory(oldInv, "", byExposed);
  const after = indexInventory(newInv, "", byExposed);
  const out: Array<Finding> = [];
  for (const [name, tool] of before.entries()) {
    const cur = after.get(name);
    if (cur === undefined) {
      const target = aliases[name];
      if (target === undefined) {
        out.push(makeFinding("CHG-1", `${pyRepr(name)} was removed with no alias`, { tool }));
      } else if (!after.has(target)) {
        out.push(makeFinding("CHG-1", `alias ${pyRepr(name)} -> ${pyRepr(target)} points to a missing tool`, { tool }));
      }
      continue;
    }
    for (const reason of schemaBreaks(toolInputSchema(tool), toolInputSchema(cur))) {
      out.push(makeFinding("CHG-3", reason, { tool: cur }));
    }
    for (const reason of outputBreaks(tool.raw.outputSchema, cur.raw.outputSchema)) {
      out.push(makeFinding("CHG-4", reason, { tool: cur }));
    }
    const oa = toolAnnotations(tool);
    const na = toolAnnotations(cur);
    if (oa.readOnlyHint !== true && na.readOnlyHint === true) {
      out.push(
        makeFinding("CHG-9", "readOnlyHint became true; confirm the reviewer signed off", {
          tool: cur,
          heuristic: true,
        }),
      );
    }
    if (oa.destructiveHint !== false && na.destructiveHint === false && na.readOnlyHint !== true) {
      out.push(
        makeFinding("CHG-9", "destructiveHint became false; confirm the reviewer signed off", {
          tool: cur,
          heuristic: true,
        }),
      );
    }
    if (toolApproval(tool) === "required" && toolApproval(cur) === "none") {
      out.push(
        makeFinding("CHG-9", "approval changed from required to none", {
          tool: cur,
          heuristic: true,
        }),
      );
    }
    if (toolKind(tool) === "mutation" && toolKind(cur) === "query") {
      out.push(makeFinding("CHG-9", "kind changed from mutation to query", { tool: cur, heuristic: true }));
    } else if (!isReviewedReadOnly(tool) && isReviewedReadOnly(cur)) {
      out.push(
        makeFinding("CHG-9", "the gateway now reviews it as a read", {
          tool: cur,
          heuristic: true,
        }),
      );
    }
    if (isDeprecated(cur) && !isDeprecated(tool)) {
      out.push(
        makeFinding("CHG-2", "tool is now deprecated; keep it for 30 days and one release", {
          tool: cur,
          heuristic: true,
        }),
      );
    }
  }
  return out;
};

const SYNC_FIELDS = ["description", "inputSchema", "outputSchema", "annotations", "title"] as const;

export const diffSync = (upstream: Inventory, edge: Inventory, stripPrefix: string): Array<Finding> => {
  const up = indexInventory(upstream);
  const ed = indexInventory(edge, stripPrefix);
  const out: Array<Finding> = [];
  for (const [name, tool] of ed.entries()) {
    const src = up.get(name);
    if (src === undefined) {
      out.push(
        makeFinding("EDGE-3", `edge serves ${pyRepr(tool.exposed)}, which upstream no longer has`, {
          tool,
        }),
      );
      continue;
    }
    for (const field of SYNC_FIELDS) {
      if (canonicalJson(src.raw[field]) !== canonicalJson(tool.raw[field])) {
        out.push(
          makeFinding("EDGE-3", `edge copy of ${field} differs from upstream; run the edge sync`, {
            tool,
          }),
        );
      }
    }
  }
  return out;
};
