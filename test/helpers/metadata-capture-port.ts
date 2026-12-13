/**
 * Capture port the #101 service binds to (ADR 0020 §b / §c).
 * Checks are written against this surface.
 */

import type pg from "pg";

import type { CaptureWorld } from "@/lib/metadata-capture/world";

export type DocumentKind = "passport" | "kar_pro";

export type PendingUri = {
  kind: DocumentKind;
  namespace: number;
  uri: string;
  /** Capture harness ignores this; product status lists set it from the indexed row. */
  becameCurrentAtSec: number | null;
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

/**
 * ADR 0020 Context 9 properties, plus request-scope for §c gateway/URI bounds
 * (not P4 — outside-namespace or outside-form requests).
 */
export type PropertyId = "P1" | "P2" | "P3" | "P4" | "request_scope";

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
