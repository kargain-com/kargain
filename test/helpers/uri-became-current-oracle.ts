/**
 * Oracle for ADR 0021 URI-became-current times.
 * Written over the raw event sequence — never through a port under test.
 */

import {
  uriBecameCurrentAt,
  type PassportEvent,
  type PassportRowState,
  type VerifierEvent,
  type VerifierRowState,
} from "./uri-became-current-port.ts";

export function oracleApplyVerifier(
  row: VerifierRowState | null,
  event: VerifierEvent,
): VerifierRowState | null {
  switch (event.kind) {
    case "ProPassMinted": {
      const prevUri = row?.metadataURI ?? null;
      const prevTime = row?.lastMetadataChangeAt ?? 0n;
      const time = uriBecameCurrentAt(prevUri, prevTime, event.uri, event.t);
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
      return {
        ...row,
        active: true,
        joinedAt: event.t,
      };
    }
    case "ProfileUpdated": {
      if (row == null) return null;
      const time = uriBecameCurrentAt(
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
      // Burn keeps URI and time (ADR §c).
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

export function oracleApplyPassport(
  row: PassportRowState | null,
  event: PassportEvent,
): PassportRowState | null {
  switch (event.kind) {
    case "Mint": {
      return {
        tokenUri: event.uri,
        lastMetadataChangeAt: event.t,
        hadDispute: row?.hadDispute ?? false,
        status: row?.status ?? "UNVERIFIED",
        lastVerificationResetAt: row?.lastVerificationResetAt ?? 0n,
        lastDisputeResolvedAt: row?.lastDisputeResolvedAt ?? 0n,
      };
    }
    case "URIUpdated": {
      if (row == null) return null;
      const time = uriBecameCurrentAt(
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
      const time = uriBecameCurrentAt(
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

export function oracleFoldVerifier(
  start: VerifierRowState | null,
  events: readonly VerifierEvent[],
): VerifierRowState | null {
  let row = start;
  for (const e of events) row = oracleApplyVerifier(row, e);
  return row;
}

export function oracleFoldPassport(
  start: PassportRowState | null,
  events: readonly PassportEvent[],
): PassportRowState | null {
  let row = start;
  for (const e of events) row = oracleApplyPassport(row, e);
  return row;
}
