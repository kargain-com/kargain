/**
 * Rule port for ADR 0021 — indexed time a metadata URI became current.
 * Test code only: apply one indexed event to a row (or no row) and return the row.
 */

export const URIS = ["ar://UriA00000000000000000000000000000000000", "ar://UriB00000000000000000000000000000000000", "ar://UriC00000000000000000000000000000000000"] as const;

export type UriValue = (typeof URIS)[number];

export type VerifierRowState = {
  metadataURI: string;
  lastMetadataChangeAt: bigint;
  joinedAt: bigint;
  leftAt: bigint;
  active: boolean;
  category: number;
  name: string;
};

export type PassportRowState = {
  tokenUri: string;
  lastMetadataChangeAt: bigint;
  hadDispute: boolean;
  status: "UNVERIFIED" | "VERIFIED" | "DISPUTED";
  lastVerificationResetAt: bigint;
  lastDisputeResolvedAt: bigint;
};

export type VerifierEvent =
  | {
      kind: "ProPassMinted";
      uri: string;
      category: number;
      name: string;
      t: bigint;
    }
  | { kind: "VerifierJoined"; t: bigint }
  | {
      kind: "ProfileUpdated";
      uri: string;
      category: number;
      name: string;
      t: bigint;
    }
  | { kind: "ProPassBurned"; t: bigint }
  | { kind: "VerifierLeft"; t: bigint };

export type PassportEvent =
  | { kind: "Mint"; uri: string; t: bigint }
  | { kind: "URIUpdated"; uri: string; t: bigint }
  | { kind: "BridgeArrival"; uri: string; t: bigint };

export type UriBecameCurrentPort = {
  applyVerifier: (
    row: VerifierRowState | null,
    event: VerifierEvent,
  ) => VerifierRowState | null;
  applyPassport: (
    row: PassportRowState | null,
    event: PassportEvent,
  ) => PassportRowState | null;
};

/** ADR §b: no row or different URI → event time; same URI → keep previous. */
export function uriBecameCurrentAt(
  previousUri: string | null,
  previousTime: bigint,
  newUri: string,
  eventTime: bigint,
): bigint {
  if (previousUri == null || previousUri !== newUri) return eventTime;
  return previousTime;
}

export function foldVerifier(
  port: UriBecameCurrentPort,
  start: VerifierRowState | null,
  events: readonly VerifierEvent[],
): VerifierRowState | null {
  let row = start;
  for (const e of events) row = port.applyVerifier(row, e);
  return row;
}

export function foldPassport(
  port: UriBecameCurrentPort,
  start: PassportRowState | null,
  events: readonly PassportEvent[],
): PassportRowState | null {
  let row = start;
  for (const e of events) row = port.applyPassport(row, e);
  return row;
}

export type NamedCheck = {
  key: string;
  doc: string;
  /** true when the port violates the ADR rule on this scenario. */
  violates: (port: UriBecameCurrentPort) => boolean;
};
