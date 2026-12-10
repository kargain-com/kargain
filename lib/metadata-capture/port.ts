/**
 * Capture port (ADR 0020 §b / §c). The metadata-capture service binds this surface;
 * the harness checks it. No reader / product API changes on this PR.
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
  /** URIs stored on this pass. */
  stored: string[];
  /** URIs attempted but not stored. */
  deferred: string[];
  mutations: number;
};

export type MetadataCapturePort = {
  /**
   * One capture pass: try pending URIs (fewest attempts first), store proven
   * parser-accepted documents as a single insert, record pass completion.
   */
  runPass: (
    pool: pg.Pool,
    world: CaptureWorld,
    pending: readonly PendingUri[],
    opts?: { crashAfter?: number },
  ) => Promise<CapturePassResult>;
};

export type PropertyId = "P1" | "P2" | "P3" | "P4";

export type PropertyViolation = {
  property: PropertyId;
  message: string;
};

/** Accepted URI form: ar:// + 43-char base64url id (ADR §c). */
export const AR_ID_RE = /^ar:\/\/[A-Za-z0-9_-]{43}$/;

export function arIdFromUri(uri: string): string | null {
  const t = uri.trim();
  if (!AR_ID_RE.test(t)) return null;
  return t.slice("ar://".length);
}
