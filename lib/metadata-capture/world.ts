/**
 * Capture world: clock, limits, injectable fetch, and per-namespace gateways
 * (ADR 0020 §c). Production binds gateways to the storage row; tests inject
 * a map so a namespace can have two gateways without a product registry row.
 */

export type CaptureClock = {
  nowMs: () => number;
};

/** Same surface as global fetch; injectable for recorded HTTP in tests. */
export type CaptureFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type CaptureWorld = {
  clock: CaptureClock;
  /** Body size limit (ADR §c / product 64 KiB). */
  maxBytes: number;
  /** Request timeout (ms). */
  timeoutMs: number;
  fetch: CaptureFetch;
  /**
   * Read gateways for one namespace. Production: storage row only.
   * Never a union of pending namespaces.
   */
  gatewaysForNamespace: (namespace: number) => readonly string[];
};

export function createWallClock(): CaptureClock {
  return { nowMs: () => Date.now() };
}
