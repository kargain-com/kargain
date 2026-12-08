/**
 * Replay kargain_svm_projection from kargain_svm_raw (no RPC).
 * Startup, ops digest, and failed-write recovery share this path.
 */

import type pg from "pg";

import type { EntityProjectionReplayState } from "../lib/svm/passport-entity-projection.js";
import {
  fetchMetadataSnapshotsOrdered,
  fetchStructuredPayloadsOrdered,
} from "../lib/svm/raw-replay-digest.js";
import {
  projectStructuredPayloadsOrderedWithState,
  type ProjectionReplayState,
} from "../lib/svm/project-raw-to-projection.js";
import {
  applySvmProjectionSchema,
  replaceAllProjectionRows,
} from "./svm-projection-writer.js";

export type ReplayedProjectionState = {
  replay: ProjectionReplayState;
  entity: EntityProjectionReplayState;
};

export type ReplayProjectionResult = ReplayedProjectionState & {
  recordCount: number;
  uriCount: number;
  passportCount: number;
  custodyCount: number;
};

/**
 * One replay: fold ordered raw + metadata snapshots, replace projection rows in
 * one transaction, return the continuing projector state.
 */
export async function replayProjectionFromRaw(
  pool: pg.Pool,
  namespace?: number,
): Promise<ReplayProjectionResult> {
  await applySvmProjectionSchema(pool);

  const rawRows = await fetchStructuredPayloadsOrdered(pool, namespace);
  const snapshotRows = await fetchMetadataSnapshotsOrdered(pool, namespace);
  const { batch, replay, entity } = projectStructuredPayloadsOrderedWithState(
    rawRows.map((row) => ({
      id: row.id,
      namespace: row.namespace,
      slot: row.slot,
      txIndexInBlock: row.tx_index_in_block,
      logIndex: row.log_index,
      contractName: row.contract_name,
      eventName: row.event_name,
      payloadBytes: row.payload_bytes,
    })),
    snapshotRows,
  );

  await replaceAllProjectionRows(pool, batch);

  return {
    replay,
    entity,
    recordCount: batch.passportRecords.length,
    uriCount: batch.uriHistory.length,
    passportCount: batch.passports.length,
    custodyCount: batch.custodyEvents.length,
  };
}

export async function rebuildProjectionFromRaw(
  pool: pg.Pool,
  namespace?: number,
): Promise<{
  recordCount: number;
  uriCount: number;
  passportCount: number;
  custodyCount: number;
}> {
  const { replay: _r, entity: _e, ...counts } = await replayProjectionFromRaw(
    pool,
    namespace,
  );
  return counts;
}
