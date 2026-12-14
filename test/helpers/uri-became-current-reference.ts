/**
 * Reference URI-became-current port (test code only).
 * Independent of the oracle and of product builders — a second encoding of
 * ADR 0021 §b so a shared-helper defect cannot green the stand.
 */

import type {
  PassportEvent,
  PassportRowState,
  UriBecameCurrentPort,
  VerifierEvent,
  VerifierRowState,
} from "./uri-became-current-port.ts";

function stampOrKeep(
  previousUri: string | null,
  previousTime: bigint,
  newUri: string,
  eventTime: bigint,
): bigint {
  // Inline §b — do not call a shared helper or the oracle.
  if (previousUri == null) return eventTime;
  if (previousUri !== newUri) return eventTime;
  return previousTime;
}

function applyVerifier(
  row: VerifierRowState | null,
  event: VerifierEvent,
): VerifierRowState | null {
  switch (event.kind) {
    case "ProPassMinted": {
      const prevUri = row?.metadataURI ?? null;
      const prevTime = row?.lastMetadataChangeAt ?? 0n;
      const time = stampOrKeep(prevUri, prevTime, event.uri, event.t);
      if (row == null) {
        return {
          metadataURI: event.uri,
          lastMetadataChangeAt: time,
          joinedAt: 0n,
          leftAt: 0n,
          active: true,
          category: event.category,
          name: event.name,
        };
      }
      return {
        ...row,
        metadataURI: event.uri,
        lastMetadataChangeAt: time,
        category: event.category,
        name: event.name,
        active: true,
      };
    }
    case "VerifierJoined": {
      if (row == null) return null;
      return { ...row, active: true, joinedAt: event.t };
    }
    case "ProfileUpdated": {
      if (row == null) return null;
      const time = stampOrKeep(
        row.metadataURI,
        row.lastMetadataChangeAt,
        event.uri,
        event.t,
      );
      return {
        ...row,
        metadataURI: event.uri,
        lastMetadataChangeAt: time,
        category: event.category,
        name: event.name,
      };
    }
    case "ProPassBurned": {
      if (row == null) return null;
      return { ...row, active: false };
    }
    case "VerifierLeft": {
      if (row == null) return null;
      return { ...row, active: false, leftAt: event.t };
    }
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

function applyPassport(
  row: PassportRowState | null,
  event: PassportEvent,
): PassportRowState | null {
  switch (event.kind) {
    case "Mint": {
      if (row == null) {
        return {
          tokenUri: event.uri,
          lastMetadataChangeAt: event.t,
          hadDispute: false,
          status: "UNVERIFIED",
          lastVerificationResetAt: 0n,
          lastDisputeResolvedAt: 0n,
        };
      }
      const time = stampOrKeep(
        row.tokenUri,
        row.lastMetadataChangeAt,
        event.uri,
        event.t,
      );
      return {
        ...row,
        tokenUri: event.uri,
        lastMetadataChangeAt: time,
      };
    }
    case "URIUpdated": {
      if (row == null) return null;
      const time = stampOrKeep(
        row.tokenUri,
        row.lastMetadataChangeAt,
        event.uri,
        event.t,
      );
      return { ...row, tokenUri: event.uri, lastMetadataChangeAt: time };
    }
    case "BridgeArrival": {
      if (row == null) {
        return {
          tokenUri: event.uri,
          lastMetadataChangeAt: event.t,
          hadDispute: false,
          status: "UNVERIFIED",
          lastVerificationResetAt: 0n,
          lastDisputeResolvedAt: 0n,
        };
      }
      const time = stampOrKeep(
        row.tokenUri,
        row.lastMetadataChangeAt,
        event.uri,
        event.t,
      );
      return {
        ...row,
        tokenUri: event.uri,
        lastMetadataChangeAt: time,
        status: "UNVERIFIED",
      };
    }
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export const referenceUriBecameCurrent: UriBecameCurrentPort = {
  applyVerifier,
  applyPassport,
};
