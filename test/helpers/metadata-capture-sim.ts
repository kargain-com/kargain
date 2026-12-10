/**
 * Simulated storage gateways + controlled clock for the metadata-capture harness.
 * Replays recorded / harness-minted fixtures and injects failures. No live network.
 */

import type { SignatureHeader } from "../fixtures/ar-gateway-metadata/index.ts";

export type GatewayFailure =
  | { kind: "timeout" }
  | { kind: "status"; status: number }
  | { kind: "oversized"; bytes: number }
  | { kind: "unreadable" }
  | { kind: "wrong_bytes"; bytes: Uint8Array }
  | { kind: "wrong_header"; header: SignatureHeader };

export type GatewayAnswer = {
  raw?: Uint8Array;
  header?: SignatureHeader | null;
  rawStatus?: number;
  headerStatus?: number;
  failure?: GatewayFailure;
};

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

export type MetadataGatewaySim = {
  base: string;
  /** id → answer */
  byId: Map<string, GatewayAnswer>;
  /** Override next N calls for an id. */
  failQueue: Map<string, GatewayFailure[]>;
};

export type MetadataCaptureWorld = {
  gateways: MetadataGatewaySim[];
  clock: SimClock;
  /** Body size limit (ADR §c / product 64 KiB). */
  maxBytes: number;
  /** Request timeout (ms); used by the reference when failure is timeout. */
  timeoutMs: number;
};

/** Adapt the sim world to the product CaptureWorld transport. */
export function asCaptureWorld(
  world: MetadataCaptureWorld,
): import("@/lib/metadata-capture/world").CaptureWorld {
  return {
    gateways: world.gateways.map((g) => ({ base: g.base })),
    clock: world.clock,
    maxBytes: world.maxBytes,
    timeoutMs: world.timeoutMs,
    fetchHeader: (base, id) => simFetchHeader(world, base, id),
    fetchRaw: (base, id) => simFetchRaw(world, base, id),
  };
}

/** Bind a product/reference port so harness suites can pass MetadataCaptureWorld. */
export function bindSimCapturePort(
  port: import("@/lib/metadata-capture/port").MetadataCapturePort,
): {
  runPass: (
    pool: import("pg").Pool,
    world: MetadataCaptureWorld,
    pending: readonly import("@/lib/metadata-capture/port").PendingUri[],
    opts?: { crashAfter?: number },
  ) => Promise<import("@/lib/metadata-capture/port").CapturePassResult>;
} {
  return {
    runPass: (pool, world, pending, opts) =>
      port.runPass(pool, asCaptureWorld(world), pending, opts),
  };
}

export function createGatewaySim(
  base: string,
  entries: Array<{ id: string; answer: GatewayAnswer }>,
): MetadataGatewaySim {
  return {
    base,
    byId: new Map(entries.map((e) => [e.id, e.answer])),
    failQueue: new Map(),
  };
}

export function enqueueGatewayFailure(
  gw: MetadataGatewaySim,
  id: string,
  failure: GatewayFailure,
): void {
  const q = gw.failQueue.get(id) ?? [];
  q.push(failure);
  gw.failQueue.set(id, q);
}

export type GatewayFetchResult =
  | { kind: "raw"; bytes: Uint8Array }
  | { kind: "header"; header: SignatureHeader }
  | { kind: "none"; reason: string };

function takeFailure(
  gw: MetadataGatewaySim,
  id: string,
): GatewayFailure | null {
  const q = gw.failQueue.get(id);
  if (q == null || q.length === 0) return null;
  return q.shift() ?? null;
}

/**
 * Follow https redirects only to the same host or its subdomains (ADR §c).
 * Simulated answers have no redirects; this validates a hop list from fixtures.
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

export async function simFetchRaw(
  world: MetadataCaptureWorld,
  gatewayBase: string,
  id: string,
): Promise<GatewayFetchResult> {
  const gw = world.gateways.find((g) => g.base === gatewayBase);
  if (gw == null) return { kind: "none", reason: "unknown_gateway" };
  const failure = takeFailure(gw, id) ?? gw.byId.get(id)?.failure ?? null;
  if (failure != null) {
    if (failure.kind === "timeout") {
      return { kind: "none", reason: "timeout" };
    }
    if (failure.kind === "status") {
      return { kind: "none", reason: `status_${failure.status}` };
    }
    if (failure.kind === "oversized") {
      // Cap abandons without reading to the end when Content-Length exceeds.
      if (failure.bytes > world.maxBytes) {
        return { kind: "none", reason: "oversized" };
      }
      return { kind: "raw", bytes: new Uint8Array(failure.bytes) };
    }
    if (failure.kind === "unreadable") {
      return { kind: "none", reason: "unreadable" };
    }
    if (failure.kind === "wrong_bytes") {
      return { kind: "raw", bytes: failure.bytes };
    }
    // wrong_header applies to GraphQL path
  }
  const answer = gw.byId.get(id);
  if (answer == null) return { kind: "none", reason: "missing" };
  if (answer.rawStatus != null && answer.rawStatus >= 400) {
    return { kind: "none", reason: `status_${answer.rawStatus}` };
  }
  if (answer.raw == null) return { kind: "none", reason: "no_body" };
  if (answer.raw.byteLength > world.maxBytes) {
    return { kind: "none", reason: "oversized" };
  }
  return { kind: "raw", bytes: answer.raw };
}

export async function simFetchHeader(
  world: MetadataCaptureWorld,
  gatewayBase: string,
  id: string,
): Promise<GatewayFetchResult> {
  const gw = world.gateways.find((g) => g.base === gatewayBase);
  if (gw == null) return { kind: "none", reason: "unknown_gateway" };
  const failure = takeFailure(gw, id) ?? gw.byId.get(id)?.failure ?? null;
  if (failure != null) {
    if (failure.kind === "timeout") {
      return { kind: "none", reason: "timeout" };
    }
    if (failure.kind === "status") {
      return { kind: "none", reason: `status_${failure.status}` };
    }
    if (failure.kind === "wrong_header") {
      return { kind: "header", header: failure.header };
    }
    if (failure.kind === "unreadable") {
      return { kind: "none", reason: "unreadable" };
    }
  }
  const answer = gw.byId.get(id);
  if (answer == null) return { kind: "none", reason: "missing" };
  if (answer.headerStatus != null && answer.headerStatus >= 400) {
    return { kind: "none", reason: `status_${answer.headerStatus}` };
  }
  if (answer.header == null) return { kind: "none", reason: "no_header" };
  return { kind: "header", header: answer.header };
}
