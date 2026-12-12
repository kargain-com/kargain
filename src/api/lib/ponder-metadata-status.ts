/**
 * `GET /metadata-status` facts: last completed capture pass and the number of
 * URIs still without a document (ADR 0020 §d). The #104 canary reads it.
 */

import type pg from "pg";

import { countPendingUris } from "../../../lib/metadata-capture/pending-uris.js";
import { METADATA_SCHEMA } from "../../../lib/metadata-capture/schema-name.js";

import { getEntityPool } from "../../lib/ponder-passport-entity.js";

export type MetadataStatus = {
  /** ISO time of the last completed pass; null until one has completed. */
  lastPassCompletedAt: string | null;
  pendingUriCount: number;
};

export async function loadMetadataStatus(
  pool: pg.Pool = getEntityPool(),
): Promise<MetadataStatus> {
  const [pass, pendingUriCount] = await Promise.all([
    pool.query<{ completed_at: Date }>(
      `SELECT completed_at FROM ${METADATA_SCHEMA}.capture_pass WHERE id = 1`,
    ),
    countPendingUris(pool),
  ]);
  const completedAt = pass.rows[0]?.completed_at;
  return {
    lastPassCompletedAt: completedAt ? completedAt.toISOString() : null,
    pendingUriCount,
  };
}
