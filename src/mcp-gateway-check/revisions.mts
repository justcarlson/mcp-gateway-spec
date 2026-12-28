import { Effect, Option, Predicate, Schema } from "effect";
import upstreamData from "../../upstream.json" with { type: "json" };
import { InputError, formatBoundaryError } from "./errors.mts";

export const DRAFT = "draft";
export const TARGET = "target";

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const RevisionEntrySchema = Schema.Struct({
  status: Schema.Literals(["rc", "final"]),
  tag: Schema.String,
  commit: Schema.String,
  published_at: Schema.String,
  release_url: Schema.String,
  changelog_url: Schema.String,
  verified_on: Schema.String,
});

const UpstreamDocSchema = Schema.Struct({
  mcp: Schema.Struct({
    repo: Schema.String,
    target: Schema.String,
    supported: Schema.Array(Schema.String),
    revisions: Schema.Record(Schema.String, Schema.Unknown),
  }),
});

export type RevisionEntry = Schema.Schema.Type<typeof RevisionEntrySchema>;

const decodeUpstreamDoc = Schema.decodeUnknownEffect(UpstreamDocSchema);
const decodeRevisionEntrySync = Schema.decodeUnknownOption(RevisionEntrySchema);

export interface Upstream {
  readonly target: string;
  readonly supported: ReadonlyArray<string>;
  readonly revisions: Readonly<Record<string, unknown>>;
}

export const order = (revision: string): string => (revision === DRAFT ? "9999-99-99" : revision);

export const applies = (since: string, until: string | null, revision: string): boolean => {
  const key = order(revision);
  if (key < order(since)) return false;
  return until === null || key <= order(until);
};

export const resolveRevision = (up: Upstream, value: string): Effect.Effect<string, InputError> => {
  if (value === TARGET) return Effect.succeed(up.target);
  if (value === DRAFT || up.supported.includes(value)) return Effect.succeed(value);
  const known = [`${up.target} (target)`, ...up.supported.filter((r) => r !== up.target)].join(", ");
  const hint = Object.prototype.hasOwnProperty.call(up.revisions, value)
    ? "a known revision this spec version does not support"
    : "unknown";
  return Effect.fail(
    new InputError({
      message: `MCP revision '${value}' is ${hint}; use one of: ${known}, draft, target`,
    }),
  );
};

export const protocolFor = (up: Upstream, revision: string): string => (revision === DRAFT ? up.target : revision);

export const parseUpstream = (text: string): Effect.Effect<Upstream, InputError> =>
  Effect.gen(function* () {
    const raw = yield* decodeJsonUnknown(text).pipe(
      Effect.mapError(
        (failure) =>
          new InputError({
            message: `upstream.json is malformed: ${formatBoundaryError(failure)}`,
          }),
      ),
    );
    const doc = yield* decodeUpstreamDoc(raw).pipe(
      Effect.mapError(
        (failure) =>
          new InputError({
            message: `upstream.json is malformed: ${formatBoundaryError(failure)}`,
          }),
      ),
    );
    const { target, supported, revisions } = doc.mcp;
    if (!supported.includes(target)) {
      return yield* new InputError({
        message: "upstream.json: target must be listed in supported",
      });
    }
    const missing = supported.filter((r) => !Object.prototype.hasOwnProperty.call(revisions, r));
    if (missing.length > 0) {
      return yield* new InputError({
        message: `upstream.json: no revision entry for ${missing.join(", ")}`,
      });
    }
    return { target, supported, revisions };
  });

const BUNDLED_UPSTREAM: Upstream = {
  target: upstreamData.mcp.target,
  supported: [...upstreamData.mcp.supported],
  revisions: upstreamData.mcp.revisions,
};

export const loadUpstream = (): Upstream => BUNDLED_UPSTREAM;

export const getRevisionEntry = (up: Upstream, revision: string): RevisionEntry | undefined => {
  const entry = up.revisions[revision];
  if (!Predicate.isObject(entry)) return undefined;
  const decoded = decodeRevisionEntrySync(entry);
  return Option.getOrUndefined(decoded);
};
