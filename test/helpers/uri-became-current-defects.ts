/**
 * Planted ADR 0021 URI-became-current defects and named checks.
 * Each plant turns its named Acceptance check red; reference stays green.
 */

import { showFixedAfterDisputeBanner } from "@/lib/passport/trust-signals";

import {
  URIS,
  foldPassport,
  foldVerifier,
  type NamedCheck,
  type PassportRowState,
  type UriBecameCurrentPort,
  type VerifierRowState,
} from "./uri-became-current-port.ts";
import { referenceUriBecameCurrent } from "./uri-became-current-reference.ts";

const U0 = URIS[0];
const U1 = URIS[1];

function seededVerifier(uri = U0, time = 100n): VerifierRowState {
  return {
    metadataURI: uri,
    lastMetadataChangeAt: time,
    joinedAt: 50n,
    leftAt: 0n,
    active: true,
    category: 5,
    name: "a",
  };
}

/**
 * Passport that had a dispute resolved after its URI became current, with no
 * later metadata change — banner must stay off across an unchanged-URI bridge.
 */
function disputedPassport(): PassportRowState {
  return {
    tokenUri: U0,
    lastMetadataChangeAt: 100n,
    hadDispute: true,
    status: "UNVERIFIED",
    lastVerificationResetAt: 0n,
    lastDisputeResolvedAt: 150n,
  };
}

/** Plant: ProfileUpdated always stamps event time (even same URI). */
const plantProfileAlwaysStamps: UriBecameCurrentPort = {
  applyVerifier: (row, event) => {
    if (event.kind === "ProfileUpdated" && row != null) {
      return {
        ...row,
        metadataURI: event.uri,
        category: event.category,
        name: event.name,
        lastMetadataChangeAt: event.t,
      };
    }
    return referenceUriBecameCurrent.applyVerifier(row, event);
  },
  applyPassport: referenceUriBecameCurrent.applyPassport,
};

/** Plant: ProfileUpdated never stamps (even new URI). */
const plantProfileNeverStamps: UriBecameCurrentPort = {
  applyVerifier: (row, event) => {
    if (event.kind === "ProfileUpdated" && row != null) {
      return {
        ...row,
        metadataURI: event.uri,
        category: event.category,
        name: event.name,
        lastMetadataChangeAt: row.lastMetadataChangeAt,
      };
    }
    return referenceUriBecameCurrent.applyVerifier(row, event);
  },
  applyPassport: referenceUriBecameCurrent.applyPassport,
};

/** Plant: URI-current time taken from joinedAt on join. */
const plantTimeFromJoinedAt: UriBecameCurrentPort = {
  applyVerifier: (row, event) => {
    if (event.kind === "VerifierJoined" && row != null) {
      return {
        ...row,
        active: true,
        joinedAt: event.t,
        lastMetadataChangeAt: event.t,
      };
    }
    return referenceUriBecameCurrent.applyVerifier(row, event);
  },
  applyPassport: referenceUriBecameCurrent.applyPassport,
};

/** Plant: conflict re-mint with new URI keeps old time. */
const plantRemintNewUriKeepsOld: UriBecameCurrentPort = {
  applyVerifier: (row, event) => {
    if (event.kind === "ProPassMinted" && row != null) {
      return {
        ...row,
        metadataURI: event.uri,
        category: event.category,
        name: event.name,
        active: true,
        lastMetadataChangeAt: row.lastMetadataChangeAt,
      };
    }
    return referenceUriBecameCurrent.applyVerifier(row, event);
  },
  applyPassport: referenceUriBecameCurrent.applyPassport,
};

/** Plant: conflict re-mint with same URI re-stamps. */
const plantRemintSameUriRestamps: UriBecameCurrentPort = {
  applyVerifier: (row, event) => {
    if (event.kind === "ProPassMinted" && row != null) {
      return {
        ...row,
        metadataURI: event.uri,
        category: event.category,
        name: event.name,
        active: true,
        lastMetadataChangeAt: event.t,
      };
    }
    return referenceUriBecameCurrent.applyVerifier(row, event);
  },
  applyPassport: referenceUriBecameCurrent.applyPassport,
};

/** Plant: burn or leave clears / moves URI-current time. */
const plantBurnLeaveChangesTime: UriBecameCurrentPort = {
  applyVerifier: (row, event) => {
    if (
      (event.kind === "ProPassBurned" || event.kind === "VerifierLeft") &&
      row != null
    ) {
      const next = referenceUriBecameCurrent.applyVerifier(row, event);
      if (next == null) return null;
      return { ...next, lastMetadataChangeAt: event.t };
    }
    return referenceUriBecameCurrent.applyVerifier(row, event);
  },
  applyPassport: referenceUriBecameCurrent.applyPassport,
};

/** Plant: bridge arrival always stamps. */
const plantArrivalRestamps: UriBecameCurrentPort = {
  applyVerifier: referenceUriBecameCurrent.applyVerifier,
  applyPassport: (row, event) => {
    if (event.kind === "BridgeArrival" && row != null) {
      return {
        ...row,
        tokenUri: event.uri,
        lastMetadataChangeAt: event.t,
        status: "UNVERIFIED",
      };
    }
    return referenceUriBecameCurrent.applyPassport(row, event);
  },
};

/** Plant: URI update with new URI keeps old time. */
const plantUriUpdateNewKeepsOld: UriBecameCurrentPort = {
  applyVerifier: referenceUriBecameCurrent.applyVerifier,
  applyPassport: (row, event) => {
    if (event.kind === "URIUpdated" && row != null) {
      return {
        ...row,
        tokenUri: event.uri,
        lastMetadataChangeAt: row.lastMetadataChangeAt,
      };
    }
    return referenceUriBecameCurrent.applyPassport(row, event);
  },
};

/** Plant: passport mint into existing row always stamps. */
const plantMintIntoRowAlwaysStamps: UriBecameCurrentPort = {
  applyVerifier: referenceUriBecameCurrent.applyVerifier,
  applyPassport: (row, event) => {
    if (event.kind === "Mint" && row != null) {
      return {
        ...row,
        tokenUri: event.uri,
        lastMetadataChangeAt: event.t,
      };
    }
    return referenceUriBecameCurrent.applyPassport(row, event);
  },
};

export type PlantedUriBecameDefect = {
  key: string;
  doc: string;
  port: UriBecameCurrentPort;
  violates: (port: UriBecameCurrentPort) => boolean;
};

function timeAfterProfileSameUri(port: UriBecameCurrentPort): bigint {
  const row = foldVerifier(port, seededVerifier(), [
    { kind: "ProfileUpdated", uri: U0, category: 5, name: "b", t: 200n },
  ]);
  return row?.lastMetadataChangeAt ?? -1n;
}

/** Mint+join at t=100, then ProfileUpdated new URI at t=500 → expect 500. */
function timeAfterProfileNewUri(port: UriBecameCurrentPort): bigint {
  const row = foldVerifier(port, null, [
    { kind: "ProPassMinted", uri: U0, category: 5, name: "a", t: 100n },
    { kind: "VerifierJoined", t: 100n },
    { kind: "ProfileUpdated", uri: U1, category: 5, name: "b", t: 500n },
  ]);
  return row?.lastMetadataChangeAt ?? -1n;
}

function timeAfterJoin(port: UriBecameCurrentPort): bigint {
  const row = foldVerifier(port, seededVerifier(), [
    { kind: "VerifierJoined", t: 150n },
  ]);
  return row?.lastMetadataChangeAt ?? -1n;
}

function timeAfterRemintNewUri(port: UriBecameCurrentPort): bigint {
  const row = foldVerifier(port, seededVerifier(), [
    {
      kind: "ProPassMinted",
      uri: U1,
      category: 5,
      name: "a",
      t: 300n,
    },
  ]);
  return row?.lastMetadataChangeAt ?? -1n;
}

function timeAfterRemintSameUri(port: UriBecameCurrentPort): bigint {
  const row = foldVerifier(port, seededVerifier(), [
    {
      kind: "ProPassMinted",
      uri: U0,
      category: 5,
      name: "a",
      t: 300n,
    },
  ]);
  return row?.lastMetadataChangeAt ?? -1n;
}

function timeAfterBurn(port: UriBecameCurrentPort): bigint {
  const row = foldVerifier(port, seededVerifier(), [
    { kind: "ProPassBurned", t: 250n },
  ]);
  return row?.lastMetadataChangeAt ?? -1n;
}

function timeAfterLeave(port: UriBecameCurrentPort): bigint {
  const row = foldVerifier(port, seededVerifier(), [
    { kind: "VerifierLeft", t: 250n },
  ]);
  return row?.lastMetadataChangeAt ?? -1n;
}

function timeAfterArrivalSameUri(port: UriBecameCurrentPort): bigint {
  const row = foldPassport(port, disputedPassport(), [
    { kind: "BridgeArrival", uri: U0, t: 500n },
  ]);
  return row?.lastMetadataChangeAt ?? -1n;
}

function timeAfterUriUpdateNew(port: UriBecameCurrentPort): bigint {
  const row = foldPassport(
    port,
    {
      tokenUri: U0,
      lastMetadataChangeAt: 100n,
      hadDispute: false,
      status: "UNVERIFIED",
      lastVerificationResetAt: 0n,
      lastDisputeResolvedAt: 0n,
    },
    [{ kind: "URIUpdated", uri: U1, t: 400n }],
  );
  return row?.lastMetadataChangeAt ?? -1n;
}

function timeAfterMintSameUriIntoRow(port: UriBecameCurrentPort): bigint {
  const row = foldPassport(
    port,
    {
      tokenUri: U0,
      lastMetadataChangeAt: 100n,
      hadDispute: false,
      status: "UNVERIFIED",
      lastVerificationResetAt: 0n,
      lastDisputeResolvedAt: 0n,
    },
    [{ kind: "Mint", uri: U0, t: 400n }],
  );
  return row?.lastMetadataChangeAt ?? -1n;
}

function bannerAfterPlainCrossing(port: UriBecameCurrentPort): boolean {
  const row = foldPassport(port, disputedPassport(), [
    { kind: "BridgeArrival", uri: U0, t: 500n },
  ]);
  if (row == null) return false;
  return showFixedAfterDisputeBanner({
    hadDispute: row.hadDispute,
    status: row.status,
    lastMetadataChangeAt: row.lastMetadataChangeAt.toString(),
    lastVerificationResetAt: row.lastVerificationResetAt.toString(),
    lastDisputeResolvedAt: row.lastDisputeResolvedAt.toString(),
  });
}

function timeAfterInsertMint(port: UriBecameCurrentPort): bigint {
  const row = foldVerifier(port, null, [
    { kind: "ProPassMinted", uri: U0, category: 5, name: "a", t: 100n },
  ]);
  return row?.lastMetadataChangeAt ?? -1n;
}

export const NAMED_URI_BECAME_CHECKS: NamedCheck[] = [
  {
    key: "profile_same_uri_moves_time",
    doc: "a ProfileUpdated with the same URI moves the time",
    violates: (port) => timeAfterProfileSameUri(port) !== 100n,
  },
  {
    key: "profile_new_uri_stamps_time",
    doc: "a ProfileUpdated with a new URI stamps the update's block time",
    violates: (port) => timeAfterProfileNewUri(port) !== 500n,
  },
  {
    key: "time_from_joined_at",
    doc: "the time taken from joinedAt",
    violates: (port) => timeAfterJoin(port) !== 100n,
  },
  {
    key: "remint_new_uri_keeps_old_time",
    doc: "a re-mint into an existing row with a new URI keeps the old time",
    violates: (port) => timeAfterRemintNewUri(port) !== 300n,
  },
  {
    key: "remint_same_uri_restamps",
    doc: "a re-mint with the same URI re-stamps the time",
    violates: (port) => timeAfterRemintSameUri(port) !== 100n,
  },
  {
    key: "burn_or_leave_changes_time",
    doc: "a burn or leave changes the time",
    violates: (port) =>
      timeAfterBurn(port) !== 100n || timeAfterLeave(port) !== 100n,
  },
  {
    key: "passport_arrival_same_uri_restamps",
    doc: "a passport arrival with an unchanged URI re-stamps the time",
    violates: (port) => timeAfterArrivalSameUri(port) !== 100n,
  },
  {
    key: "passport_uri_update_new_keeps_old",
    doc: "a passport URI update with a new URI keeps the old time",
    violates: (port) => timeAfterUriUpdateNew(port) !== 400n,
  },
  {
    key: "passport_mint_same_uri_into_row_restamps",
    doc: "a passport mint into an existing row with the same URI re-stamps",
    violates: (port) => timeAfterMintSameUriIntoRow(port) !== 100n,
  },
  {
    key: "fixed_after_dispute_after_plain_crossing",
    doc: '"Fixed after dispute" shown after a plain crossing',
    violates: (port) => bannerAfterPlainCrossing(port),
  },
  {
    key: "insert_mint_stamps_time",
    doc: "a ProPassMinted insert stamps the URI-current time",
    violates: (port) => timeAfterInsertMint(port) !== 100n,
  },
];

export const PLANTED_URI_BECAME_DEFECTS: PlantedUriBecameDefect[] = [
  {
    key: "profile_same_uri_moves_time",
    doc: "a ProfileUpdated with the same URI moves the time",
    port: plantProfileAlwaysStamps,
    violates: (port) => timeAfterProfileSameUri(port) !== 100n,
  },
  {
    key: "profile_new_uri_stamps_time",
    doc: "a ProfileUpdated with a new URI stamps the update's block time",
    port: plantProfileNeverStamps,
    violates: (port) => timeAfterProfileNewUri(port) !== 500n,
  },
  {
    key: "time_from_joined_at",
    doc: "the time taken from joinedAt",
    port: plantTimeFromJoinedAt,
    violates: (port) => timeAfterJoin(port) !== 100n,
  },
  {
    key: "remint_new_uri_keeps_old_time",
    doc: "a re-mint into an existing row with a new URI keeps the old time",
    port: plantRemintNewUriKeepsOld,
    violates: (port) => timeAfterRemintNewUri(port) !== 300n,
  },
  {
    key: "remint_same_uri_restamps",
    doc: "a re-mint with the same URI re-stamps the time",
    port: plantRemintSameUriRestamps,
    violates: (port) => timeAfterRemintSameUri(port) !== 100n,
  },
  {
    key: "burn_or_leave_changes_time",
    doc: "a burn or leave changes the time",
    port: plantBurnLeaveChangesTime,
    violates: (port) =>
      timeAfterBurn(port) !== 100n || timeAfterLeave(port) !== 100n,
  },
  {
    key: "passport_arrival_same_uri_restamps",
    doc: "a passport arrival with an unchanged URI re-stamps the time",
    port: plantArrivalRestamps,
    violates: (port) => timeAfterArrivalSameUri(port) !== 100n,
  },
  {
    key: "passport_uri_update_new_keeps_old",
    doc: "a passport URI update with a new URI keeps the old time",
    port: plantUriUpdateNewKeepsOld,
    violates: (port) => timeAfterUriUpdateNew(port) !== 400n,
  },
  {
    key: "passport_mint_same_uri_into_row_restamps",
    doc: "a passport mint into an existing row with the same URI re-stamps",
    port: plantMintIntoRowAlwaysStamps,
    violates: (port) => timeAfterMintSameUriIntoRow(port) !== 100n,
  },
  {
    key: "fixed_after_dispute_after_plain_crossing",
    doc: '"Fixed after dispute" shown after a plain crossing',
    port: plantArrivalRestamps,
    violates: (port) => bannerAfterPlainCrossing(port),
  },
];

/**
 * Checks ADR 0021 changes that today's builders fail (harness PR Evidence).
 * Implementation PR (#131) flips these to green.
 */
export const PRODUCT_RED_CHECK_KEYS = [
  "profile_new_uri_stamps_time",
  "remint_new_uri_keeps_old_time",
  "passport_arrival_same_uri_restamps",
  "passport_mint_same_uri_into_row_restamps",
  "fixed_after_dispute_after_plain_crossing",
  "insert_mint_stamps_time",
] as const;
