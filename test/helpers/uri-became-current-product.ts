/**
 * Today's builders bound through the ADR 0021 rule port.
 * Verifier rows have no lastMetadataChangeAt in product code — the bind keeps
 * the harness field at 0. Passport uses trust-fields as handlers do today
 * (always stamp on URI update and bridge arrival).
 */

import {
  bridgeMintArrivalTrustFields,
  passportMintTrustFields,
  passportUriUpdatedTrustFields,
} from "@/lib/passport/trust-fields";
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
      if (row == null) {
        const inserted = proPassMintedRow(
          CHAIN,
          HOLDER,
          event.category,
          event.name,
          event.uri,
        );
        return {
          metadataURI: inserted.metadataURI,
          lastMetadataChangeAt: 0n,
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
      );
      return {
        ...row,
        metadataURI: patch.metadataURI ?? row.metadataURI,
        category: patch.category ?? row.category,
        name: patch.name ?? row.name,
        active: patch.active ?? row.active,
        // Product conflict path does not stamp URI-current time.
        lastMetadataChangeAt: row.lastMetadataChangeAt,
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
      const patch = proPassProfilePatch(event.category, event.name, event.uri);
      return {
        ...row,
        category: patch.category ?? row.category,
        name: patch.name ?? row.name,
        metadataURI: patch.metadataURI ?? row.metadataURI,
        // Product profile patch does not stamp URI-current time.
        lastMetadataChangeAt: row.lastMetadataChangeAt,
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
      // Today's owner always stamps on mint, including into an existing row.
      const fields = passportMintTrustFields(event.t);
      return {
        tokenUri: event.uri,
        lastMetadataChangeAt: fields.lastMetadataChangeAt,
        hadDispute: row?.hadDispute ?? false,
        status: row?.status ?? "UNVERIFIED",
        lastVerificationResetAt: row?.lastVerificationResetAt ?? 0n,
        lastDisputeResolvedAt: row?.lastDisputeResolvedAt ?? 0n,
      };
    }
    case "URIUpdated": {
      if (row == null) return null;
      const fields = passportUriUpdatedTrustFields(event.t);
      return {
        ...row,
        tokenUri: event.uri,
        lastMetadataChangeAt: fields.lastMetadataChangeAt,
      };
    }
    case "BridgeArrival": {
      const fields = bridgeMintArrivalTrustFields(event.t);
      if (row == null) {
        return {
          tokenUri: event.uri,
          lastMetadataChangeAt: fields.lastMetadataChangeAt,
          hadDispute: false,
          status: "UNVERIFIED",
          lastVerificationResetAt: 0n,
          lastDisputeResolvedAt: 0n,
        };
      }
      return {
        ...row,
        tokenUri: event.uri,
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
