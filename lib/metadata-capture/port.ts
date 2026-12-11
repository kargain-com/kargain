/**
 * Product capture surface (ADR 0020 §b / §c).
 * The harness keeps its own port types; the bind in the port suite adapts worlds.
 */

import type pg from "pg";

import type { CaptureWorld } from "@/lib/metadata-capture/world";

export type DocumentKind = "passport" | "kar_pro";

export type PendingUri = {
  kind: DocumentKind;
  namespace: number;
  uri: string;
};

export type CapturePassResult = {
  stored: string[];
  deferred: string[];
  mutations: number;
};

/**
 * Accepted URI form — kept independent of the harness copy so a product
 * drift cannot silence a harness red (ADR / #117).
 */
export const AR_ID_RE = /^ar:\/\/[A-Za-z0-9_-]{43}$/;

export function arIdFromUri(uri: string): string | null {
  const t = uri.trim();
  if (!AR_ID_RE.test(t)) return null;
  return t.slice("ar://".length);
}

export type ProductMetadataCapture = {
  runPass: (
    pool: pg.Pool,
    world: CaptureWorld,
    pending: readonly PendingUri[],
    opts?: { crashAfter?: number },
  ) => Promise<CapturePassResult>;
};
