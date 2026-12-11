/**
 * Capture world: clock, limits, and injectable fetch (ADR 0020 §c).
 * Production passes globalThis.fetch; tests serve recorded HTTP answers.
 * Gateways come from the URI's storage row — not from this world.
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
};

export function createWallClock(): CaptureClock {
  return { nowMs: () => Date.now() };
}
