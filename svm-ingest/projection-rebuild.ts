/**
 * Replay / rebuild kargain_svm_projection from kargain_svm_raw (no RPC).
 * Startup and recovery replace rows for one namespace; ops drops and recreates.
 */

import type pg from "pg";

import type { EntityProjectionReplayState } from "../lib/svm/passport-entity-projection.js";
import { fetchStructuredPayloadsOrdered } from "../lib/svm/raw-replay-digest.js";
import {
  projectStructuredPayloadsOrderedWithState,
  type ProjectionReplayState,
} from "../lib/svm/project-raw-to-projection.js";
import { reportProjectionSaleOwnerRefusals } from "./projection-refusal-report.js";
import {
  rebuildProjectionSchemaAndFill,
  replaceProjectionRowsForNamespace,
} from "./svm-projection-writer.js";

export type ReplayedProjectionState = {
  replay: ProjectionReplayState;
  entity: EntityProjectionReplayState;
  lastFoldedPayloadId: string | null;
};

export type ReplayProjectionResult = ReplayedProjectionState & {
  recordCount: number;
  uriCount: number;
  passportCount: number;
  custodyCount: number;
  refusalCount: number;
};

function mapRawRows(
  rawRows: Awaited<ReturnType<typeof fetchStructuredPayloadsOrdered>>,
) {
  return rawRows.map((row) => ({
    id: row.id,
    namespace: row.namespace,
    slot: row.slot,
    txIndexInBlock: row.tx_index_in_block,
    logIndex: row.log_index,
    contractName: row.contract_name,
    eventName: row.event_name,
    payloadBytes: row.payload_bytes,
  }));
}

/**
 * Live path: fold ordered raw for one namespace, replace that namespace's rows
 * only (DELETE + set-based insert), return continuing projector state.
 */
export async function replayProjectionFromRaw(
  pool: pg.Pool,
  namespace: number,
): Promise<ReplayProjectionResult> {
  if (!Number.isInteger(namespace)) {
    throw new Error("replayProjectionFromRaw requires a commercial namespace");
  }
  // Schema is applied by the service boot (or the test harness). Live replay
  // only replaces rows for this namespace.

  const rawRows = await fetchStructuredPayloadsOrdered(pool, namespace);
  const { batch, replay, entity, lastFoldedPayloadId, refusals } =
    projectStructuredPayloadsOrderedWithState(mapRawRows(rawRows));

  reportProjectionSaleOwnerRefusals(refusals);
  await replaceProjectionRowsForNamespace(pool, namespace, batch);

  return {
    replay,
    entity,
    lastFoldedPayloadId,
    recordCount: batch.passportRecords.length,
    uriCount: batch.uriHistory.length,
    passportCount: batch.passports.length,
    custodyCount: batch.custodyEvents.length,
    refusalCount: refusals.length,
  };
}

/**
 * Ops path (ADR 0005): drop projection schema, recreate, fill from raw in one
 * transaction. Optional namespace filter on the fold only.
 */
export async function rebuildProjectionFromRaw(
  pool: pg.Pool,
  namespace?: number,
): Promise<{
  recordCount: number;
  uriCount: number;
  passportCount: number;
  custodyCount: number;
  refusalCount: number;
}> {
  const rawRows = await fetchStructuredPayloadsOrdered(pool, namespace);
  const { batch, refusals } = projectStructuredPayloadsOrderedWithState(
    mapRawRows(rawRows),
  );

  reportProjectionSaleOwnerRefusals(refusals);
  await rebuildProjectionSchemaAndFill(pool, batch);

  return {
    recordCount: batch.passportRecords.length,
    uriCount: batch.uriHistory.length,
    passportCount: batch.passports.length,
    custodyCount: batch.custodyEvents.length,
    refusalCount: refusals.length,
  };
}
