/**
 * Solana projected passport.owner from stored sale events (ADR 0027).
 * One fold: live writing, start replay, and ops rebuild. No chain read.
 */

import { encodeSvmPubkeyBytes } from "@/lib/web3/protocol-address";

import {
  fieldBytes32,
  fieldPubkey32,
  tokenIdFromBytes32,
  type DecodedEventPayload,
} from "./event-payload-decode.js";
import type { EntityProjectionReplayState } from "./passport-entity-projection.js";
import type { RawPayloadForProjection } from "./projection-common.js";
import { provenanceTimestampFromSlot } from "./projection-common.js";

export type ProjectionSaleOwnerRefusalCause =
  | "payload_undecodable"
  | "owner_field_absent"
  | "reversal_seller_absent";

export type ProjectionSaleOwnerRefusal = {
  eventId: string;
  cause: ProjectionSaleOwnerRefusalCause;
};

const SALE_OWNER_TABLE: ReadonlyArray<{
  contractName: string;
  eventName: string;
}> = [
  { contractName: "FixedPriceConsignment", eventName: "Bought" },
  { contractName: "FixedPriceConsignment", eventName: "ExternalPaymentConfirmed" },
  { contractName: "AscendingConsignment", eventName: "Settled" },
  { contractName: "AscendingConsignment", eventName: "ReversalCompleted" },
];

export function isSaleOwnerTableEvent(
  contractName: string,
  eventName: string,
): boolean {
  return SALE_OWNER_TABLE.some(
    (row) => row.contractName === contractName && row.eventName === eventName,
  );
}

export function isAscendingConsignmentOpened(
  contractName: string,
  eventName: string,
): boolean {
  return (
    contractName === "AscendingConsignment" && eventName === "ConsignmentOpened"
  );
}

export function needsSaleOwnerDecode(
  contractName: string,
  eventName: string,
): boolean {
  return (
    isSaleOwnerTableEvent(contractName, eventName) ||
    isAscendingConsignmentOpened(contractName, eventName)
  );
}

function saleOwnerRefusal(
  eventId: string,
  cause: ProjectionSaleOwnerRefusalCause,
): ProjectionSaleOwnerRefusal {
  return { eventId, cause };
}

function readOwnerField(
  decoded: DecodedEventPayload,
  field: "buyer" | "seller",
): string {
  return encodeSvmPubkeyBytes(fieldPubkey32(decoded.fields, field));
}

function readTokenId(decoded: DecodedEventPayload): string {
  return tokenIdFromBytes32(fieldBytes32(decoded.fields, "tokenId"));
}

export type SaleOwnerApplyResult =
  | { kind: "updated"; tokenId: string }
  | { kind: "refused"; refusal: ProjectionSaleOwnerRefusal };

/**
 * Record the latest Ascending seller. A payload that cannot name tokenId
 * or seller refuses. When tokenId is readable, the prior seller is cleared
 * so a later reversal cannot take an earlier auction's seller.
 */
export function recordAscendingConsignmentOpenedSeller(
  raw: RawPayloadForProjection,
  decoded: DecodedEventPayload,
  state: EntityProjectionReplayState,
): SaleOwnerApplyResult {
  let tokenId: string | null = null;
  try {
    tokenId = readTokenId(decoded);
    const seller = readOwnerField(decoded, "seller");
    state.lastAscendingSellerByToken.set(tokenId, seller);
    state.unreadableAscendingOpen = false;
    return { kind: "updated", tokenId };
  } catch {
    if (tokenId != null) {
      state.lastAscendingSellerByToken.delete(tokenId);
    }
    state.unreadableAscendingOpen = true;
    return {
      kind: "refused",
      refusal: saleOwnerRefusal(raw.id, "owner_field_absent"),
    };
  }
}

/**
 * Apply a decoded table sale event. Missing owner fields refuse; last
 * projected owner stays. Never writes a custody account or program id.
 */
export function applySaleOwnerTableEvent(
  raw: RawPayloadForProjection,
  decoded: DecodedEventPayload,
  state: EntityProjectionReplayState,
): SaleOwnerApplyResult {
  let tokenId: string;
  try {
    tokenId = readTokenId(decoded);
  } catch {
    return {
      kind: "refused",
      refusal: saleOwnerRefusal(raw.id, "owner_field_absent"),
    };
  }

  const ts = provenanceTimestampFromSlot(raw.slot);
  const row = state.entities.get(tokenId);

  if (
    raw.contractName === "AscendingConsignment" &&
    raw.eventName === "ReversalCompleted"
  ) {
    const seller = state.unreadableAscendingOpen
      ? undefined
      : state.lastAscendingSellerByToken.get(tokenId);
    if (seller == null || seller === "") {
      return {
        kind: "refused",
        refusal: saleOwnerRefusal(raw.id, "reversal_seller_absent"),
      };
    }
    if (row) {
      row.owner = seller;
      row.updatedAt = ts;
    }
    return { kind: "updated", tokenId };
  }

  let buyer: string;
  try {
    buyer = readOwnerField(decoded, "buyer");
  } catch {
    return {
      kind: "refused",
      refusal: saleOwnerRefusal(raw.id, "owner_field_absent"),
    };
  }

  if (row) {
    row.owner = buyer;
    row.updatedAt = ts;
  }
  return { kind: "updated", tokenId };
}

export function undecodableSaleOwnerRefusal(
  eventId: string,
): ProjectionSaleOwnerRefusal {
  return saleOwnerRefusal(eventId, "payload_undecodable");
}
