import { type Finding, type NotCheckedGap, type Severity, findingAsDict, findingTarget } from "./checks.mts";
import { type Inventory, stringifyJsonPretty } from "./model.mts";
import { RULES, isMandatory } from "./rules.mts";
import { SPEC_VERSION, VERSION } from "./version.mts";

export const SEVERITIES: ReadonlyArray<Severity> = ["error", "warning", "info"];
const SEVERITY_ORDER: Readonly<Record<Severity, number>> = { error: 0, warning: 1, info: 2 };

const compareRuleId = (a: string, b: string): number => {
  const ai = a.indexOf("-");
  const bi = b.indexOf("-");
  const af = ai === -1 ? a : a.slice(0, ai);
  const bf = bi === -1 ? b : b.slice(0, bi);
  if (af < bf) return -1;
  if (af > bf) return 1;
  const anRaw = ai === -1 ? "" : a.slice(ai + 1);
  const bnRaw = bi === -1 ? "" : b.slice(bi + 1);
  const an = /^\d+$/.test(anRaw) ? Number(anRaw) : 0;
  const bn = /^\d+$/.test(bnRaw) ? Number(bnRaw) : 0;
  return an - bn;
};

export interface Summary {
  readonly error: number;
  readonly warning: number;
  readonly info: number;
  readonly waived: number;
}

export const summary = (findings: ReadonlyArray<Finding>): Summary => {
  let error = 0;
  let warning = 0;
  let info = 0;
  let waived = 0;
  for (const f of findings) {
    if (f.waived) {
      waived += 1;
    } else if (f.severity === "error") {
      error += 1;
    } else if (f.severity === "warning") {
      warning += 1;
    } else {
      info += 1;
    }
  }
  return { error, warning, info, waived };
};

export const levelStatus = (
  findings: ReadonlyArray<Finding>,
): { readonly level1: boolean; readonly level2: boolean } => {
  const active = findings.filter((f) => !f.waived && !f.heuristic && f.rule !== "CONF-3");
  const must = active.some((f) => {
    const rule = RULES[f.rule];
    return rule ? isMandatory(rule) : false;
  });
  const should = active.some((f) => {
    const rule = RULES[f.rule];
    return rule ? !isMandatory(rule) : false;
  });
  return { level1: !must, level2: !must && !should };
};

export const sortFindings = (findings: ReadonlyArray<Finding>): Array<Finding> =>
  [...findings].sort((a, b) => {
    if (a.waived !== b.waived) return a.waived ? 1 : -1;
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const ruleDiff = compareRuleId(a.rule, b.rule);
    if (ruleDiff !== 0) return ruleDiff;
    const ta = findingTarget(a);
    const tb = findingTarget(b);
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });

export const toJson = (
  inv: Inventory | null,
  findings: ReadonlyArray<Finding>,
  revision: string,
  skipped: ReadonlyArray<string>,
  gaps: ReadonlyArray<NotCheckedGap> = [],
): string => {
  const doc: Record<string, unknown> = {
    checker: { name: "mcp-gateway-check", version: VERSION, spec_version: SPEC_VERSION },
    mcp_revision: revision,
    skipped_rules: skipped,
    not_checked: gaps,
    summary: summary(findings),
    conformance: levelStatus(findings),
    findings: sortFindings(findings).map(findingAsDict),
  };
  if (inv !== null) {
    doc.inventory = {
      namespace: inv.namespace,
      discovery: inv.discovery,
      groups: inv.groups.size,
      tools: inv.tools.length,
      skipped_inputs: inv.skipped,
      live: inv.live,
    };
  }
  return stringifyJsonPretty(doc);
};

export const toText = (
  inv: Inventory | null,
  findings: ReadonlyArray<Finding>,
  revision: string,
  skipped: ReadonlyArray<string>,
  gaps: ReadonlyArray<NotCheckedGap> = [],
  limit = 5,
  color = false,
): string => {
  const paint = (text: string, code: string): string => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const tags: Readonly<Record<Severity, string>> = {
    error: paint("error", "31;1"),
    warning: paint("warn ", "33"),
    info: paint("info ", "36"),
  };
  const lines: Array<string> = [];
  if (inv !== null) {
    lines.push(
      `${inv.tools.length} tools in ${inv.groups.size} groups (namespace: ${inv.namespace}, discovery: ${inv.discovery})`,
    );
    if (inv.skipped.length > 0) {
      lines.push(`skipped ${inv.skipped.length} non-tool inputs: ${inv.skipped.slice(0, 5).join(", ")}`);
    }
    for (const entry of inv.live) {
      lines.push(`live: ${entry.url ?? ""} answered over MCP ${entry.protocol} (${entry.mode})`);
    }
  }
  lines.push(`MCP revision ${revision}`);
  if (skipped.length > 0) {
    const noun = skipped.length === 1 ? "rule" : "rules";
    lines.push(`skipped ${skipped.length} ${noun} outside MCP ${revision}: ${skipped.join(", ")}`);
  }
  for (const gap of gaps) {
    lines.push(`not checked: ${gap.rules.join(", ")} for ${gap.count} ${gap.of} (${gap.reason}); not a pass`);
  }
  lines.push("");

  const byRule = new Map<string, Array<Finding>>();
  for (const f of sortFindings(findings.filter((item) => !item.waived))) {
    const list = byRule.get(f.rule) ?? [];
    list.push(f);
    byRule.set(f.rule, list);
  }
  const orderedRules = [...byRule.keys()].sort((a, b) => {
    const minA = Math.min(...(byRule.get(a) ?? []).map((f) => SEVERITY_ORDER[f.severity]));
    const minB = Math.min(...(byRule.get(b) ?? []).map((f) => SEVERITY_ORDER[f.severity]));
    if (minA !== minB) return minA - minB;
    return compareRuleId(a, b);
  });
  for (const ruleId of orderedRules) {
    const items = byRule.get(ruleId) ?? [];
    const rule = RULES[ruleId];
    const first = items[0];
    if (!rule || !first) continue;
    lines.push(`${tags[first.severity]} ${paint(ruleId, "1")} ${rule.level}: ${rule.title} (${items.length})`);
    const shown = limit <= 0 ? items : items.slice(0, limit);
    for (const f of shown) {
      const note = f.source === "catalog" ? " [catalog]" : "";
      const guess = f.heuristic ? " (heuristic)" : "";
      lines.push(`      ${findingTarget(f)}${note}: ${f.message}${guess}`);
    }
    if (items.length > shown.length) {
      lines.push(`      ... ${items.length - shown.length} more (use --all)`);
    }
  }
  const waivedCount = findings.filter((f) => f.waived).length;
  if (waivedCount > 0) {
    lines.push(`${paint("waived", "2")} ${waivedCount} findings`);
  }
  const counts = summary(findings);
  const status = levelStatus(findings);
  if (lines.length > 0 && lines[lines.length - 1] !== "") {
    lines.push("");
  }
  lines.push(`${counts.error} errors, ${counts.warning} warnings, ${counts.info} info, ${counts.waived} waived`);
  lines.push(
    `checked rules: Level 1 ${status.level1 ? "pass" : "FAIL"}, Level 2 ${status.level2 ? "pass" : "FAIL"} (manual rules need the review checklist${gaps.length > 0 ? "; some checked rules had no data, see 'not checked'" : ""})`,
  );
  return lines.join("\n");
};
