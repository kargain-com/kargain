/**
 * Oracle for ADR 0021 URI-became-current times.
 *
 * Expected time is the block time of the latest observed event at which the
 * row's URI took a new value (the creating event included). Written over the
 * raw event sequence only — no port fold, no shared rule helper.
 */

import type {
  PassportEvent,
  VerifierEvent,
} from "./uri-became-current-port.ts";

export type OracleUriTime = {
  /** null when the observed window never established a row. */
  uri: string | null;
  lastMetadataChangeAt: bigint | null;
};

/**
 * Verifier oracle: walk the observed window from no row.
 * URI-setting events: ProPassMinted, ProfileUpdated.
 * Join / burn / leave never change the URI-current time.
 */
export function oracleVerifierUriTime(
  events: readonly VerifierEvent[],
): OracleUriTime {
  let uri: string | null = null;
  let lastMetadataChangeAt: bigint | null = null;
  let hasRow = false;

  for (const event of events) {
    switch (event.kind) {
      case "ProPassMinted": {
        hasRow = true;
        if (uri !== event.uri) {
          uri = event.uri;
          lastMetadataChangeAt = event.t;
        }
        break;
      }
      case "ProfileUpdated": {
        if (!hasRow) break;
        if (uri !== event.uri) {
          uri = event.uri;
          lastMetadataChangeAt = event.t;
        }
        break;
      }
      case "VerifierJoined":
      case "ProPassBurned":
      case "VerifierLeft":
        break;
      default: {
        const _exhaustive: never = event;
        void _exhaustive;
      }
    }
  }

  if (!hasRow) return { uri: null, lastMetadataChangeAt: null };
  return { uri, lastMetadataChangeAt };
}

/**
 * Passport oracle: same §b rule — first URI or a changed URI stamps; same URI
 * keeps the previous time (including mint into an existing row).
 */
export function oraclePassportUriTime(
  events: readonly PassportEvent[],
): OracleUriTime {
  let uri: string | null = null;
  let lastMetadataChangeAt: bigint | null = null;
  let hasRow = false;

  for (const event of events) {
    switch (event.kind) {
      case "Mint":
      case "URIUpdated":
      case "BridgeArrival": {
        if (event.kind === "URIUpdated" && !hasRow) break;
        hasRow = true;
        if (uri !== event.uri) {
          uri = event.uri;
          lastMetadataChangeAt = event.t;
        }
        break;
      }
      default: {
        const _exhaustive: never = event;
        void _exhaustive;
      }
    }
  }

  if (!hasRow) return { uri: null, lastMetadataChangeAt: null };
  return { uri, lastMetadataChangeAt };
}
