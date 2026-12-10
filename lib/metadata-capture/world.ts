/**
 * Capture world: gateways, clock, limits, and fetch transport (ADR 0020 §c).
 * Production builds an HTTP world; the harness injects a simulated transport.
 */

import type { SignatureHeader } from "@/lib/metadata-capture/signature-header";

export type CaptureClock = {
  nowMs: () => number;
};

export type CaptureFetchResult =
  | { kind: "raw"; bytes: Uint8Array }
  | { kind: "header"; header: SignatureHeader }
  | { kind: "none"; reason: string };

export type CaptureWorld = {
  gateways: Array<{ base: string }>;
  clock: CaptureClock;
  /** Body size limit (ADR §c / product 64 KiB). */
  maxBytes: number;
  /** Request timeout (ms). */
  timeoutMs: number;
  fetchHeader: (gatewayBase: string, id: string) => Promise<CaptureFetchResult>;
  fetchRaw: (gatewayBase: string, id: string) => Promise<CaptureFetchResult>;
};

export function createWallClock(): CaptureClock {
  return { nowMs: () => Date.now() };
}
