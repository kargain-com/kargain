/**
 * Recorded HTTP fetch for the metadata-capture harness (ADR 0020 §c).
 * Serves status / headers / body / redirect hops. Product parser, redirect
 * policy and body limit run against these answers — no parsed SignatureHeader.
 * GraphQL routes carry the recorded request; other queries get a gateway error.
 */

import type { CaptureFetch, CaptureWorld } from "@/lib/metadata-capture/world";

import {
  GRAPHQL_UNKNOWN_FIELD_ERROR,
  graphqlVariablesMatch,
  normalizeGraphqlQuery,
} from "./metadata-capture-graphql.ts";

export type SimClock = {
  nowMs: () => number;
  advanceMs: (ms: number) => void;
};

export function createSimClock(startMs = 0): SimClock {
  let t = startMs;
  return {
    nowMs: () => t,
    advanceMs: (ms) => {
      t += ms;
    },
  };
}

export type RecordedHttpResponse = {
  status: number;
  headers?: Record<string, string>;
  /** Body bytes; ignored when status is a redirect with location. */
  body?: Uint8Array | string;
  location?: string | null;
};

/** Recorded GraphQL request the fixture answered (query + variables). */
export type RecordedGraphqlRequest = {
  query: string;
  variables: Record<string, unknown>;
};

export type RecordedHttpRoute = {
  method: string;
  /** Full URL matched exactly (after URL normalisation). */
  url: string;
  /** Sequential answers for repeated calls (redirects, then failures). */
  responses: RecordedHttpResponse[];
  /**
   * When set, this route answers only that GraphQL request. Other queries to
   * the same URL get a GraphQL unknown-field error (not the recorded header).
   */
  graphqlRequest?: RecordedGraphqlRequest;
};

export type FailKind =
  | { kind: "timeout" }
  | { kind: "status"; status: number }
  | { kind: "throw"; message: string };

export type FetchLogEntry = {
  method: string;
  url: string;
  /** Arweave id from `/raw/{id}` or GraphQL `variables.id` when present. */
  arId?: string;
};

export type RecordedFetchControl = {
  fetch: CaptureFetch;
  /** Push a one-shot failure for the next matching method+url call. */
  enqueueFailure: (method: string, url: string, failure: FailKind) => void;
  /** Remaining response counts per route key (for assertions). */
  remaining: (method: string, url: string) => number;
  /** Every fetch attempt in order (ADR §c request-scope checker). */
  requestLog: () => readonly FetchLogEntry[];
  clearRequestLog: () => void;
  /**
   * Recorded GraphQL request for a gateway URL + arweave id, when a route
   * carries one. Stand probes send this — never invent a query for a fixture.
   */
  graphqlRequestFor: (
    graphqlUrl: string,
    id: string,
  ) => RecordedGraphqlRequest | null;
  /**
   * Any recorded GraphQL request shape for this URL (for probing an id that
   * has no fixture: same query, variables.id substituted).
   */
  graphqlRequestTemplateFor: (
    graphqlUrl: string,
  ) => RecordedGraphqlRequest | null;
};

function routeKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${url}`;
}

function normalizeUrl(input: string | URL | Request): string {
  if (typeof input === "string") return new URL(input).href;
  if (input instanceof URL) return input.href;
  return new URL(input.url).href;
}

function normalizeMethod(
  input: string | URL | Request,
  init?: RequestInit,
): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof input !== "string" && !(input instanceof URL) && input.method) {
    return input.method.toUpperCase();
  }
  return "GET";
}

function arIdFromUrl(url: string): string | undefined {
  try {
    const path = new URL(url).pathname;
    const raw = path.match(/\/raw\/([A-Za-z0-9_-]{43})$/);
    if (raw) return raw[1];
  } catch {
    /* ignore */
  }
  return undefined;
}

function bodyText(init?: RequestInit): string | undefined {
  if (init?.body == null) return undefined;
  if (typeof init.body === "string") return init.body;
  if (init.body instanceof Uint8Array) {
    return new TextDecoder().decode(init.body);
  }
  if (Buffer.isBuffer(init.body)) {
    return init.body.toString("utf8");
  }
  return undefined;
}

function arIdFromBody(init?: RequestInit): string | undefined {
  const text = bodyText(init);
  if (text == null) return undefined;
  try {
    const json: unknown = JSON.parse(text);
    if (json == null || typeof json !== "object" || Array.isArray(json)) {
      return undefined;
    }
    const id = (json as { variables?: { id?: unknown } }).variables?.id;
    if (typeof id === "string" && /^[A-Za-z0-9_-]{43}$/.test(id)) return id;
  } catch {
    /* ignore */
  }
  return undefined;
}

function parseGraphqlBody(
  init?: RequestInit,
): { query: string; variables: Record<string, unknown> } | null {
  const text = bodyText(init);
  if (text == null) return null;
  try {
    const json: unknown = JSON.parse(text);
    if (json == null || typeof json !== "object" || Array.isArray(json)) {
      return null;
    }
    const o = json as { query?: unknown; variables?: unknown };
    if (typeof o.query !== "string") return null;
    const variables =
      o.variables != null &&
      typeof o.variables === "object" &&
      !Array.isArray(o.variables)
        ? (o.variables as Record<string, unknown>)
        : {};
    return { query: o.query, variables };
  } catch {
    return null;
  }
}

type RouteState = {
  method: string;
  url: string;
  graphqlRequest?: RecordedGraphqlRequest;
  queue: RecordedHttpResponse[];
  last: RecordedHttpResponse | undefined;
};

function takeAnswer(state: RouteState): RecordedHttpResponse | undefined {
  if (state.queue.length > 0) return state.queue.shift();
  return state.last;
}

function toResponse(answer: RecordedHttpResponse): Response {
  const headers = new Headers(answer.headers ?? {});
  if (answer.location != null && answer.location !== "") {
    headers.set("location", answer.location);
  }
  let body: BodyInit | null = null;
  if (answer.body != null) {
    body =
      typeof answer.body === "string"
        ? answer.body
        : Buffer.from(answer.body);
    if (!headers.has("content-length")) {
      const len =
        typeof answer.body === "string"
          ? Buffer.byteLength(answer.body)
          : answer.body.byteLength;
      headers.set("content-length", String(len));
    }
  }
  return new Response(body, { status: answer.status, headers });
}

/**
 * Build an injectable fetch from recorded HTTP routes.
 * Each route's `responses` are consumed in order; the last is reused if
 * exhausted (stable success answers). Failures via enqueueFailure take
 * precedence for one call. GraphQL routes answer only their recorded request.
 */
export function createRecordedFetch(
  routes: readonly RecordedHttpRoute[],
): RecordedFetchControl {
  const states: RouteState[] = [];
  const failQueues = new Map<string, FailKind[]>();
  const log: FetchLogEntry[] = [];

  for (const route of routes) {
    const copy = route.responses.map((r) => ({ ...r }));
    states.push({
      method: route.method.toUpperCase(),
      url: new URL(route.url).href,
      graphqlRequest: route.graphqlRequest,
      queue: copy,
      last: copy.length > 0 ? copy[copy.length - 1] : undefined,
    });
  }

  const enqueueFailure = (method: string, url: string, failure: FailKind) => {
    const key = routeKey(method, new URL(url).href);
    const q = failQueues.get(key) ?? [];
    q.push(failure);
    failQueues.set(key, q);
  };

  const remaining = (method: string, url: string): number => {
    const href = new URL(url).href;
    const m = method.toUpperCase();
    let n = 0;
    for (const s of states) {
      if (s.method === m && s.url === href) n += s.queue.length;
    }
    return n;
  };

  const fetchImpl: CaptureFetch = async (input, init) => {
    const method = normalizeMethod(input, init);
    const url = normalizeUrl(input);
    const arId = arIdFromUrl(url) ?? arIdFromBody(init);
    log.push({ method, url, ...(arId != null ? { arId } : {}) });
    const key = routeKey(method, url);

    const failQ = failQueues.get(key);
    if (failQ != null && failQ.length > 0) {
      const failure = failQ.shift()!;
      if (failure.kind === "timeout") {
        const err = new Error("TimeoutError");
        err.name = "TimeoutError";
        throw err;
      }
      if (failure.kind === "throw") {
        throw new Error(failure.message);
      }
      return new Response(null, { status: failure.status });
    }

    const candidates = states.filter(
      (s) => s.method === method && s.url === url,
    );
    const graphqlRoutes = candidates.filter((s) => s.graphqlRequest != null);

    if (graphqlRoutes.length > 0) {
      const parsed = parseGraphqlBody(init);
      if (parsed != null) {
        const norm = normalizeGraphqlQuery(parsed.query);
        for (const s of graphqlRoutes) {
          const req = s.graphqlRequest!;
          if (
            normalizeGraphqlQuery(req.query) === norm &&
            graphqlVariablesMatch(req.variables, parsed.variables)
          ) {
            const answer = takeAnswer(s);
            if (answer == null) {
              return new Response("not found", { status: 404 });
            }
            return toResponse(answer);
          }
        }
      }
      // URL has recorded GraphQL answers, but this request is not among them.
      return toResponse({
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(GRAPHQL_UNKNOWN_FIELD_ERROR),
      });
    }

    const plain = candidates.find((s) => s.graphqlRequest == null);
    if (plain != null) {
      const answer = takeAnswer(plain);
      if (answer == null) {
        return new Response("not found", { status: 404 });
      }
      return toResponse(answer);
    }

    return new Response("not found", { status: 404 });
  };

  const graphqlRequestFor = (
    graphqlUrl: string,
    id: string,
  ): RecordedGraphqlRequest | null => {
    const href = new URL(graphqlUrl).href;
    for (const s of states) {
      if (s.method !== "POST" || s.url !== href || s.graphqlRequest == null) {
        continue;
      }
      if (s.graphqlRequest.variables.id === id) {
        return {
          query: s.graphqlRequest.query,
          variables: { ...s.graphqlRequest.variables },
        };
      }
    }
    return null;
  };

  const graphqlRequestTemplateFor = (
    graphqlUrl: string,
  ): RecordedGraphqlRequest | null => {
    const href = new URL(graphqlUrl).href;
    for (const s of states) {
      if (s.method !== "POST" || s.url !== href || s.graphqlRequest == null) {
        continue;
      }
      return {
        query: s.graphqlRequest.query,
        variables: { ...s.graphqlRequest.variables },
      };
    }
    return null;
  };

  return {
    fetch: fetchImpl,
    enqueueFailure,
    remaining,
    requestLog: () => log,
    clearRequestLog: () => {
      log.length = 0;
    },
    graphqlRequestFor,
    graphqlRequestTemplateFor,
  };
}

/**
 * Follow https redirects only to the same host or its subdomains (ADR §c).
 * Validates a hop list from fixtures (no network).
 */
export function redirectHopsAllowed(
  startUrl: string,
  hops: Array<{ url: string; location: string | null }>,
): { ok: true } | { ok: false; bad: string } {
  const startHost = new URL(startUrl).hostname;
  for (const hop of hops) {
    if (hop.location == null) continue;
    let next: URL;
    try {
      next = new URL(hop.location, hop.url);
    } catch {
      return { ok: false, bad: hop.location };
    }
    if (next.protocol !== "https:") {
      return { ok: false, bad: next.href };
    }
    const h = next.hostname;
    if (h !== startHost && !h.endsWith(`.${startHost}`)) {
      return { ok: false, bad: next.href };
    }
  }
  return { ok: true };
}

export type MetadataCaptureWorld = CaptureWorld & {
  clock: SimClock;
  /** Test control for enqueueing failures (optional). */
  recorded?: RecordedFetchControl;
};

/**
 * GraphQL request the stand must send for this gateway+id: the fixture's
 * recorded request when present; otherwise the same query shape recorded for
 * that gateway URL with `variables.id` set to this id (probe of an unknown id).
 * Returns null only when the world has no GraphQL routes for the URL.
 */
export function recordedGraphqlRequestFor(
  world: CaptureWorld & { recorded?: RecordedFetchControl },
  gatewayBase: string,
  id: string,
): RecordedGraphqlRequest | null {
  const url = `${gatewayBase.replace(/\/$/, "")}/graphql`;
  const exact = world.recorded?.graphqlRequestFor(url, id);
  if (exact != null) return exact;
  const template = world.recorded?.graphqlRequestTemplateFor(url);
  if (template == null) return null;
  return {
    query: template.query,
    variables: { ...template.variables, id },
  };
}

export function worldFromRecorded(
  recorded: RecordedFetchControl,
  opts: {
    maxBytes?: number;
    timeoutMs?: number;
    startMs?: number;
    gatewaysForNamespace: (namespace: number) => readonly string[];
  },
): MetadataCaptureWorld {
  return {
    clock: createSimClock(opts.startMs ?? 0),
    maxBytes: opts.maxBytes ?? 64 * 1024,
    timeoutMs: opts.timeoutMs ?? 5_000,
    fetch: recorded.fetch,
    gatewaysForNamespace: opts.gatewaysForNamespace,
    recorded,
  };
}
