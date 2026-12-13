/**
 * Recoverable vs lost pending URIs for `/metadata-status` (ADR 0020 amendment).
 * Pure over listed pending rows + storage retention + now — no I/O.
 */

import type { PendingUri } from "@/lib/metadata-capture/pending-uri";
import {
  storageNamespaceRow,
  storageServiceRow,
} from "@/lib/storage/storage-service-rows";

export type PendingCaptureHealth = {
  pendingUriCount: number;
  /** ISO time of the oldest recoverable pending URI; null when none. */
  oldestRecoverablePendingAt: string | null;
  /** Pending URIs on an ephemeral row whose age is past that row's retention. */
  lostPastRetentionCount: number;
};

function isoFromUnixSec(sec: number): string {
  return new Date(sec * 1000).toISOString();
}

/**
 * A pending URI is *recoverable* when its storage row is permanent, or when it
 * is ephemeral and still within the row's retention. Ephemeral URIs past
 * retention are *lost*. A URI whose indexed row has no usable time is neither
 * age-classified nor invented into either bucket.
 */
export function summarizePendingCaptureHealth(
  pending: readonly PendingUri[],
  nowMs: number,
): PendingCaptureHealth {
  let lostPastRetentionCount = 0;
  let oldestSec: number | null = null;

  for (const p of pending) {
    const ns = storageNamespaceRow(p.namespace);
    if (ns == null) continue;
    const row = storageServiceRow(ns.serviceId);

    if (row.dataRetention === "permanent" || row.retentionMs == null) {
      if (p.becameCurrentAtSec != null) {
        if (oldestSec == null || p.becameCurrentAtSec < oldestSec) {
          oldestSec = p.becameCurrentAtSec;
        }
      }
      continue;
    }

    if (p.becameCurrentAtSec == null) continue;
    const ageMs = nowMs - p.becameCurrentAtSec * 1000;
    if (ageMs >= row.retentionMs) {
      lostPastRetentionCount += 1;
      continue;
    }
    if (oldestSec == null || p.becameCurrentAtSec < oldestSec) {
      oldestSec = p.becameCurrentAtSec;
    }
  }

  return {
    pendingUriCount: pending.length,
    oldestRecoverablePendingAt:
      oldestSec == null ? null : isoFromUnixSec(oldestSec),
    lostPastRetentionCount,
  };
}
