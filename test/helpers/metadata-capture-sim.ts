/**
 * Recorded HTTP fetch for the metadata-capture harness (ADR 0020 §c).
 * Serves status / headers / body / redirect hops. Product parser, redirect
 * policy and body limit run against these answers — no parsed SignatureHeader.
 */

import type { CaptureFetch, CaptureWorld } from "@/lib/metadata-capture/world";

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

export type RecordedHttpRoute = {
  method: string;
  /** Full URL matched exactly (after URL normalisation). */
  url: string;
  /** Sequential answers for repeated calls (redirects, then failures). */
  responses: RecordedHttpResponse[];
};

export type FailKind =
  | { kind: "timeout" }
  | { kind: "status"; status: number }
  | { kind: "throw"; message: string };

export type RecordedFetchControl = {
  fetch: CaptureFetch;
  /** Push a one-shot failure for the next matching method+url call. */
  enqueueFailure: (method: string, url: string, failure: FailKind) => void;
  /** Remaining response counts per route key (for assertions). */
  remaining: (method: string, url: string) => number;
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

/**
 * Build an injectable fetch from recorded HTTP routes.
 * Each route's `responses` are consumed in order; the last is reused if
 * exhausted (stable success answers). Failures via enqueueFailure take
 * precedence for one call.
 */
export function createRecordedFetch(
  routes: readonly RecordedHttpRoute[],
): RecordedFetchControl {
  const queues = new Map<string, RecordedHttpResponse[]>();
  const last = new Map<string, RecordedHttpResponse>();
  const failQueues = new Map<string, FailKind[]>();

  for (const route of routes) {
    const key = routeKey(route.method, route.url);
    const copy = route.responses.map((r) => ({ ...r }));
    queues.set(key, copy);
    if (copy.length > 0) last.set(key, copy[copy.length - 1]!);
  }

  const enqueueFailure = (method: string, url: string, failure: FailKind) => {
    const key = routeKey(method, url);
    const q = failQueues.get(key) ?? [];
    q.push(failure);
    failQueues.set(key, q);
  };

  const remaining = (method: string, url: string): number => {
    return queues.get(routeKey(method, url))?.length ?? 0;
  };

  const fetchImpl: CaptureFetch = async (input, init) => {
    const method = normalizeMethod(input, init);
    const url = normalizeUrl(input);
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

    const q = queues.get(key);
    let answer: RecordedHttpResponse | undefined;
    if (q != null && q.length > 0) {
      answer = q.shift();
    } else {
      answer = last.get(key);
    }
    if (answer == null) {
      return new Response("not found", { status: 404 });
    }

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
  };

  return { fetch: fetchImpl, enqueueFailure, remaining };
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
