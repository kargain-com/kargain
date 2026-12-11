/**
 * Last completed capture pass timestamp from `kargain_metadata.capture_pass`.
 */

import type pg from "pg";

import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema";

export async function readLastPassCompletedAt(
  client: pg.Pool | pg.PoolClient,
): Promise<string | null> {
  const res = await client.query<{ completed_at: Date }>(
    `SELECT completed_at FROM ${METADATA_SCHEMA}.capture_pass WHERE id = 1`,
  );
  const row = res.rows[0];
  if (row == null) return null;
  return row.completed_at.toISOString();
}
