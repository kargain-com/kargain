/**
 * Sole owner of auction-lot state for the passport page.
 *
 * Outcomes: open with details · open, details not readable here · no auction
 * · pending · refused · mode absent. "Checking auction…" is only the pending
 * arm. When the EVM chain read of the lot has answered, it wins over the live
 * fact.
 */

import {
  commerceModeAbsentCopy,
  type CommerceModeAbsentCause,
  type CommerceModeResolution,
} from "@/lib/commerce/mode";
import {
  commerceFactCauseCopy,
  type CommerceFact,
  type CommerceFactCause,
} from "@/lib/passport/commerce-fact";

export const AUCTION_CHECKING = "Checking auction…";
export const AUCTION_OPEN_UNREADABLE_PREFIX = "This auction is open.";

export type ChainAuctionRead = "pending" | "success" | "failure";

export type AuctionLotState =
  | { readonly status: "open_with_details" }
  | {
      readonly status: "open_details_unreadable";
      readonly cause: CommerceFactCause;
    }
  | { readonly status: "no_auction" }
  | { readonly status: "pending" }
  | { readonly status: "refused"; readonly cause: CommerceFactCause }
  | {
      readonly status: "mode_absent";
      readonly cause: CommerceModeAbsentCause;
    };

export type AuctionLotStateInput = {
  readonly mode: CommerceModeResolution;
  /** True when an EVM hex mode address exists and chain reads are planned. */
  readonly evmChainReadsPlanned: boolean;
  readonly chainRead: ChainAuctionRead;
  readonly chainHasAuction: boolean;
  readonly ponderHasAuction: boolean;
  readonly live: CommerceFact<boolean>;
};

/**
 * Compose auction-lot state from mode presence, the EVM chain read (when
 * planned), the indexed auction, and the dual-VM live fact.
 */
export function resolveAuctionLotState(
  input: AuctionLotStateInput,
): AuctionLotState {
  if (input.mode.status === "absent") {
    return { status: "mode_absent", cause: input.mode.cause };
  }

  if (input.evmChainReadsPlanned) {
    if (input.chainRead === "success") {
      if (input.chainHasAuction || input.ponderHasAuction) {
        return { status: "open_with_details" };
      }
      return { status: "no_auction" };
    }

    if (input.ponderHasAuction) {
      return { status: "open_with_details" };
    }

    if (input.chainRead === "pending") {
      return { status: "pending" };
    }

    if (input.live.status === "pending") {
      return { status: "pending" };
    }
    if (input.live.status === "refused") {
      return { status: "refused", cause: input.live.cause };
    }
    if (input.live.value) {
      return {
        status: "open_details_unreadable",
        cause: "evm_call_failed",
      };
    }
    return { status: "refused", cause: "evm_call_failed" };
  }

  if (input.live.status === "pending") {
    return { status: "pending" };
  }
  if (input.live.status === "refused") {
    return { status: "refused", cause: input.live.cause };
  }
  if (input.live.value) {
    return {
      status: "open_details_unreadable",
      cause: "product_owner_owed",
    };
  }
  return { status: "no_auction" };
}

/** Chrome sentence for an auction-lot state. Empty when the island renders nothing. */
export function auctionLotStateCopy(state: AuctionLotState): string {
  switch (state.status) {
    case "open_with_details":
      return "";
    case "open_details_unreadable":
      return `${AUCTION_OPEN_UNREADABLE_PREFIX} ${commerceFactCauseCopy(state.cause)}`;
    case "no_auction":
      return "";
    case "pending":
      return AUCTION_CHECKING;
    case "refused":
      return commerceFactCauseCopy(state.cause);
    case "mode_absent":
      return commerceModeAbsentCopy(state.cause);
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/** True only for a known absence of an auction lot. */
export function auctionLotStateIsNoAuction(
  state: AuctionLotState,
): state is { readonly status: "no_auction" } {
  return state.status === "no_auction";
}
