/**
 * Product capture surface (ADR 0020 §b / §c).
 * The harness keeps its own port types; the bind in the port suite adapts worlds.
 */

import type pg from "pg";

import type { CaptureWorld } from "@/lib/metadata-capture/world";

export type {
  DocumentKind,
  PendingUri,
} from "@/lib/metadata-capture/pending-uri";
export {
  AR_ID_RE,
  arIdFromUri,
} from "@/lib/metadata-capture/pending-uri";

import type { PendingUri } from "@/lib/metadata-capture/pending-uri";

export type CapturePassResult = {
  stored: string[];
  deferred: string[];
  mutations: number;
};

export type ProductMetadataCapture = {
  runPass: (
    pool: pg.Pool,
    world: CaptureWorld,
    pending: readonly PendingUri[],
    opts?: { crashAfter?: number },
  ) => Promise<CapturePassResult>;
};
