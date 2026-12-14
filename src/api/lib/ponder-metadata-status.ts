/**
 * `GET /metadata-status` facts: last completed capture pass, pending URI
 * counts, and the oldest recoverable pending URI (ADR 0020 §d + amendment).
 * The #104 canary reads it.
 */

import type pg from "pg";

import { loadPendingCaptureHealth } from "../../../lib/metadata-capture/pending-uris.js";
import { METADATA_SCHEMA } from "../../../lib/metadata-capture/schema-name.js";

import { getEntityPool } from "../../lib/ponder-passport-entity.js";

export type MetadataStatus = {
  /** ISO time of the last completed pass; null until one has completed. */
  lastPassCompletedAt: string | null;
  pendingUriCount: number;
  /**
   * ISO time the oldest recoverable pending URI became current on the indexed
   * row; null when there is no recoverable pending URI.
   */
  oldestRecoverablePendingAt: string | null;
  /** Pending URIs on an ephemeral row past that row's retention. */
  lostPastRetentionCount: number;
  /**
   * Pending URIs that cannot be aged (no indexed URI-current time, including
   * every verifier URI until that column exists). Printed by the canary; never a
   * finding.
   */
  unagedPendingCount: number;
};

export async function loadMetadataStatus(
  pool: pg.Pool = getEntityPool(),
): Promise<MetadataStatus> {
  const [pass, health] = await Promise.all([
    pool.query<{ completed_at: Date }>(
      `SELECT completed_at FROM ${METADATA_SCHEMA}.capture_pass WHERE id = 1`,
    ),
    loadPendingCaptureHealth(pool),
  ]);
  const completedAt = pass.rows[0]?.completed_at;
  return {
    lastPassCompletedAt: completedAt ? completedAt.toISOString() : null,
    pendingUriCount: health.pendingUriCount,
    oldestRecoverablePendingAt: health.oldestRecoverablePendingAt,
    lostPastRetentionCount: health.lostPastRetentionCount,
    unagedPendingCount: health.unagedPendingCount,
  };
}
