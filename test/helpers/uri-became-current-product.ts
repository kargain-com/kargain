/**
 * Product builders bound through the ADR 0021 rule port.
 * Verifier lifecycle and passport URI builders — the same modules handlers use.
 */

import {
  passportBridgeArrivalUriFields,
  passportMintedUriFields,
  passportUriUpdatedUriFields,
} from "@/lib/passport/passport-uri-current";
import {
  proPassBurnedPatch,
  proPassMintedConflictUpdate,
  proPassMintedRow,
  proPassProfilePatch,
  verifierJoinedConflictUpdate,
  verifierLeftPatch,
} from "../../src/lib/ponder-verifier-lifecycle.ts";
import type {
  PassportEvent,
  PassportRowState,
  UriBecameCurrentPort,
  VerifierEvent,
  VerifierRowState,
} from "./uri-became-current-port.ts";

const CHAIN = 84532;
const HOLDER = "0x1111111111111111111111111111111111111111";
const ASSET = "0x0000000000000000000000000000000000000000";

function applyVerifierProduct(
  row: VerifierRowState | null,
  event: VerifierEvent,
): VerifierRowState | null {
  switch (event.kind) {
    case "ProPassMinted": {
      const previousUri = row?.metadataURI ?? null;
      const previousTime = row?.lastMetadataChangeAt ?? 0n;
      if (row == null) {
        const inserted = proPassMintedRow(
          CHAIN,
          HOLDER,
          event.category,
          event.name,
          event.uri,
          event.t,
          previousUri,
          previousTime,
        );
        return {
          metadataURI: inserted.metadataURI,
          lastMetadataChangeAt: inserted.lastMetadataChangeAt,
          joinedAt: inserted.joinedAt,
          leftAt: inserted.leftAt,
          active: inserted.active,
          category: inserted.category,
          name: inserted.name,
        };
      }
      const patch = proPassMintedConflictUpdate(
        CHAIN,
        HOLDER,
        event.category,
        event.name,
        event.uri,
        event.t,
        previousUri,
        previousTime,
      );
      return {
        ...row,
        metadataURI: patch.metadataURI ?? row.metadataURI,
        category: patch.category ?? row.category,
        name: patch.name ?? row.name,
        active: patch.active ?? row.active,
        lastMetadataChangeAt:
          patch.lastMetadataChangeAt ?? row.lastMetadataChangeAt,
      };
    }
    case "VerifierJoined": {
      if (row == null) return null;
      const patch = verifierJoinedConflictUpdate(
        CHAIN,
        HOLDER,
        ASSET,
        1n,
        event.t,
      );
      return {
        ...row,
        active: patch.active ?? row.active,
        joinedAt: patch.joinedAt ?? row.joinedAt,
      };
    }
    case "ProfileUpdated": {
      if (row == null) return null;
      const patch = proPassProfilePatch(
        event.category,
        event.name,
        event.uri,
        event.t,
        row.metadataURI,
        row.lastMetadataChangeAt,
      );
      return {
        ...row,
        category: patch.category ?? row.category,
        name: patch.name ?? row.name,
        metadataURI: patch.metadataURI ?? row.metadataURI,
        lastMetadataChangeAt:
          patch.lastMetadataChangeAt ?? row.lastMetadataChangeAt,
      };
    }
    case "ProPassBurned": {
      if (row == null) return null;
      const patch = proPassBurnedPatch();
      return { ...row, active: patch.active ?? false };
    }
    case "VerifierLeft": {
      if (row == null) return null;
      const patch = verifierLeftPatch(event.t);
      return {
        ...row,
        active: patch.active ?? false,
        leftAt: patch.leftAt ?? row.leftAt,
      };
    }
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

function applyPassportProduct(
  row: PassportRowState | null,
  event: PassportEvent,
): PassportRowState | null {
  switch (event.kind) {
    case "Mint": {
      const previous = row
        ? {
            tokenUri: row.tokenUri,
            lastMetadataChangeAt: row.lastMetadataChangeAt,
          }
        : null;
      const fields = passportMintedUriFields(previous, event.uri, event.t);
      return {
        tokenUri: fields.tokenUri,
        lastMetadataChangeAt: fields.lastMetadataChangeAt,
        hadDispute: row?.hadDispute ?? false,
        status: row?.status ?? "UNVERIFIED",
        lastVerificationResetAt: row?.lastVerificationResetAt ?? 0n,
        lastDisputeResolvedAt: row?.lastDisputeResolvedAt ?? 0n,
      };
    }
    case "URIUpdated": {
      if (row == null) return null;
      const fields = passportUriUpdatedUriFields(
        row.tokenUri,
        row.lastMetadataChangeAt,
        event.uri,
        event.t,
      );
      return {
        ...row,
        tokenUri: fields.tokenUri,
        lastMetadataChangeAt: fields.lastMetadataChangeAt,
      };
    }
    case "BridgeArrival": {
      const previous = row
        ? {
            tokenUri: row.tokenUri,
            lastMetadataChangeAt: row.lastMetadataChangeAt,
          }
        : null;
      const fields = passportBridgeArrivalUriFields(previous, event.uri, event.t, {
        existingMinted: row != null,
      });
      if (row == null) {
        return {
          tokenUri: fields.tokenUri,
          lastMetadataChangeAt: fields.lastMetadataChangeAt,
          hadDispute: false,
          status: "UNVERIFIED",
          lastVerificationResetAt: 0n,
          lastDisputeResolvedAt: 0n,
        };
      }
      return {
        ...row,
        tokenUri: fields.tokenUri,
        lastMetadataChangeAt: fields.lastMetadataChangeAt,
        status: "UNVERIFIED",
      };
    }
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export const productUriBecameCurrent: UriBecameCurrentPort = {
  applyVerifier: applyVerifierProduct,
  applyPassport: applyPassportProduct,
};
