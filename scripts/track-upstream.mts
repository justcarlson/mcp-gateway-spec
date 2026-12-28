import { NodeFileSystem, NodeHttpClient, NodePath } from "@effect/platform-node";
import { Context, Data, Duration, Effect, FileSystem, Layer, Match, Path, Predicate, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "../src/mcp-gateway-check/model.mts";
import { formatBoundaryError } from "../src/mcp-gateway-check/errors.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://api.github.com";
const TAG_RE = /^(\d{4}-\d{2}-\d{2})(-RC\d*)?$/;
const MAX_ITEMS = 12;
export const LABEL = "mcp-upstream";

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class GitHubError extends Data.TaggedError("GitHubError")<{
  readonly message: string;
  readonly status?: number;
  readonly ambiguous?: boolean;
}> {}

export class TrackError extends Data.TaggedError("TrackError")<{
  readonly message: string;
}> {}

export interface Release {
  readonly rev: string;
  readonly tag: string;
  readonly rc: boolean;
  readonly url: string;
  readonly publishedAt: string;
}

export interface IssueRecord {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: string;
  readonly labels: ReadonlyArray<{ readonly name: string }>;
  readonly pull_request?: unknown;
}

export type TrackAction =
  | {
      readonly _tag: "Create";
      readonly rev: string;
      readonly tag: string;
      readonly title: string;
      readonly body: string;
    }
  | {
      readonly _tag: "Update";
      readonly rev: string;
      readonly tag: string;
      readonly number: number;
      readonly title: string;
      readonly body: string | null;
      readonly labeled: boolean;
      readonly relabel: boolean;
      readonly reopen: boolean;
    };

export class GitHubService extends Context.Service<
  GitHubService,
  {
    readonly hasToken: boolean;
    readonly request: (
      method: "GET" | "POST" | "PATCH" | "DELETE",
      path: string,
      opts?: { readonly body?: unknown; readonly raw?: boolean },
    ) => Effect.Effect<unknown, GitHubError>;
  }
>()("mcp-gateway-spec/GitHubService") {
  static readonly layer = (token: string | undefined) =>
    Layer.effect(
      GitHubService,
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const request = Effect.fn("GitHubService.request")(function* (
          method: "GET" | "POST" | "PATCH" | "DELETE",
          path: string,
          opts?: { readonly body?: unknown; readonly raw?: boolean },
        ) {
          const url = `${API}${path}`;
          const headers: Record<string, string> = {
            Accept: opts?.raw ? "application/vnd.github.raw" : "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "mcp-gateway-spec-track-upstream",
          };
          if (token) headers.Authorization = `Bearer ${token}`;
          const base =
            method === "GET"
              ? HttpClientRequest.get(url)
              : method === "POST"
                ? HttpClientRequest.post(url)
                : method === "PATCH"
                  ? HttpClientRequest.patch(url)
                  : HttpClientRequest.make("DELETE")(url);
          const withHeaders = HttpClientRequest.setHeaders(base, headers);
          const req =
            opts?.body !== undefined
              ? HttpClientRequest.bodyText(withHeaders, JSON.stringify(opts.body), "application/json")
              : withHeaders;
          const resp = yield* client.execute(req).pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(30),
              orElse: () =>
                Effect.fail(
                  new GitHubError({
                    message: `${method} ${path} timed out`,
                    ambiguous: method === "POST",
                  }),
                ),
            }),
            Effect.mapError((failure) =>
              Predicate.isTagged(failure, "GitHubError")
                ? new GitHubError({
                    message: formatBoundaryError(failure),
                    ambiguous: method === "POST",
                  })
                : new GitHubError({
                    message: `${method} ${path}: ${formatBoundaryError(failure)}`,
                    ambiguous: method === "POST",
                  }),
            ),
          );
          const text = yield* resp.text.pipe(
            Effect.mapError(
              (failure) =>
                new GitHubError({
                  message: `${method} ${path}: ${formatBoundaryError(failure)}`,
                  ambiguous: method === "POST",
                }),
            ),
          );
          if (resp.status >= 400) {
            return yield* new GitHubError({
              message: `HTTP ${resp.status} for ${method} ${path}`,
              status: resp.status,
              ambiguous: method === "POST" && resp.status >= 500,
            });
          }
          if (opts?.raw) return text;
          if (!text.trim()) return {};
          return yield* decodeJsonUnknown(text).pipe(
            Effect.mapError(
              (failure) =>
                new GitHubError({
                  message: `invalid JSON from ${path}: ${formatBoundaryError(failure)}`,
                }),
            ),
          );
        });
        return GitHubService.of({ hasToken: Boolean(token), request });
      }),
    );
}

const markerFor = (rev: string, tag: string): string => `<!-- track-upstream ${rev} ${tag} -->`;

export const parseReleases = (items: unknown): Array<Release> => {
  if (!Array.isArray(items)) return [];
  const out: Array<Release> = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const tagName = Predicate.isString(item.tag_name) ? item.tag_name : "";
    const match = TAG_RE.exec(tagName);
    if (!match || item.draft === true || match[1] === undefined) continue;
    const url = Predicate.isString(item.html_url) ? item.html_url : "";
    const publishedAt = Predicate.isString(item.published_at) ? item.published_at : "";
    out.push({ rev: match[1], tag: tagName, rc: Boolean(match[2]), url, publishedAt });
  }
  return out;
};

export const parseIssues = (items: unknown): Array<IssueRecord> => {
  if (!Array.isArray(items)) return [];
  const out: Array<IssueRecord> = [];
  for (const item of items) {
    if (!isRecord(item) || !Predicate.isNumber(item.number) || !Predicate.isString(item.title)) continue;
    const rawLabels = Array.isArray(item.labels) ? item.labels : [];
    const labels: Array<{ readonly name: string }> = [];
    for (const label of rawLabels) {
      if (isRecord(label) && Predicate.isString(label.name)) labels.push({ name: label.name });
    }
    out.push({
      number: item.number,
      title: item.title,
      body: Predicate.isString(item.body) ? item.body : "",
      state: Predicate.isString(item.state) ? item.state : "open",
      labels,
      ...(Object.prototype.hasOwnProperty.call(item, "pull_request") ? { pull_request: item.pull_request } : {}),
    });
  }
  return out;
};

export const newRevisions = (
  revisions: Readonly<Record<string, unknown>>,
  releases: ReadonlyArray<Release>,
): Array<Release> => {
  const keys = Object.keys(revisions).sort();
  const newest = keys[keys.length - 1] ?? "";
  const best = new Map<string, Release>();
  for (const rel of releases) {
    const known = revisions[rel.rev];
    if (known === undefined) {
      if (rel.rev < newest) continue;
    } else if (rel.rc || (isRecord(known) && known.status === "final")) {
      continue;
    }
    const current = best.get(rel.rev);
    if (current === undefined || (current.rc && !rel.rc) || (current.rc && rel.rc && rel.tag > current.tag)) {
      best.set(rel.rev, rel);
    }
  }
  return [...best.keys()]
    .sort()
    .map((k) => best.get(k))
    .filter(Predicate.isNotUndefined);
};

export const changelogPath = (rev: string): string => `docs/specification/${rev}/changelog.mdx`;

export const summarize = (mdx: string): Array<string> => {
  const parts = mdx.split(/^## Major changes\s*$/m);
  if (parts.length < 2 || parts[1] === undefined) return [];
  const body = parts[1].split(/^## /m)[0] ?? "";
  const items: Array<string> = [];
  for (const line of body.split(/\r?\n/)) {
    const match = /^(?:\d+\.|[-*])\s+(.*)/.exec(line);
    if (!match || match[1] === undefined) continue;
    const text = match[1]
      .replaceAll(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replaceAll(/\s+/g, " ")
      .trim();
    const sentence = text.split(/(?<=[.!?])\s/)[0] ?? text;
    items.push(sentence.length <= 200 ? sentence : `${sentence.slice(0, 197)}...`);
  }
  return items.slice(0, MAX_ITEMS);
};

export const issueTitle = (rev: string): string => `Track MCP ${rev}`;

export const issueBody = (
  ownRepo: string,
  upstreamRepo: string,
  rel: Release,
  items: ReadonlyArray<string>,
): string => {
  const stage = rel.rc ? "release candidate" : "final revision";
  const changelog = `https://github.com/${upstreamRepo}/blob/${rel.tag}/${changelogPath(rel.rev)}`;
  const lines = [
    markerFor(rel.rev, rel.tag),
    `Upstream published MCP ${rel.rev} as a **${stage}** (\`${rel.tag}\`, ${rel.publishedAt.slice(0, 10)}).`,
    "",
    `- Release: ${rel.url}`,
    `- Changelog: ${changelog}`,
    `- Agent: the \`${LABEL}\` label starts the [upstream agent](https://github.com/${ownRepo}/blob/main/docs/upstream-agent.md)`,
    "",
    "## Major changes (from the changelog)",
    "",
    ...(items.length > 0
      ? items.map((item) => `- ${item}`)
      : ['- (no "Major changes" section found; read the changelog)']),
    "",
    `## Next steps ([docs/versioning.md](https://github.com/${ownRepo}/blob/main/docs/versioning.md))`,
    "",
  ];
  if (rel.rc) {
    lines.push(
      "- [ ] Open a draft PR that adds the RC to `upstream.json` (status `rc`) and drafts rule changes",
      "- [ ] Set `since`/`until` on new or changed rules; run the checker with `--mcp-revision draft`",
      "- [ ] Keep the PR in draft until the final revision ships",
    );
  } else {
    lines.push(
      `- [ ] Add ${rel.rev} to \`upstream.json\` (status \`final\`, tag, commit, \`verified_on\`); make it the target`,
      "- [ ] Keep the previous target in `supported`",
      `- [ ] Write \`conformance/mcp-${rel.rev}.yaml\` with \`scripts/conformance.mts --write ${rel.rev}\``,
      "- [ ] Update the README badge and compatibility table; add an Upstream note to CHANGELOG",
      "- [ ] Release a minor version",
    );
  }
  return `${lines.join("\n")}\n`;
};

const findExistingIssue = (issues: ReadonlyArray<IssueRecord>, title: string): IssueRecord | undefined =>
  issues.find((i) => i.title === title && !Object.prototype.hasOwnProperty.call(i, "pull_request"));

export const planActions = (
  ownRepo: string,
  upstreamRepo: string,
  revisions: Readonly<Record<string, unknown>>,
  releases: ReadonlyArray<Release>,
  issues: ReadonlyArray<IssueRecord>,
  getChangelog: (rel: Release) => string,
): Array<TrackAction> => {
  const actions: Array<TrackAction> = [];
  for (const rel of newRevisions(revisions, releases)) {
    const title = issueTitle(rel.rev);
    const body = issueBody(ownRepo, upstreamRepo, rel, summarize(getChangelog(rel)));
    const existing = findExistingIssue(issues, title);
    if (existing === undefined) {
      actions.push({ _tag: "Create", rev: rel.rev, tag: rel.tag, title, body });
      continue;
    }
    const labeled = existing.labels.some((l) => l.name === LABEL);
    const newTag = !existing.body.includes(markerFor(rel.rev, rel.tag));
    const reopen = existing.state !== "open";
    if (reopen && !newTag) continue;
    const newBody = existing.body !== body;
    const relabel = newTag || !labeled;
    if (newBody || relabel) {
      actions.push({
        _tag: "Update",
        rev: rel.rev,
        tag: rel.tag,
        number: existing.number,
        title,
        body: newBody ? body : null,
        labeled,
        relabel,
        reopen,
      });
    }
  }
  return actions;
};

const listBotIssues = (ownRepo: string): Effect.Effect<Array<IssueRecord>, GitHubError, GitHubService> =>
  Effect.gen(function* () {
    const gh = yield* GitHubService;
    const raw = yield* gh.request(
      "GET",
      `/repos/${ownRepo}/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100`,
    );
    return parseIssues(raw);
  });

const applyUpdate = (
  ownRepo: string,
  act: Extract<TrackAction, { readonly _tag: "Update" }>,
): Effect.Effect<void, GitHubError, GitHubService> =>
  Effect.gen(function* () {
    const gh = yield* GitHubService;
    if (act.relabel && act.labeled) {
      yield* gh
        .request("DELETE", `/repos/${ownRepo}/issues/${act.number}/labels/${LABEL}`)
        .pipe(Effect.catchTag("GitHubError", (err) => (err.status === 404 ? Effect.void : Effect.fail(err))));
    }
    const fields: Record<string, unknown> = {};
    if (act.body !== null) fields.body = act.body;
    if (act.reopen) fields.state = "open";
    if (Object.keys(fields).length > 0) {
      yield* gh.request("PATCH", `/repos/${ownRepo}/issues/${act.number}`, { body: fields });
    }
    if (act.relabel) {
      yield* gh.request("POST", `/repos/${ownRepo}/issues/${act.number}/labels`, {
        body: { labels: [LABEL] },
      });
    }
  });

export const applyAction = (
  ownRepo: string,
  act: TrackAction,
  relist: () => Effect.Effect<Array<IssueRecord>, GitHubError, GitHubService> = () => listBotIssues(ownRepo),
): Effect.Effect<void, GitHubError, GitHubService> =>
  Match.value(act).pipe(
    Match.tag("Create", (create) =>
      Effect.gen(function* () {
        const gh = yield* GitHubService;
        yield* gh
          .request("POST", `/repos/${ownRepo}/issues`, {
            body: { title: create.title, body: create.body, labels: [LABEL] },
          })
          .pipe(
            Effect.catchTag("GitHubError", (err) =>
              Effect.gen(function* () {
                if (!err.ambiguous) return yield* err;
                // Re-list and reconcile by revision title so an ambiguous timeout never duplicates an issue.
                const refreshed = yield* relist();
                const existing = findExistingIssue(refreshed, create.title);
                if (existing === undefined) return yield* err;
                const labeled = existing.labels.some((l) => l.name === LABEL);
                const newTag = !existing.body.includes(markerFor(create.rev, create.tag));
                const newBody = existing.body !== create.body;
                const relabel = newTag || !labeled;
                if (newBody || relabel) {
                  yield* applyUpdate(ownRepo, {
                    _tag: "Update",
                    rev: create.rev,
                    tag: create.tag,
                    number: existing.number,
                    title: create.title,
                    body: newBody ? create.body : null,
                    labeled,
                    relabel,
                    reopen: existing.state !== "open",
                  });
                }
              }),
            ),
          );
      }),
    ),
    Match.tag("Update", (update) => applyUpdate(ownRepo, update)),
    Match.exhaustive,
  );

export interface TrackOptions {
  readonly upstreamPath: string;
  readonly dryRun: boolean;
  readonly releasesFile?: string | undefined;
  readonly changelogDir?: string | undefined;
  readonly issuesFile?: string | undefined;
  readonly ownRepo: string;
}

const formatActionLine = (act: TrackAction, dryRun: boolean): string => {
  const prefix = dryRun ? "would " : "";
  return Match.value(act).pipe(
    Match.tag("Create", (c) => `${prefix}create issue '${c.title}'`),
    Match.tag("Update", (u) => {
      const suffix = `${u.reopen ? " and reopen" : ""}${u.relabel ? ` and re-apply '${LABEL}'` : ""}`;
      return `${prefix}update #${u.number} issue '${u.title}'${suffix}`;
    }),
    Match.exhaustive,
  );
};

export const runTrackUpstream = (
  opts: TrackOptions,
): Effect.Effect<
  { readonly stdout: string },
  TrackError | GitHubError,
  GitHubService | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathMod = yield* Path.Path;
    const gh = yield* GitHubService;
    const upText = yield* fs
      .readFileString(opts.upstreamPath, "utf8")
      .pipe(
        Effect.mapError(
          (failure) => new TrackError({ message: `${opts.upstreamPath}: ${formatBoundaryError(failure)}` }),
        ),
      );
    const upRaw = yield* decodeJsonUnknown(upText).pipe(
      Effect.mapError((failure) => new TrackError({ message: `upstream.json: ${formatBoundaryError(failure)}` })),
    );
    if (
      !isRecord(upRaw) ||
      !isRecord(upRaw.mcp) ||
      !Predicate.isString(upRaw.mcp.repo) ||
      !isRecord(upRaw.mcp.revisions)
    ) {
      return yield* new TrackError({ message: "upstream.json is malformed" });
    }
    const upstreamRepo = upRaw.mcp.repo;
    const revisions = upRaw.mcp.revisions;

    const rawReleases = opts.releasesFile
      ? yield* fs.readFileString(opts.releasesFile, "utf8").pipe(
          Effect.flatMap((t) => decodeJsonUnknown(t)),
          Effect.mapError((failure) => new TrackError({ message: formatBoundaryError(failure) })),
        )
      : yield* gh.request("GET", `/repos/${upstreamRepo}/releases?per_page=100`);
    const releases = parseReleases(rawReleases);

    const readIssues = (): Effect.Effect<Array<IssueRecord>, GitHubError, GitHubService> =>
      opts.issuesFile
        ? fs.readFileString(opts.issuesFile, "utf8").pipe(
            Effect.flatMap((t) => decodeJsonUnknown(t)),
            Effect.mapError((failure) => new GitHubError({ message: formatBoundaryError(failure) })),
            Effect.map(parseIssues),
          )
        : opts.dryRun && !gh.hasToken
          ? Effect.succeed([])
          : listBotIssues(opts.ownRepo);
    const issues = yield* readIssues();

    const changelogs = new Map<string, string>();
    for (const rel of newRevisions(revisions, releases)) {
      if (opts.changelogDir) {
        const p = pathMod.join(opts.changelogDir, `${rel.rev}.mdx`);
        const exists = yield* fs.exists(p).pipe(Effect.orElseSucceed(() => false));
        const text = exists ? yield* fs.readFileString(p, "utf8").pipe(Effect.orElseSucceed(() => "")) : "";
        changelogs.set(rel.rev, text);
      } else {
        const quoted = encodeURIComponent(changelogPath(rel.rev)).replaceAll("%2F", "/");
        const fetched = yield* gh
          .request("GET", `/repos/${upstreamRepo}/contents/${quoted}?ref=${rel.tag}`, { raw: true })
          .pipe(Effect.catchTag("GitHubError", (err) => (err.status === 404 ? Effect.succeed("") : Effect.fail(err))));
        changelogs.set(rel.rev, Predicate.isString(fetched) ? fetched : "");
      }
    }

    const actions = planActions(
      opts.ownRepo,
      upstreamRepo,
      revisions,
      releases,
      issues,
      (rel) => changelogs.get(rel.rev) ?? "",
    );
    if (actions.length === 0) {
      return { stdout: "upstream.json is current; no new MCP revisions\n" };
    }
    const out: Array<string> = [];
    for (const act of actions) {
      out.push(formatActionLine(act, opts.dryRun));
      if (opts.dryRun) {
        if (act.body !== null) out.push(act.body);
        continue;
      }
      yield* applyAction(opts.ownRepo, act, readIssues);
    }
    return { stdout: `${out.join("\n")}\n` };
  });

const parseTrackArgs = (argv: ReadonlyArray<string>): TrackOptions => {
  let upstreamPath = resolve(ROOT, "upstream.json");
  let dryRun = false;
  let releasesFile: string | undefined;
  let changelogDir: string | undefined;
  let issuesFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--upstream" && argv[i + 1] !== undefined) {
      upstreamPath = resolve(argv[++i] ?? upstreamPath);
    } else if (arg === "--releases-file" && argv[i + 1] !== undefined) {
      releasesFile = resolve(argv[++i] ?? "");
    } else if (arg === "--changelog-dir" && argv[i + 1] !== undefined) {
      changelogDir = resolve(argv[++i] ?? "");
    } else if (arg === "--issues-file" && argv[i + 1] !== undefined) {
      issuesFile = resolve(argv[++i] ?? "");
    }
  }
  return {
    upstreamPath,
    dryRun,
    releasesFile,
    changelogDir,
    issuesFile,
    ownRepo: process.env.GITHUB_REPOSITORY ?? "justcarlson/mcp-gateway-spec",
  };
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseTrackArgs(process.argv.slice(2));
  const ghLayer = GitHubService.layer(process.env.GITHUB_TOKEN).pipe(Layer.provide(NodeHttpClient.layerNodeHttp));
  const layer = Layer.mergeAll(ghLayer, NodeFileSystem.layer, NodePath.layer);
  void Effect.runPromise(
    runTrackUpstream(opts).pipe(
      Effect.provide(layer),
      Effect.match({
        onFailure: (failure) => {
          process.stderr.write(`track-upstream: ${failure.message}\n`);
          process.exitCode = 1;
        },
        onSuccess: (res) => {
          process.stdout.write(res.stdout);
          process.exitCode = 0;
        },
      }),
    ),
  );
}
