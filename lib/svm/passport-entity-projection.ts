/**
 * Pure passport entity projection from raw payloads (S7c-4). Document columns are
 * not projected (ADR 0020 §e): they keep empty defaults until the rollback window closes.
 */

import { originNamespaceOf } from "@/lib/custody/origin.js";
import {
  type PassportEntityOrigin,
} from "@/lib/passport/passport-entity-origin.js";
import { isDisputeWithdrawnRecord } from "@/lib/passport/dispute-withdrawn-record";
import { encodeSvmPubkeyBytes } from "@/lib/web3/protocol-address";

import {
  passportBridgeArrivalUriFields,
  passportMintedUriFields,
  passportUriUpdatedUriFields,
} from "../passport/passport-uri-current.js";
import {
  disputeExpiredTrustFields,
  disputeOutcomeUpholdsVerification,
  disputeResolvedTrustFields,
  disputeWithdrawnTrustFields,
  passportDisputedTrustFields,
  verificationResetTrustFields,
} from "../passport/trust-fields.js";
import {
  decodeEventPayloadBody,
  fieldBytes32,
  fieldPubkey32,
  fieldString,
  fieldU64,
  fieldU8,
  tokenIdFromBytes32,
  type DecodedEventPayload,
} from "./event-payload-decode.js";
import type { RawPayloadForProjection } from "./projection-common.js";
import { provenanceTimestampFromSlot, sortRawPayloadsOrdered } from "./projection-common.js";

export type PassportEntityProjectionDraft = {
  id: string;
  chainId: number;
  entityOrigin: PassportEntityOrigin;
  owner: string;
  status: string;
  verifier: string;
  verifiedAt: bigint;
  tokenUri: string;
  coverPhotoUri: string;
  vin: string;
  make: string;
  model: string;
  year: number;
  mileageKm: number;
  lastDisputer: string;
  disputeReason: string;
  disputeWithdrawnAt: bigint;
  lastVerificationResetAt: bigint;
  duplicateVin: boolean;
  lastMetadataChangeAt: bigint;
  verificationResetCount: number;
  hadDispute: boolean;
  lastDisputeResolvedAt: bigint;
  lastDisputeTerminal: string;
  disputeOpenedAt: bigint;
  fuelType: string;
  bodyType: string;
  transmission: string;
  condition: string;
  vehicleType: string;
  colour: string;
  locationLabel: string;
  locationPlaceId: string;
  locationCountryCode: string;
  disputeDeposit: bigint | null;
  createdAt: bigint;
  updatedAt: bigint;
};

export type EntityProjectionReplayState = {
  entities: Map<string, PassportEntityProjectionDraft>;
  uriByToken: Map<string, string>;
  /** Latest AscendingConsignment ConsignmentOpened.seller per tokenId. */
  lastAscendingSellerByToken: Map<string, string>;
  /**
   * True after an Ascending ConsignmentOpened that could not name its seller.
   * A later reversal must not take an earlier auction's seller.
   */
  unreadableAscendingOpen: boolean;
};

export function emptyEntityProjectionReplayState(): EntityProjectionReplayState {
  return {
    entities: new Map(),
    uriByToken: new Map(),
    lastAscendingSellerByToken: new Map(),
    unreadableAscendingOpen: false,
  };
}

function uriStateKey(namespace: number, tokenId: string): string {
  return `${namespace}:${tokenId}`;
}

function isZeroPubkey(bytes: Uint8Array): boolean {
  for (const b of bytes) {
    if (b !== 0) return false;
  }
  return true;
}

function emptyEntityDefaults(
  tokenId: string,
  namespace: number,
  ts: bigint,
): PassportEntityProjectionDraft {
  return {
    id: tokenId,
    chainId: originNamespaceOf(tokenId),
    entityOrigin: "pre_mint",
    owner: "",
    status: "UNVERIFIED",
    verifier: "",
    verifiedAt: 0n,
    tokenUri: "",
    coverPhotoUri: "",
    vin: "",
    make: "",
    model: "",
    year: 0,
    mileageKm: 0,
    lastDisputer: "",
    disputeReason: "",
    disputeWithdrawnAt: 0n,
    lastVerificationResetAt: 0n,
    duplicateVin: false,
    lastMetadataChangeAt: 0n,
    verificationResetCount: 0,
    hadDispute: false,
    lastDisputeResolvedAt: 0n,
    lastDisputeTerminal: "",
    disputeOpenedAt: 0n,
    fuelType: "",
    bodyType: "",
    transmission: "",
    condition: "",
    vehicleType: "",
    colour: "",
    locationLabel: "",
    locationPlaceId: "",
    locationCountryCode: "",
    disputeDeposit: null,
    createdAt: ts,
    updatedAt: ts,
  };
}

function getOrCreateEntity(
  state: EntityProjectionReplayState,
  tokenId: string,
  namespace: number,
  ts: bigint,
): PassportEntityProjectionDraft {
  let row = state.entities.get(tokenId);
  if (!row) {
    row = emptyEntityDefaults(tokenId, namespace, ts);
    state.entities.set(tokenId, row);
  }
  return row;
}

function applyUriToEntity(
  row: PassportEntityProjectionDraft,
  uri: string,
  namespace: number,
  tokenId: string,
  ts: bigint,
  state: EntityProjectionReplayState,
): void {
  const previousUri = row.tokenUri === "" ? null : row.tokenUri;
  const previousTime = row.lastMetadataChangeAt;
  state.uriByToken.set(uriStateKey(namespace, tokenId), uri);
  Object.assign(
    row,
    passportUriUpdatedUriFields(previousUri, previousTime, uri, ts),
  );
}

const ENTITY_EVENTS = new Set([
  "PassportMinted",
  "PassportBridgeMinted",
  "Transfer",
  "PassportVerified",
  "PassportDisputed",
  "ChallengeOpened",
  "ChallengeJudged",
  "ChallengeConcluded",
  "ChallengeWithdrawn",
  "VerificationReset",
  "PassportURIUpdated",
  "RecordAppended",
]);

export function projectEntityFromPayload(
  raw: RawPayloadForProjection,
  decoded: DecodedEventPayload,
  state: EntityProjectionReplayState,
): PassportEntityProjectionDraft | null {
  if (raw.contractName !== "KarPassport") return null;
  if (!ENTITY_EVENTS.has(raw.eventName)) return null;

  const ts = provenanceTimestampFromSlot(raw.slot);

  switch (raw.eventName) {
    case "PassportMinted": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
      const owner = encodeSvmPubkeyBytes(fieldPubkey32(decoded.fields, "to"));
      const uri = fieldString(decoded.fields, "uri");
      const existing = state.entities.get(tokenId);
      const row = existing ?? emptyEntityDefaults(tokenId, raw.namespace, ts);
      row.entityOrigin = "minted";
      row.owner = owner;
      const previous = existing
        ? {
            tokenUri: existing.tokenUri,
            lastMetadataChangeAt: existing.lastMetadataChangeAt,
          }
        : null;
      Object.assign(row, passportMintedUriFields(previous, uri, ts));
      state.uriByToken.set(uriStateKey(raw.namespace, tokenId), uri);
      state.entities.set(tokenId, row);
      return row;
    }
    case "PassportBridgeMinted": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
      const owner = encodeSvmPubkeyBytes(fieldPubkey32(decoded.fields, "to"));
      const uri = fieldString(decoded.fields, "uri");
      const existing = state.entities.get(tokenId);
      const row = existing ?? emptyEntityDefaults(tokenId, raw.namespace, ts);
      row.entityOrigin = "minted";
      row.owner = owner;
      const previous = existing
        ? {
            tokenUri: existing.tokenUri,
            lastMetadataChangeAt: existing.lastMetadataChangeAt,
          }
        : null;
      Object.assign(row, passportBridgeArrivalUriFields(previous, uri, ts));
      state.uriByToken.set(uriStateKey(raw.namespace, tokenId), uri);
      state.entities.set(tokenId, row);
      return row;
    }
    case "Transfer": {
      const from = fieldPubkey32(decoded.fields, "from");
      if (isZeroPubkey(from)) return null;
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      row.owner = encodeSvmPubkeyBytes(fieldPubkey32(decoded.fields, "to"));
      row.updatedAt = ts;
      return row;
    }
    case "PassportVerified": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      row.status = "VERIFIED";
      row.verifier = encodeSvmPubkeyBytes(fieldPubkey32(decoded.fields, "verifier"));
      row.verifiedAt = ts;
      row.updatedAt = ts;
      return row;
    }
    case "PassportDisputed": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      row.lastDisputer = encodeSvmPubkeyBytes(fieldPubkey32(decoded.fields, "disputer"));
      row.disputeReason = "";
      Object.assign(row, passportDisputedTrustFields(ts));
      return row;
    }
    case "ChallengeOpened": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "subjectId"));
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      row.disputeDeposit = fieldU64(decoded.fields, "bondAmount");
      row.updatedAt = ts;
      return row;
    }
    case "ChallengeJudged": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "subjectId"));
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      const outcome = fieldU8(decoded.fields, "outcome");
      const uphold = disputeOutcomeUpholdsVerification(outcome);
      Object.assign(
        row,
        disputeResolvedTrustFields(uphold, ts, uphold ? "reject" : "confirm"),
      );
      return row;
    }
    case "ChallengeConcluded": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "subjectId"));
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      Object.assign(row, disputeExpiredTrustFields(ts));
      return row;
    }
    case "ChallengeWithdrawn": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "subjectId"));
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      Object.assign(row, disputeWithdrawnTrustFields(ts));
      return row;
    }
    case "VerificationReset": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      Object.assign(
        row,
        verificationResetTrustFields(row.verificationResetCount, ts),
      );
      return row;
    }
    case "PassportURIUpdated": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
      const uri = fieldString(decoded.fields, "newURI");
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      const verificationReset =
        row.lastVerificationResetAt === ts && row.lastVerificationResetAt > 0n;
      applyUriToEntity(row, uri, raw.namespace, tokenId, ts, state);
      if (verificationReset) {
        row.lastVerificationResetAt = ts;
      }
      return row;
    }
    case "RecordAppended": {
      const tokenId = tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
      const row = getOrCreateEntity(state, tokenId, raw.namespace, ts);
      const author = encodeSvmPubkeyBytes(fieldPubkey32(decoded.fields, "author"));
      const recordType = fieldString(decoded.fields, "recordType");
      const description = fieldString(decoded.fields, "description");
      if (
        isDisputeWithdrawnRecord(
          recordType,
          description,
          author,
          row.lastDisputer,
        )
      ) {
        row.disputeWithdrawnAt = ts;
        row.disputeOpenedAt = 0n;
        row.disputeDeposit = null;
        row.updatedAt = ts;
      }
      return row;
    }
    default:
      return null;
  }
}

export function finalizeEntityProjectionState(
  state: EntityProjectionReplayState,
): PassportEntityProjectionDraft[] {
  return [...state.entities.values()];
}

/**
 * Live incremental upsert set: payload-touched ids that still have an entity row.
 * Rebuild keeps {@link finalizeEntityProjectionState}.
 */
export function finalizeTouchedEntityProjectionState(
  state: EntityProjectionReplayState,
  touchedIds: ReadonlySet<string>,
): PassportEntityProjectionDraft[] {
  const out: PassportEntityProjectionDraft[] = [];
  for (const id of touchedIds) {
    const row = state.entities.get(id);
    if (row) out.push(row);
  }
  return out;
}
