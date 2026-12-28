import { createEffectActor, createEffectLogic, setupEffect, waitFor } from "@xstate/effect";
import { Duration, Effect, Match, Predicate, Result, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { InputError, RpcError, formatBoundaryError } from "./errors.mts";
import { type JsonRecord, type LiveMeta, decodeJsonExact, isRecord } from "./model.mts";
import { STATELESS } from "./rules.mts";
import { VERSION } from "./version.mts";

export const HANDSHAKE_PROTOCOL = "2025-11-25";
export const CLIENT_INFO = { name: "mcp-gateway-check", version: VERSION } as const;
export const USER_AGENT = `mcp-gateway-check/${VERSION}`;
const META_PREFIX = "io.modelcontextprotocol/";
const MAX_PAGES = 1000;

const FetchContextSchema = Schema.Struct({
  url: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  tokenEnv: Schema.String,
  timeoutSec: Schema.Number,
  protocol: Schema.String,
  mode: Schema.Literals(["stateless", "session"]),
  session: Schema.UndefinedOr(Schema.String),
  nextId: Schema.Number,
  page: Schema.Number,
  cursor: Schema.UndefinedOr(Schema.String),
  tools: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  cache: Schema.Struct({
    ttlMs: Schema.optional(Schema.Unknown),
    cacheScope: Schema.optional(Schema.Unknown),
  }),
  errorMessage: Schema.UndefinedOr(Schema.String),
});

const FetchInputSchema = Schema.Struct({
  url: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  tokenEnv: Schema.String,
  timeoutSec: Schema.Number,
  protocol: Schema.String,
});

const PostInputSchema = Schema.Struct({
  url: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  tokenEnv: Schema.String,
  timeoutSec: Schema.Number,
  protocol: Schema.String,
  stateless: Schema.Boolean,
  session: Schema.UndefinedOr(Schema.String),
  method: Schema.String,
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  msgId: Schema.optional(Schema.Number),
  notify: Schema.Boolean,
});

type PageOutcome =
  | {
      readonly _tag: "PageOk";
      readonly session: string | undefined;
      readonly tools: ReadonlyArray<JsonRecord>;
      readonly nextCursor: string | undefined;
      readonly ttlMs: unknown;
      readonly cacheScope: unknown;
    }
  | { readonly _tag: "AuthFailed"; readonly message: string }
  | { readonly _tag: "InvalidResponse"; readonly message: string }
  | { readonly _tag: "PageFailed"; readonly message: string };

type InitOutcome =
  | { readonly _tag: "InitOk"; readonly session: string | undefined; readonly protocol: string }
  | { readonly _tag: "InitFailed"; readonly message: string };

type NotifyOutcome =
  | { readonly _tag: "NotifyOk"; readonly session: string | undefined }
  | { readonly _tag: "NotifyFailed"; readonly message: string };

export interface LiveFetchResult {
  readonly tools: ReadonlyArray<JsonRecord>;
  readonly live: LiveMeta;
}

const parseMessages = (text: string, ctype: string): Effect.Effect<Array<JsonRecord>, InputError> => {
  if (ctype.includes("text/event-stream")) {
    return Effect.gen(function* () {
      const out: Array<JsonRecord> = [];
      let data: Array<string> = [];
      for (const line of [...text.split(/\r?\n/), ""]) {
        if (line.startsWith("data:")) {
          data.push(line.slice(5).trimStart());
        } else if (line === "" && data.length > 0) {
          const decoded = yield* Effect.result(decodeJsonExact(data.join("\n")));
          if (Result.isSuccess(decoded) && isRecord(decoded.success)) {
            out.push(decoded.success);
          }
          data = [];
        }
      }
      return out;
    });
  }
  return decodeJsonExact(text).pipe(
    Effect.mapError(
      (failure) => new InputError({ message: `invalid JSON from server: ${formatBoundaryError(failure)}` }),
    ),
    Effect.map((doc) => {
      if (Array.isArray(doc)) return doc.filter(isRecord);
      return isRecord(doc) ? [doc] : [];
    }),
  );
};

const mcpPost = (
  input: Schema.Schema.Type<typeof PostInputSchema>,
): Effect.Effect<
  { readonly session: string | undefined; readonly result: unknown },
  InputError | RpcError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const body: Record<string, unknown> = { jsonrpc: "2.0", method: input.method };
    const params: Record<string, unknown> | undefined = input.stateless
      ? {
          ...input.params,
          _meta: {
            [`${META_PREFIX}protocolVersion`]: input.protocol,
            [`${META_PREFIX}clientCapabilities`]: {},
            [`${META_PREFIX}clientInfo`]: CLIENT_INFO,
          },
        }
      : input.params;
    if (params !== undefined) body.params = params;
    if (!input.notify && input.msgId !== undefined) body.id = input.msgId;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": input.protocol,
      ...input.headers,
    };
    if (input.stateless) headers["Mcp-Method"] = input.method;
    if (input.session !== undefined) headers["Mcp-Session-Id"] = input.session;

    const request = HttpClientRequest.post(input.url).pipe(
      HttpClientRequest.setHeaders(headers),
      HttpClientRequest.bodyText(JSON.stringify(body), "application/json"),
    );

    const { status, nextSession, ctype, text } = yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* client.execute(request);
        const session = response.headers["mcp-session-id"] ?? input.session;
        const contentType = response.headers["content-type"] ?? "";
        const bodyText = response.status >= 400 || input.notify ? "" : yield* response.text;
        return { status: response.status, nextSession: session, ctype: contentType, text: bodyText };
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(Math.max(1, Math.round(input.timeoutSec * 1000))),
        orElse: () => Effect.fail(new InputError({ message: `${input.url}: request timed out` })),
      }),
      Effect.mapError((failure) =>
        Predicate.isTagged(failure, "InputError")
          ? new InputError({ message: formatBoundaryError(failure) })
          : new InputError({ message: `${input.url}: ${formatBoundaryError(failure)}` }),
      ),
    );

    if (status >= 400) {
      return yield* new RpcError({
        message: `HTTP ${status} for ${input.method}`,
        http: status,
      });
    }

    if (input.notify) {
      return { session: nextSession, result: undefined };
    }
    const messages = yield* parseMessages(text, ctype);
    for (const message of messages) {
      if (message.id === input.msgId) {
        if (Object.prototype.hasOwnProperty.call(message, "error")) {
          const rpcErr = message.error;
          const detail =
            isRecord(rpcErr) && Predicate.isString(rpcErr.message) ? rpcErr.message : JSON.stringify(rpcErr);
          return yield* new RpcError({ message: `${input.method}: ${detail}` });
        }
        return { session: nextSession, result: message.result };
      }
    }
    return yield* new InputError({ message: `${input.url}: no response to ${input.method}` });
  });

const toolsPageLogic = createEffectLogic({
  schemas: { input: PostInputSchema },
  effect: ({ input }): Effect.Effect<PageOutcome, never, HttpClient.HttpClient> =>
    Effect.gen(function* () {
      const res = yield* mcpPost(input);
      if (!isRecord(res.result) || !Array.isArray(res.result.tools)) {
        return yield* new InputError({ message: "tools/list returned no tools array" });
      }
      if (!res.result.tools.every(isRecord)) {
        return {
          _tag: "InvalidResponse" as const,
          message: `${input.url}: tools/list returned a non-object tool entry`,
        };
      }
      const rawCursor = res.result.nextCursor;
      if (rawCursor !== undefined && rawCursor !== null && !Predicate.isString(rawCursor)) {
        return {
          _tag: "InvalidResponse" as const,
          message: `${input.url}: tools/list returned a non-string nextCursor`,
        };
      }
      const tools = res.result.tools;
      const nextCursor = Predicate.isString(rawCursor) && rawCursor.length > 0 ? rawCursor : undefined;
      return {
        _tag: "PageOk" as const,
        session: res.session,
        tools,
        nextCursor,
        ttlMs: res.result.ttlMs ?? null,
        cacheScope: res.result.cacheScope ?? null,
      };
    }).pipe(
      Effect.catchTags({
        RpcError: (rpcErr): Effect.Effect<PageOutcome> =>
          rpcErr.http === 401 || rpcErr.http === 403
            ? Effect.succeed({
                _tag: "AuthFailed" as const,
                message: `${input.url}: ${rpcErr.message} (set $${input.tokenEnv} to a bearer token)`,
              })
            : Effect.succeed({
                _tag: "PageFailed" as const,
                message: `${input.url}: ${rpcErr.message}`,
              }),
        InputError: (inputErr): Effect.Effect<PageOutcome> =>
          Effect.succeed({ _tag: "PageFailed" as const, message: inputErr.message }),
      }),
    ),
});

const initLogic = createEffectLogic({
  schemas: { input: PostInputSchema },
  effect: ({ input }): Effect.Effect<InitOutcome, never, HttpClient.HttpClient> =>
    Effect.gen(function* () {
      const res = yield* mcpPost(input);
      const negotiated =
        isRecord(res.result) && Predicate.isString(res.result.protocolVersion)
          ? res.result.protocolVersion
          : input.protocol;
      return { _tag: "InitOk" as const, session: res.session, protocol: negotiated };
    }).pipe(
      Effect.catchTags({
        RpcError: (rpcErr): Effect.Effect<InitOutcome> =>
          rpcErr.http === 401 || rpcErr.http === 403
            ? Effect.succeed({
                _tag: "InitFailed" as const,
                message: `${input.url}: ${rpcErr.message} (set $${input.tokenEnv} to a bearer token)`,
              })
            : Effect.succeed({
                _tag: "InitFailed" as const,
                message: `${input.url}: ${rpcErr.message}`,
              }),
        InputError: (inputErr): Effect.Effect<InitOutcome> =>
          Effect.succeed({ _tag: "InitFailed" as const, message: inputErr.message }),
      }),
    ),
});

const notifyLogic = createEffectLogic({
  schemas: { input: PostInputSchema },
  effect: ({ input }): Effect.Effect<NotifyOutcome, never, HttpClient.HttpClient> =>
    mcpPost(input).pipe(
      Effect.map((res): NotifyOutcome => ({ _tag: "NotifyOk", session: res.session })),
      Effect.catchTags({
        RpcError: (rpcErr): Effect.Effect<NotifyOutcome> =>
          rpcErr.http === 401 || rpcErr.http === 403
            ? Effect.succeed({
                _tag: "NotifyFailed" as const,
                message: `${input.url}: ${rpcErr.message} (set $${input.tokenEnv} to a bearer token)`,
              })
            : Effect.succeed({
                _tag: "NotifyFailed" as const,
                message: `${input.url}: ${rpcErr.message}`,
              }),
        InputError: (inputErr): Effect.Effect<NotifyOutcome> =>
          Effect.succeed({ _tag: "NotifyFailed" as const, message: inputErr.message }),
      }),
    ),
});

const fetchToolsMachine = setupEffect({
  schemas: {
    context: FetchContextSchema,
    input: FetchInputSchema,
  },
  actors: {
    statelessPage: toolsPageLogic,
    initHandshake: initLogic,
    notifyInitialized: notifyLogic,
    sessionPage: toolsPageLogic,
  },
}).createMachine({
  id: "mcp-live-fetch",
  context: ({ input }) => ({
    url: input.url,
    headers: input.headers,
    tokenEnv: input.tokenEnv,
    timeoutSec: input.timeoutSec,
    protocol: input.protocol,
    mode: input.protocol >= STATELESS ? "stateless" : "session",
    session: undefined,
    nextId: 1,
    page: 0,
    cursor: undefined,
    tools: [],
    cache: {},
    errorMessage: undefined,
  }),
  initial: "routing",
  states: {
    routing: {
      always: ({ context }) => ({
        target: context.mode === "stateless" ? "statelessPaging" : "initializing",
      }),
    },
    statelessPaging: {
      invoke: {
        src: "statelessPage",
        input: ({ context }) => ({
          url: context.url,
          headers: context.headers,
          tokenEnv: context.tokenEnv,
          timeoutSec: context.timeoutSec,
          protocol: context.protocol,
          stateless: true,
          session: context.session,
          method: "tools/list",
          params: context.cursor !== undefined ? { cursor: context.cursor } : {},
          msgId: context.nextId,
          notify: false,
        }),
        onDone: ({ context, event }) =>
          Match.value(event.output).pipe(
            Match.tag("AuthFailed", ({ message }) => ({
              target: "failed" as const,
              context: { ...context, errorMessage: message },
            })),
            Match.tag("InvalidResponse", ({ message }) => ({
              target: "failed" as const,
              context: { ...context, errorMessage: message },
            })),
            Match.tag("PageFailed", () => ({
              target: "initializing" as const,
              context: {
                ...context,
                mode: "session" as const,
                protocol: context.protocol < HANDSHAKE_PROTOCOL ? context.protocol : HANDSHAKE_PROTOCOL,
                session: undefined,
                nextId: 1,
                page: 0,
                cursor: undefined,
                tools: [],
                cache: {},
              },
            })),
            Match.tag("PageOk", (ok) => {
              const cache = context.page === 0 ? { ttlMs: ok.ttlMs, cacheScope: ok.cacheScope } : context.cache;
              const tools = [...context.tools, ...ok.tools];
              if (ok.nextCursor !== undefined && context.page + 1 < MAX_PAGES) {
                return {
                  target: "statelessPaging" as const,
                  reenter: true,
                  context: {
                    ...context,
                    session: ok.session,
                    nextId: context.nextId + 1,
                    page: context.page + 1,
                    cursor: ok.nextCursor,
                    tools,
                    cache,
                  },
                };
              }
              if (ok.nextCursor !== undefined) {
                return {
                  target: "failed" as const,
                  context: {
                    ...context,
                    errorMessage: "tools/list pagination did not end after 1000 pages",
                  },
                };
              }
              return {
                target: "done" as const,
                context: {
                  ...context,
                  session: ok.session,
                  nextId: context.nextId + 1,
                  tools,
                  cache,
                },
              };
            }),
            Match.exhaustive,
          ),
      },
    },
    initializing: {
      invoke: {
        src: "initHandshake",
        input: ({ context }) => ({
          url: context.url,
          headers: context.headers,
          tokenEnv: context.tokenEnv,
          timeoutSec: context.timeoutSec,
          protocol: context.protocol,
          stateless: false,
          session: context.session,
          method: "initialize",
          params: {
            protocolVersion: context.protocol,
            capabilities: {},
            clientInfo: CLIENT_INFO,
          },
          msgId: context.nextId,
          notify: false,
        }),
        onDone: ({ context, event }) =>
          Match.value(event.output).pipe(
            Match.tag("InitFailed", ({ message }) => ({
              target: "failed" as const,
              context: { ...context, errorMessage: message },
            })),
            Match.tag("InitOk", (ok) => ({
              target: "notifying" as const,
              context: {
                ...context,
                session: ok.session,
                protocol: ok.protocol,
                nextId: context.nextId + 1,
              },
            })),
            Match.exhaustive,
          ),
      },
    },
    notifying: {
      invoke: {
        src: "notifyInitialized",
        input: ({ context }) => ({
          url: context.url,
          headers: context.headers,
          tokenEnv: context.tokenEnv,
          timeoutSec: context.timeoutSec,
          protocol: context.protocol,
          stateless: false,
          session: context.session,
          method: "notifications/initialized",
          notify: true,
        }),
        onDone: ({ context, event }) =>
          Match.value(event.output).pipe(
            Match.tag("NotifyFailed", ({ message }) => ({
              target: "failed" as const,
              context: { ...context, errorMessage: message },
            })),
            Match.tag("NotifyOk", (ok) => ({
              target: "sessionPaging" as const,
              context: { ...context, session: ok.session },
            })),
            Match.exhaustive,
          ),
      },
    },
    sessionPaging: {
      invoke: {
        src: "sessionPage",
        input: ({ context }) => ({
          url: context.url,
          headers: context.headers,
          tokenEnv: context.tokenEnv,
          timeoutSec: context.timeoutSec,
          protocol: context.protocol,
          stateless: false,
          session: context.session,
          method: "tools/list",
          params: context.cursor !== undefined ? { cursor: context.cursor } : {},
          msgId: context.nextId,
          notify: false,
        }),
        onDone: ({ context, event }) =>
          Match.value(event.output).pipe(
            Match.tag("AuthFailed", ({ message }) => ({
              target: "failed" as const,
              context: { ...context, errorMessage: message },
            })),
            Match.tag("InvalidResponse", ({ message }) => ({
              target: "failed" as const,
              context: { ...context, errorMessage: message },
            })),
            Match.tag("PageFailed", ({ message }) => ({
              target: "failed" as const,
              context: { ...context, errorMessage: message },
            })),
            Match.tag("PageOk", (ok) => {
              const cache = context.page === 0 ? { ttlMs: ok.ttlMs, cacheScope: ok.cacheScope } : context.cache;
              const tools = [...context.tools, ...ok.tools];
              if (ok.nextCursor !== undefined && context.page + 1 < MAX_PAGES) {
                return {
                  target: "sessionPaging" as const,
                  reenter: true,
                  context: {
                    ...context,
                    session: ok.session,
                    nextId: context.nextId + 1,
                    page: context.page + 1,
                    cursor: ok.nextCursor,
                    tools,
                    cache,
                  },
                };
              }
              if (ok.nextCursor !== undefined) {
                return {
                  target: "failed" as const,
                  context: {
                    ...context,
                    errorMessage: "tools/list pagination did not end after 1000 pages",
                  },
                };
              }
              return {
                target: "done" as const,
                context: {
                  ...context,
                  session: ok.session,
                  nextId: context.nextId + 1,
                  tools,
                  cache,
                },
              };
            }),
            Match.exhaustive,
          ),
      },
    },
    done: { type: "final" },
    failed: { type: "final" },
  },
});

const mergeHeaders = (
  userAgent: string,
  token: string | undefined,
  extra: Readonly<Record<string, string>>,
): Record<string, string> => {
  const folded = new Map<string, readonly [string, string]>();
  folded.set("user-agent", ["User-Agent", userAgent]);
  if (token) folded.set("authorization", ["Authorization", `Bearer ${token}`]);
  for (const [key, value] of Object.entries(extra)) {
    folded.set(key.toLowerCase(), [key, value]);
  }
  const out: Record<string, string> = {};
  for (const [origKey, val] of folded.values()) {
    out[origKey] = val;
  }
  return out;
};

export const fetchTools = (
  url: string,
  opts?: {
    readonly tokenEnv?: string | undefined;
    readonly headerEnvs?: Readonly<Record<string, string>> | undefined;
    readonly timeoutSec?: number | undefined;
    readonly protocol?: string | undefined;
    readonly userAgent?: string | undefined;
  },
): Effect.Effect<LiveFetchResult, InputError, HttpClient.HttpClient> =>
  Effect.scoped(
    Effect.gen(function* () {
      const tokenEnv = opts?.tokenEnv ?? "MCP_TOKEN";
      const timeoutSec = opts?.timeoutSec ?? 30;
      const protocol = opts?.protocol ?? STATELESS;
      const userAgent = opts?.userAgent ?? USER_AGENT;
      const token = process.env[tokenEnv];
      const extra: Record<string, string> = {};
      for (const [header, envName] of Object.entries(opts?.headerEnvs ?? {})) {
        const value = process.env[envName];
        if (value === undefined) {
          return yield* new InputError({
            message: `environment variable ${envName} for header ${header} is not set`,
          });
        }
        extra[header] = value;
      }
      const headers = mergeHeaders(userAgent, token, extra);
      const actor = yield* createEffectActor(fetchToolsMachine, {
        input: { url, headers, tokenEnv, timeoutSec, protocol },
      });
      const snapshot = yield* waitFor(actor, (snap) => snap.matches("done") || snap.matches("failed"), {
        timeout: Duration.seconds(Math.max(timeoutSec * 5, 30)),
      }).pipe(Effect.mapError((failure) => new InputError({ message: `${url}: ${formatBoundaryError(failure)}` })));
      if (snapshot.matches("failed")) {
        return yield* new InputError({
          message: snapshot.context.errorMessage ?? `${url}: live fetch failed`,
        });
      }
      return {
        tools: snapshot.context.tools,
        live: {
          protocol: snapshot.context.protocol,
          mode: snapshot.context.mode,
          cache: snapshot.context.cache,
        },
      };
    }),
  );
