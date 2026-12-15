/**
 * Passport mint / bridge arrival / URI-update field builders (ADR 0021).
 * Shared by EVM handlers and the SVM projection — time only via uriBecameCurrentAt.
 */

import { uriBecameCurrentAt } from "@/lib/metadata/uri-became-current";

import {
  bridgeMintArrivalTrustFields,
  passportMintTrustFields,
  passportUriUpdatedTrustFields,
} from "./trust-fields";

export type PassportUriPrevious = {
  tokenUri: string;
  lastMetadataChangeAt: bigint;
} | null;

function previousUriOf(previous: PassportUriPrevious): string | null {
  if (previous == null) return null;
  return previous.tokenUri;
}

function previousTimeOf(previous: PassportUriPrevious): bigint {
  return previous?.lastMetadataChangeAt ?? 0n;
}

/** Native mint (insert or into an existing row). */
export function passportMintedUriFields(
  previous: PassportUriPrevious,
  uri: string,
  eventTime: bigint,
) {
  return {
    tokenUri: uri,
    lastMetadataChangeAt: uriBecameCurrentAt(
      previousUriOf(previous),
      previousTimeOf(previous),
      uri,
      eventTime,
    ),
    ...passportMintTrustFields(eventTime),
  };
}

/**
 * Bridge arrival. `existingMinted` selects arrival trust clear vs mint trust
 * (first representation on this writer).
 */
export function passportBridgeArrivalUriFields(
  previous: PassportUriPrevious,
  uri: string,
  eventTime: bigint,
  opts: { existingMinted: true },
): {
  tokenUri: string;
  lastMetadataChangeAt: bigint;
} & ReturnType<typeof bridgeMintArrivalTrustFields>;
export function passportBridgeArrivalUriFields(
  previous: PassportUriPrevious,
  uri: string,
  eventTime: bigint,
  opts: { existingMinted: false },
): {
  tokenUri: string;
  lastMetadataChangeAt: bigint;
} & ReturnType<typeof passportMintTrustFields>;
export function passportBridgeArrivalUriFields(
  previous: PassportUriPrevious,
  uri: string,
  eventTime: bigint,
  opts: { existingMinted: boolean },
): {
  tokenUri: string;
  lastMetadataChangeAt: bigint;
} & (
  | ReturnType<typeof bridgeMintArrivalTrustFields>
  | ReturnType<typeof passportMintTrustFields>
);
export function passportBridgeArrivalUriFields(
  previous: PassportUriPrevious,
  uri: string,
  eventTime: bigint,
  opts: { existingMinted: boolean },
) {
  const lastMetadataChangeAt = uriBecameCurrentAt(
    previousUriOf(previous),
    previousTimeOf(previous),
    uri,
    eventTime,
  );
  if (opts.existingMinted) {
    return {
      tokenUri: uri,
      lastMetadataChangeAt,
      ...bridgeMintArrivalTrustFields(eventTime),
    };
  }
  return {
    tokenUri: uri,
    lastMetadataChangeAt,
    ...passportMintTrustFields(eventTime),
  };
}

/** PassportURIUpdated (or SVM applyUri path). */
export function passportUriUpdatedUriFields(
  previousUri: string | null,
  previousTime: bigint,
  uri: string,
  eventTime: bigint,
) {
  return {
    tokenUri: uri,
    lastMetadataChangeAt: uriBecameCurrentAt(
      previousUri,
      previousTime,
      uri,
      eventTime,
    ),
    ...passportUriUpdatedTrustFields(eventTime),
  };
}
