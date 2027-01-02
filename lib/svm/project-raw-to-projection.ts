/**
 * Pure raw structured_payload → SVM provenance + custody + entity projection (S7c-2 / S7c-3 / S7c-4).
 */

import { originNamespaceOf } from "@/lib/custody/origin.js";
import type { CustodyDeterminationKind } from "@/lib/custody/normalized-event.js";
import { encodeSvmPubkeyBytes } from "@/lib/web3/protocol-address";

import {
  decodeEventPayloadBody,
  fieldBytes32,
  fieldPubkey32,
  fieldString,
  tokenIdFromBytes32,
  type DecodedEventPayload,
} from "./event-payload-decode.js";
import {
  emptyEntityProjectionReplayState,
  finalizeEntityProjectionState,
  projectEntityFromPayload,
  type PassportEntityProjectionDraft,
} from "./passport-entity-projection.js";
import {
  applySaleOwnerTableEvent,
  isAscendingConsignmentOpened,
  isSaleOwnerTableEvent,
  needsSaleOwnerDecode,
  recordAscendingConsignmentOpenedSeller,
  undecodableSaleOwnerRefusal,
  type ProjectionSaleOwnerRefusal,
} from "./passport-sale-owner-projection.js";
import {
  type RawPayloadForProjection,
  provenanceTimestampFromSlot,
  sortRawPayloadsOrdered,
} from "./projection-common.js";

export type { PassportEntityProjectionDraft } from "./passport-entity-projection.js";
export type { RawPayloadForProjection } from "./projection-common.js";
export { provenanceTimestampFromSlot } from "./projection-common.js";
export type {
  ProjectionSaleOwnerRefusal,
  ProjectionSaleOwnerRefusalCause,
} from "./passport-sale-owner-projection.js";

export type PassportRecordProjectionDraft = {
  id: string;
  tokenId: string;
  chainId: number;
  author: string;
  recordType: string;
  description: string;
  evidenceCID: string;
  timestamp: bigint;
};

export type PassportUriHistoryProjectionDraft = {
  id: string;
  tokenId: string;
  chainId: number;
  previousUri: string;
  newUri: string;
  author: string;
  verificationReset: boolean;
  timestamp: bigint;
};

export type CustodyDeterminingProjectionDraft = {
  id: string;
  tokenId: string;
  chainId: number;
  kind: CustodyDeterminationKind;
  blockNumber: number;
  logIndex: number;
};

export type ProjectionBatch = {
  passportRecords: PassportRecordProjectionDraft[];
  uriHistory: PassportUriHistoryProjectionDraft[];
  custodyEvents: CustodyDeterminingProjectionDraft[];
  passports: PassportEntityProjectionDraft[];
  refusals: ProjectionSaleOwnerRefusal[];
};

export type ProjectionReplayState = {
  /** Last projected URI per (namespace, tokenId) for previousUri derivation. */
  uriByToken: Map<string, string>;
};

export function emptyProjectionReplayState(): ProjectionReplayState {
  return { uriByToken: new Map() };
}

function uriStateKey(namespace: number, tokenId: string): string {
  return `${namespace}:${tokenId}`;
}

function projectRecordAppended(
  raw: RawPayloadForProjection,
  decoded: DecodedEventPayload,
): PassportRecordProjectionDraft {
  const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
  const authorBytes = fieldPubkey32(decoded.fields, "author");
  return {
    id: raw.id,
    tokenId,
    chainId: raw.namespace,
    author: encodeSvmPubkeyBytes(authorBytes),
    recordType: fieldString(decoded.fields, "recordType"),
    description: fieldString(decoded.fields, "description"),
    evidenceCID: fieldString(decoded.fields, "evidenceCID"),
    timestamp: provenanceTimestampFromSlot(raw.slot),
  };
}

function projectPassportUriUpdated(
  raw: RawPayloadForProjection,
  decoded: DecodedEventPayload,
  state: ProjectionReplayState,
): PassportUriHistoryProjectionDraft {
  const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
  const newUri = fieldString(decoded.fields, "newURI");
  const authorBytes = fieldPubkey32(decoded.fields, "author");
  const key = uriStateKey(raw.namespace, tokenId);
  const previousUri = state.uriByToken.get(key) ?? "";
  state.uriByToken.set(key, newUri);
  return {
    id: raw.id,
    tokenId,
    chainId: raw.namespace,
    previousUri,
    newUri,
    author: encodeSvmPubkeyBytes(authorBytes),
    verificationReset: false,
    timestamp: provenanceTimestampFromSlot(raw.slot),
  };
}

const PROVENANCE_EVENTS = new Set(["RecordAppended", "PassportURIUpdated"]);
const CUSTODY_EVENTS = new Set([
  "PassportMinted",
  "PassportBridgeMinted",
  "CustodyLockSet",
  "VerificationReset",
]);

function fieldU8(fields: DecodedEventPayload["fields"], name: string): number {
  const f = fields.find((x) => x.name === name);
  return typeof f?.value === "number" ? f.value : 0;
}

function projectCustodyEvent(
  raw: RawPayloadForProjection,
  decoded: DecodedEventPayload,
): CustodyDeterminingProjectionDraft | null {
  const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
  let kind: CustodyDeterminationKind | null = null;

  switch (raw.eventName) {
    case "PassportMinted":
      kind = "native_mint";
      break;
    case "PassportBridgeMinted":
      kind = "bridge_arrival";
      break;
    case "CustodyLockSet":
      if (fieldU8(decoded.fields, "locked") !== 0) return null;
      kind = "custody_unlock";
      break;
    case "VerificationReset":
      if (raw.namespace !== originNamespaceOf(tokenId)) return null;
      kind = "home_unlock";
      break;
    default:
      return null;
  }

  return {
    id: raw.id,
    tokenId,
    chainId: raw.namespace,
    kind,
    blockNumber: raw.slot,
    logIndex: raw.logIndex,
  };
}

function emptyBatch(): ProjectionBatch {
  return {
    passportRecords: [],
    uriHistory: [],
    custodyEvents: [],
    passports: [],
    refusals: [],
  };
}

export function projectStructuredPayload(
  raw: RawPayloadForProjection,
  state: ProjectionReplayState,
  entityState?: ReturnType<typeof emptyEntityProjectionReplayState>,
): ProjectionBatch | null {
  let decoded: DecodedEventPayload | null = null;
  const saleDecode =
    entityState != null &&
    needsSaleOwnerDecode(raw.contractName, raw.eventName);
  const needsDecode =
    (raw.contractName === "KarPassport" &&
      (PROVENANCE_EVENTS.has(raw.eventName) ||
        CUSTODY_EVENTS.has(raw.eventName) ||
        entityState != null)) ||
    saleDecode;

  if (needsDecode) {
    try {
      decoded = decodeEventPayloadBody({
        contractName: raw.contractName,
        eventName: raw.eventName,
        payloadBytes: raw.payloadBytes,
      });
    } catch {
      decoded = null;
    }
  }

  const batch = emptyBatch();

  if (decoded && raw.contractName === "KarPassport") {
    if (raw.eventName === "RecordAppended") {
      batch.passportRecords.push(projectRecordAppended(raw, decoded));
    } else if (raw.eventName === "PassportURIUpdated") {
      batch.uriHistory.push(projectPassportUriUpdated(raw, decoded, state));
    } else if (raw.eventName === "PassportMinted") {
      // Provenance previousUri must see the mint URI (same map as URI updates).
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
      state.uriByToken.set(
        uriStateKey(raw.namespace, tokenId),
        fieldString(decoded.fields, "uri"),
      );
    }
    if (CUSTODY_EVENTS.has(raw.eventName)) {
      const custody = projectCustodyEvent(raw, decoded);
      if (custody) batch.custodyEvents.push(custody);
    }

    if (entityState) {
      const entity = projectEntityFromPayload(raw, decoded, entityState);
      if (entity) batch.passports.push(entity);
    }
  }

  if (entityState && saleDecode) {
    if (decoded == null) {
      if (
        isSaleOwnerTableEvent(raw.contractName, raw.eventName) ||
        isAscendingConsignmentOpened(raw.contractName, raw.eventName)
      ) {
        batch.refusals.push(undecodableSaleOwnerRefusal(raw.id));
        if (isAscendingConsignmentOpened(raw.contractName, raw.eventName)) {
          entityState.unreadableAscendingOpen = true;
        }
      }
    } else if (isAscendingConsignmentOpened(raw.contractName, raw.eventName)) {
      const recorded = recordAscendingConsignmentOpenedSeller(
        raw,
        decoded,
        entityState,
      );
      if (recorded.kind === "refused") {
        batch.refusals.push(recorded.refusal);
      }
    } else if (isSaleOwnerTableEvent(raw.contractName, raw.eventName)) {
      const applied = applySaleOwnerTableEvent(raw, decoded, entityState);
      if (applied.kind === "refused") {
        batch.refusals.push(applied.refusal);
      } else {
        const row = entityState.entities.get(applied.tokenId);
        if (row) batch.passports.push(row);
      }
    }
  }

  if (
    batch.passportRecords.length === 0 &&
    batch.uriHistory.length === 0 &&
    batch.custodyEvents.length === 0 &&
    batch.passports.length === 0 &&
    batch.refusals.length === 0
  ) {
    return null;
  }
  return batch;
}

export type OrderedProjectionWithState = {
  batch: ProjectionBatch;
  replay: ProjectionReplayState;
  entity: ReturnType<typeof emptyEntityProjectionReplayState>;
  /** Inclusive high-water of payloads folded into this state (raw order). */
  lastFoldedPayloadId: string | null;
  refusals: ProjectionSaleOwnerRefusal[];
};

/**
 * Ordered fold from raw payloads. Returns the projection batch and
 * the continuing in-memory state (for seeding the live projector after replay).
 */
export function projectStructuredPayloadsOrderedWithState(
  rows: readonly RawPayloadForProjection[],
): OrderedProjectionWithState {
  const replay = emptyProjectionReplayState();
  const entity = emptyEntityProjectionReplayState();

  const passportRecords: PassportRecordProjectionDraft[] = [];
  const uriHistory: PassportUriHistoryProjectionDraft[] = [];
  const custodyEvents: CustodyDeterminingProjectionDraft[] = [];
  const refusals: ProjectionSaleOwnerRefusal[] = [];

  const ordered = sortRawPayloadsOrdered(rows);
  for (const raw of ordered) {
    const batch = projectStructuredPayload(raw, replay, entity);
    if (!batch) continue;
    passportRecords.push(...batch.passportRecords);
    uriHistory.push(...batch.uriHistory);
    custodyEvents.push(...batch.custodyEvents);
    refusals.push(...batch.refusals);
  }

  const passports = finalizeEntityProjectionState(entity);
  const last = ordered[ordered.length - 1];

  return {
    batch: {
      passportRecords,
      uriHistory,
      custodyEvents,
      passports,
      refusals,
    },
    replay,
    entity,
    lastFoldedPayloadId: last?.id ?? null,
    refusals,
  };
}

export function projectStructuredPayloadsOrdered(
  rows: readonly RawPayloadForProjection[],
): ProjectionBatch {
  return projectStructuredPayloadsOrderedWithState(rows).batch;
}
