/**
 * Recoverable vs lost vs unaged pending URIs for `/metadata-status`
 * (ADR 0020 amendment). Pure over listed pending rows + storage retention +
 * now — no I/O.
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
  /**
   * Pending URIs the status cannot age: no indexed URI-current time, or no
   * storage row (ADR 0020 amendment; ADR 0021 — same rule for passport and
   * kar_pro).
   */
  unagedPendingCount: number;
};

function isoFromUnixSec(sec: number): string {
  return new Date(sec * 1000).toISOString();
}

function canAge(p: PendingUri): boolean {
  if (p.becameCurrentAtSec == null) return false;
  return storageNamespaceRow(p.namespace) != null;
}

/**
 * A pending URI is *recoverable* when it can be aged and its storage row is
 * permanent, or ephemeral and still within the row's retention. Ephemeral
 * URIs past retention are *lost*. URIs that cannot be aged are *unaged*.
 */
export function summarizePendingCaptureHealth(
  pending: readonly PendingUri[],
  nowMs: number,
): PendingCaptureHealth {
  let lostPastRetentionCount = 0;
  let unagedPendingCount = 0;
  let oldestSec: number | null = null;

  for (const p of pending) {
    if (!canAge(p)) {
      unagedPendingCount += 1;
      continue;
    }
    const ns = storageNamespaceRow(p.namespace);
    const became = p.becameCurrentAtSec;
    if (ns == null || became == null) {
      unagedPendingCount += 1;
      continue;
    }
    const row = storageServiceRow(ns.serviceId);

    if (row.dataRetention === "permanent" || row.retentionMs == null) {
      if (oldestSec == null || became < oldestSec) oldestSec = became;
      continue;
    }

    const ageMs = nowMs - became * 1000;
    if (ageMs >= row.retentionMs) {
      lostPastRetentionCount += 1;
      continue;
    }
    if (oldestSec == null || became < oldestSec) oldestSec = became;
  }

  return {
    pendingUriCount: pending.length,
    oldestRecoverablePendingAt:
      oldestSec == null ? null : isoFromUnixSec(oldestSec),
    lostPastRetentionCount,
    unagedPendingCount,
  };
}
