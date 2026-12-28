import { applies } from "./revisions.mts";

export const SPEC_URL = "https://github.com/justcarlson/mcp-gateway-spec/blob/main/SPEC.md";
export const FIRST = "2025-11-25";
export const STATELESS = "2026-07-28";

export type RuleLevel = "MUST" | "MUST NOT" | "SHOULD" | "SHOULD NOT" | "MAY";

export interface Rule {
  readonly id: string;
  readonly level: RuleLevel;
  readonly title: string;
  readonly checked: boolean;
  readonly since: string;
  readonly until: string | null;
}

export interface RuleDict {
  readonly id: string;
  readonly level: RuleLevel;
  readonly title: string;
  readonly checked: boolean;
  readonly since: string;
  readonly until: string | null;
  readonly url: string;
}

const rule = (
  id: string,
  level: RuleLevel,
  title: string,
  checked = false,
  since: string = FIRST,
  until: string | null = null,
): Rule => ({ id, level, title, checked, since, until });

export const ruleAppliesTo = (r: Rule, revision: string): boolean => applies(r.since, r.until, revision);

export const isMandatory = (r: Rule): boolean => r.level.startsWith("MUST");

export const ruleUrl = (r: Rule): string => `${SPEC_URL}#${r.id.toLowerCase()}`;

export const ruleAsDict = (r: Rule): RuleDict => ({
  id: r.id,
  level: r.level,
  title: r.title,
  checked: r.checked,
  since: r.since,
  until: r.until,
  url: ruleUrl(r),
});

export const RULE_LIST: ReadonlyArray<Rule> = [
  // Naming
  rule("NAME-1", "MUST", "Tool names use 1-128 characters from [A-Za-z0-9_.-]", true),
  rule("NAME-2", "MUST", "Tool names are unique in a view, ignoring case", true),
  rule("NAME-3", "SHOULD", "Tool names are snake_case; namespace segments are identifiers", true),
  rule("NAME-4", "SHOULD", "Tool names put the verb first (verb_noun)", true),
  rule("NAME-5", "MUST", "Exposed names, with any gateway prefix, are at most 64 characters", true),
  rule("NAME-6", "SHOULD", "Exposed names are at most 48 characters; tool names at most 32", true),
  rule("NAME-7", "SHOULD NOT", "Tool names repeat the group slug", true),
  rule("NAME-8", "SHOULD NOT", "Tool names reuse a meta-tool name", true),
  rule("NAME-9", "SHOULD", "Tool names are specific and easy to tell apart"),
  rule("NAME-10", "SHOULD", "Tools have a human-readable title", true),
  rule("NAME-11", "SHOULD NOT", "Tool names start with an upstream API version such as v1_", true),
  // Grouping
  rule("GRP-1", "MUST", "Every tool belongs to exactly one group with one owner"),
  rule("GRP-2", "MUST", "Group slugs match ^[a-z][a-z0-9]{1,19}$", true),
  rule("GRP-3", "MUST", "Group slugs are stable; renames follow change management"),
  rule("GRP-4", "SHOULD", "Groups have at most 10 tools", true),
  rule("GRP-5", "SHOULD", "A group covers one domain; every tool fits its description"),
  rule("GRP-6", "SHOULD", "Each tool has one risk level; reads and writes are separate tools", true),
  rule("GRP-7", "SHOULD", "Tools that are always chained become one workflow tool"),
  rule("GRP-8", "SHOULD", "Groups that differ only by instance say so and share a naming pattern"),
  // Descriptions and instructions
  rule("DESC-1", "MUST", "Every tool has a non-empty description", true),
  rule("DESC-2", "SHOULD", "Tool descriptions are 80-1,024 characters", true),
  rule("DESC-3", "MUST", "Tool descriptions are at most 4,096 characters", true),
  rule("DESC-4", "SHOULD", "The first sentence states verb, object, and scope in at most 160 characters", true),
  rule("DESC-5", "SHOULD", "Overlapping tools say when to use them and which tool to use instead"),
  rule("DESC-6", "SHOULD", "Descriptions explain inputs, returns, and limits; complex inputs get examples"),
  rule("DESC-7", "MUST NOT", "Metadata contains hidden directives, secrets, or private endpoints", true),
  rule("DESC-8", "MUST NOT", "Text claims safety behavior that the gateway does not enforce", true),
  rule("DESC-9", "MUST", "Every group has a description that says when to use it", true),
  rule("DESC-10", "SHOULD", "Group descriptions are at most 300 characters", true),
  rule("DESC-11", "SHOULD", "Group instructions say how to use the group in at most 2,048 characters", true),
  rule("DESC-12", "MUST", "Group instructions are at most 4,096 characters", true),
  rule("DESC-13", "MUST NOT", "Instructions repeat tool descriptions or act as a security control"),
  rule("DESC-14", "SHOULD", "Long workflow guidance lives in a skill, not in instructions"),
  // Schemas, responses, errors
  rule("SCHEMA-1", "MUST", "inputSchema is an object schema", true),
  rule("SCHEMA-2", "SHOULD", "Tools without arguments set additionalProperties to false", true),
  rule("SCHEMA-3", "SHOULD", "Every input property has a description", true),
  rule("SCHEMA-4", "SHOULD", "Parameter names are descriptive and use one style per group", true),
  rule("SCHEMA-5", "SHOULD", "Input schemas are flat and inline, without $ref", true),
  rule("SCHEMA-6", "SHOULD", "Only true minimum inputs are required; filters and paging have defaults"),
  rule("SCHEMA-7", "MUST NOT", "Input schemas expose credentials or gateway-injected parameters", true),
  rule("SCHEMA-8", "SHOULD", "Structured results declare outputSchema and also return text"),
  rule("SCHEMA-9", "SHOULD", "Responses stay under 10,000 tokens, paginate, and say how to narrow"),
  rule("SCHEMA-10", "MUST", "Tool failures return isError results with a fix hint"),
  rule("SCHEMA-11", "SHOULD", "Rate-limit errors include retry_after_seconds"),
  rule("SCHEMA-12", "SHOULD", "Results carry stable IDs; stateful handles document their lifetime"),
  // Annotations and approvals
  rule("ANN-1", "SHOULD", "Tools set all four annotation hints explicitly", true),
  rule("ANN-2", "MUST", "readOnlyHint is true only for tools without side effects", true),
  rule("ANN-3", "MUST", "The gateway treats upstream hints as untrusted input to its own review"),
  rule("ANN-4", "MUST", "Tools not reviewed as read-only require approval by default", true),
  rule("ANN-5", "MUST", "The gateway enforces approval on every call path"),
  rule("ANN-6", "SHOULD", "Approval prompts show tool, group, account, and arguments"),
  rule("ANN-7", "MUST", "Every approval exception records a reason and a reviewer"),
  rule("ANN-8", "SHOULD", "idempotentHint and openWorldHint are accurate"),
  // Discovery
  rule("DISC-1", "SHOULD", "Flat views have at most 10 tools and 10,000 tokens of definitions", true),
  rule("DISC-2", "MUST NOT", "Views with more than 50 tools or 25,000 tokens are served flat", true),
  rule("DISC-3", "MUST", "Progressive mode offers search, describe, and call with exact names"),
  rule("DISC-4", "MUST", "Search and describe apply view policy before ranking"),
  rule("DISC-5", "SHOULD", "Views pin at most 5 frequent tools beside the meta-tools"),
  rule("DISC-6", "MUST", "Code mode runs in a sandbox and applies the same approvals per call"),
  rule("DISC-7", "SHOULD", "Server instructions name the groups and say when to search"),
  rule("DISC-8", "SHOULD NOT", "Discovery depends on per-session toggles", false, STATELESS),
  rule("DISC-9", "SHOULD", "Admins set the discovery mode per view; clients choose within it"),
  rule(
    "DISC-10",
    "MUST",
    "server/discover returns the view's instructions, the same on every request",
    false,
    STATELESS,
  ),
  rule(
    "DISC-11",
    "SHOULD",
    "The initialize result returns the view's instructions, the same in every session",
    false,
    FIRST,
    FIRST,
  ),
  rule("DISC-12", "SHOULD", "A meta-tool-only view states its capabilities in search and instructions"),
  rule("DISC-13", "SHOULD", "Tools that are usually chained name the follow-up tool"),
  rule("DISC-14", "SHOULD", "A view has one entry tool or routing skill for URL tasks"),
  // Views, scoping, identity
  rule("VIEW-1", "MUST", "A URL or a credential selects the view", false, STATELESS),
  rule("VIEW-2", "MUST", "View policy filters list, search, describe, call, and execute"),
  rule("VIEW-3", "MUST", "Deny wins over allow"),
  rule("VIEW-4", "MUST", "Policy fails closed"),
  rule("VIEW-5", "MUST", "tools/list is deterministic for a given credential", false, STATELESS),
  rule("VIEW-6", "MUST", "New groups start in no view"),
  rule("VIEW-7", "SHOULD", "Views are defined as code in one source of truth"),
  rule("VIEW-8", "SHOULD", "Views follow least privilege and offer a read-only variant"),
  rule("VIEW-9", "SHOULD", "Per-view overrides are one record per tool"),
  rule("VIEW-10", "MUST", "A view grants accounts only for its own groups"),
  // Edge exposure
  rule("EDGE-1", "MUST", "The edge exposes an explicit allowlist; new tools start disabled"),
  rule("EDGE-2", "MUST", "Edge prefixes are <slug>_ and the result meets the naming rules"),
  rule("EDGE-3", "MUST", "Edge metadata caches are synced after every upstream change", true),
  rule("EDGE-4", "MUST", "Edge authentication is separate; tokens are never passed through"),
  rule("EDGE-5", "SHOULD", "Edge adapters follow this spec and are listed in a caller map"),
  rule("EDGE-6", "SHOULD", "Unprefixed exposure is used only for tools that MCP Apps call by name"),
  rule("EDGE-7", "MUST NOT", "The edge auto-approves calls that need upstream approval"),
  // Change management
  rule("CHG-1", "MUST", "Renamed or removed tools keep an alias for the deprecation window", true),
  rule("CHG-2", "MUST", "Deprecation windows last at least 30 days and one release"),
  rule("CHG-3", "MUST", "Input schema changes are additive", true),
  rule("CHG-4", "SHOULD", "Output schema changes are additive", true),
  rule("CHG-5", "MUST", "Servers announce list changes"),
  rule("CHG-6", "MUST", "Surface changes pass the review checklist with a checker report"),
  rule("CHG-7", "SHOULD", "Each view's surface has a semantic version"),
  rule("CHG-8", "MUST", "Callers of a tool are inventoried and notified before a rename"),
  rule("CHG-9", "MUST", "Changes that loosen approval get explicit sign-off", true),
  rule("CHG-10", "SHOULD", "Description changes are verified with an eval or a canary"),
  rule("CHG-11", "MUST", "tools/list results set ttlMs and cacheScope", true, STATELESS),
  // Deployment and operations
  rule("DEP-1", "MUST", "Images are pinned by digest and recorded in a lock file"),
  rule("DEP-2", "MUST", "Secrets live in a secret manager, never in git, images, argv, or logs"),
  rule("DEP-3", "MUST", "State is backed up before each deploy; restores are tested"),
  rule("DEP-4", "MUST", "Health checks gate each deploy"),
  rule("DEP-5", "MUST", "Egress uses an allowlist that fails closed"),
  rule("DEP-6", "SHOULD", "Image upgrades are manual; config deploys may be automatic behind checks"),
  rule("DEP-7", "MUST", "Rollback is documented and rehearsed"),
  rule("DEP-8", "MUST", "Each deploy ends with a live conformance check and a canary call"),
  rule("DEP-9", "SHOULD", "Code execution has resource limits; large jobs are split"),
  rule("DEP-10", "SHOULD", "Desired state is code with drift detection"),
  // Observability
  rule("OBS-1", "MUST", "Every call is logged with identity, view, tool, decision, and outcome"),
  rule("OBS-2", "MUST NOT", "Logs contain secrets or unredacted payloads"),
  rule("OBS-3", "SHOULD", "Metrics cover calls, errors, latency, approvals, and denials"),
  rule("OBS-4", "SHOULD", "A synthetic probe watches each endpoint and alerts on drift"),
  rule("OBS-5", "SHOULD", "Configuration changes are audited"),
  rule("OBS-6", "SHOULD", "Trace context propagates to upstreams"),
  // Security
  rule("SEC-1", "MUST", "Each view is reviewed for the lethal trifecta"),
  rule("SEC-2", "MUST", "Adding a group to a view triggers a cross-app risk review"),
  rule("SEC-3", "MUST", "Upstream metadata is untrusted and re-reviewed when it changes"),
  rule("SEC-4", "MUST NOT", "The gateway passes client tokens to upstreams"),
  rule("SEC-5", "MUST", "Upstream credentials are least-privilege; shared ones are recorded"),
  rule("SEC-6", "SHOULD", "Automation and people use separate views"),
  rule("SEC-7", "MUST", "Untrusted content is screened for prompt injection server-side"),
  rule("SEC-8", "MUST NOT", "AI agents read local mirrors of screened upstream data"),
  rule("SEC-9", "SHOULD", "Vendor data stays within retention limits and is redacted per session"),
  // Conformance
  rule("CONF-1", "MUST", "Conformance claims name the spec version, level, and evidence"),
  rule("CONF-2", "MUST", "Waivers name a rule, target, reason, owner, and expiry", true),
  rule("CONF-3", "SHOULD", "Unused and expired waivers are removed", true),
];

export const RULES: Readonly<Record<string, Rule>> = Object.fromEntries(RULE_LIST.map((r) => [r.id, r]));
