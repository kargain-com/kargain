/**
 * Project newly ingested raw payloads into kargain_svm_projection (inline + rebuild).
 */

import type pg from "pg";

import {
  emptyEntityProjectionReplayState,
  finalizeTouchedEntityProjectionState,
  loadMetadataSnapshotsIntoState,
  type EntityProjectionReplayState,
} from "../lib/svm/passport-entity-projection.js";
import type { MetadataSnapshotDraft } from "../lib/svm/metadata-snapshot.js";
import type { StructuredPayloadDraft } from "../lib/svm/parse-transaction-ingest.js";
import { compareRawPayloadIds } from "../lib/svm/projection-common.js";
import {
  projectStructuredPayload,
  type ProjectionReplayState,
  emptyProjectionReplayState,
} from "../lib/svm/project-raw-to-projection.js";
import { replayProjectionFromRaw } from "./projection-rebuild.js";
import type { SvmProjectionWriter } from "./svm-projection-writer.js";

export type InlineProjectionState = {
  replay: ProjectionReplayState;
  entity: EntityProjectionReplayState;
  /** Inclusive high-water of payloads already folded into this state. */
  lastFoldedPayloadId: string | null;
};

export function emptyInlineProjectionState(): InlineProjectionState {
  return {
    replay: emptyProjectionReplayState(),
    entity: emptyEntityProjectionReplayState(),
    lastFoldedPayloadId: null,
  };
}

export async function projectPayloadsIntoWriter(
  writer: SvmProjectionWriter,
  payloads: readonly StructuredPayloadDraft[],
  state?: InlineProjectionState,
  metadataSnapshots: readonly MetadataSnapshotDraft[] = [],
): Promise<InlineProjectionState> {
  const inline = state ?? emptyInlineProjectionState();
  if (metadataSnapshots.length > 0) {
    loadMetadataSnapshotsIntoState(
      metadataSnapshots.map((s) => ({
        id: s.id,
        namespace: s.namespace,
        uri: s.uri,
        content_sha256: s.contentSha256,
        parsed_json: s.parsedJson,
        source_payload_id: s.sourcePayloadId,
        slot: s.slot,
        status: s.status,
      })),
      inline.entity,
    );
  }

  const touchedIds = new Set<string>();
  let foldedAny = false;
  for (const raw of payloads) {
    if (
      inline.lastFoldedPayloadId != null &&
      compareRawPayloadIds(raw.id, inline.lastFoldedPayloadId) <= 0
    ) {
      continue;
    }
    const batch = projectStructuredPayload(raw, inline.replay, inline.entity);
    if (batch) {
      await writer.insertPassportRecords(batch.passportRecords);
      await writer.insertPassportUriHistoryRows(batch.uriHistory);
      await writer.insertCustodyDeterminingEvents(batch.custodyEvents);
      for (const passport of batch.passports) {
        touchedIds.add(passport.id);
      }
      foldedAny = true;
    }
    // Watermark advances for every ordered payload past the prior high-water,
    // including no-op folds, so the same raw id is never applied twice.
    inline.lastFoldedPayloadId = raw.id;
  }

  if (foldedAny && touchedIds.size > 0) {
    const finalized = finalizeTouchedEntityProjectionState(
      inline.entity,
      touchedIds,
    );
    await writer.upsertPassportEntities(finalized);
  }

  return inline;
}

export type ProjectionProjector = {
  projectPayloads: (
    payloads: readonly StructuredPayloadDraft[],
    metadataSnapshots?: readonly MetadataSnapshotDraft[],
  ) => Promise<void>;
};

export function createProjectionProjector(
  pool: pg.Pool,
  writer: SvmProjectionWriter,
  options: {
    initialState?: InlineProjectionState | null;
    namespace: number;
  },
): ProjectionProjector {
  let state: InlineProjectionState | null =
    options.initialState === undefined
      ? null
      : options.initialState;
  const namespace = options.namespace;

  return {
    async projectPayloads(payloads, metadataSnapshots = []) {
      if (state == null) {
        const replayed = await replayProjectionFromRaw(pool, namespace);
        state = {
          replay: replayed.replay,
          entity: replayed.entity,
          lastFoldedPayloadId: replayed.lastFoldedPayloadId,
        };
      }
      try {
        state = await projectPayloadsIntoWriter(
          writer,
          payloads,
          state,
          metadataSnapshots,
        );
      } catch (err) {
        console.error(
          "svm-ingest projection write failed:",
          err instanceof Error ? err.message : err,
        );
        state = null;
        throw err;
      }
    },
  };
}
