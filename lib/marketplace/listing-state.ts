/**
 * Sole owner of listing-detail state for the passport page and the edit page.
 *
 * Outcomes: listed with details · listed, details not readable here · not listed
 * · pending · refused · mode absent. "Not currently listed" is only the
 * known not-listed arm. When the EVM chain read of the lot has answered, it
 * wins over the live fact.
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
import {
  resolveEffectiveListing,
  type ActiveEffectiveListing,
  type ChainListingRead,
} from "@/lib/marketplace/effective-listing";
import type { OnChainListingRow } from "@/lib/marketplace/parse-on-chain-listing";
export const LISTING_NOT_CURRENTLY_LISTED = "Not currently listed";
export const LISTING_CHECKING = "Checking listing…";
export const LISTING_DETAILS_UNREADABLE_PREFIX = "This lot is listed.";

type PonderListing = Parameters<typeof resolveEffectiveListing>[2];

export type ListingState =
  | {
      readonly status: "listed_with_details";
      readonly listing: ActiveEffectiveListing;
    }
  | {
      readonly status: "listed_details_unreadable";
      readonly cause: CommerceFactCause;
    }
  | { readonly status: "not_listed" }
  | { readonly status: "pending" }
  | { readonly status: "refused"; readonly cause: CommerceFactCause }
  | {
      readonly status: "mode_absent";
      readonly cause: CommerceModeAbsentCause;
    };

export type ListingStateInput = {
  readonly mode: CommerceModeResolution;
  /** True when an EVM hex mode address exists and chain reads are planned. */
  readonly evmChainReadsPlanned: boolean;
  readonly chainRead: ChainListingRead;
  readonly chainRow: OnChainListingRow | null;
  readonly ponderListing: PonderListing;
  readonly live: CommerceFact<boolean>;
  /**
   * SVM lot details from the commerce-facts batch. Omitted on EVM (chain read
   * owns details). When the live fact is true and this is known, the lot is
   * listed with details.
   */
  readonly svmLot?: CommerceFact<ActiveEffectiveListing | null>;
};

function listedFromChainOrPonder(
  chainRead: ChainListingRead,
  chainRow: OnChainListingRow | null,
  ponderListing: PonderListing,
): ActiveEffectiveListing | null {
  return resolveEffectiveListing(chainRead, chainRow, ponderListing);
}

/**
 * Compose listing state from mode presence, the EVM chain read (when planned),
 * the indexed listing, and the dual-VM live fact.
 */
export function resolveListingState(input: ListingStateInput): ListingState {
  if (input.mode.status === "absent") {
    return { status: "mode_absent", cause: input.mode.cause };
  }

  if (input.evmChainReadsPlanned) {
    if (input.chainRead === "success") {
      const listed = listedFromChainOrPonder(
        "success",
        input.chainRow,
        input.ponderListing,
      );
      if (listed != null) {
        return { status: "listed_with_details", listing: listed };
      }
      return { status: "not_listed" };
    }

    const ponderListed = listedFromChainOrPonder(
      input.chainRead,
      input.chainRow,
      input.ponderListing,
    );
    if (ponderListed != null) {
      return { status: "listed_with_details", listing: ponderListed };
    }

    if (input.chainRead === "pending") {
      return { status: "pending" };
    }

    // Chain read failed and Ponder has no active row.
    if (input.live.status === "pending") {
      return { status: "pending" };
    }
    if (input.live.status === "refused") {
      return { status: "refused", cause: input.live.cause };
    }
    if (input.live.value) {
      return {
        status: "listed_details_unreadable",
        cause: "evm_call_failed",
      };
    }
    return { status: "refused", cause: "evm_call_failed" };
  }

  // No EVM chain read on this namespace — live fact + SVM lot details.
  if (input.live.status === "pending") {
    return { status: "pending" };
  }
  if (input.live.status === "refused") {
    return { status: "refused", cause: input.live.cause };
  }
  if (!input.live.value) {
    return { status: "not_listed" };
  }
  const lot = input.svmLot;
  if (lot == null || lot.status === "pending") {
    return { status: "pending" };
  }
  if (lot.status === "refused") {
    return {
      status: "listed_details_unreadable",
      cause: lot.cause,
    };
  }
  if (lot.value != null) {
    return { status: "listed_with_details", listing: lot.value };
  }
  return {
    status: "listed_details_unreadable",
    cause: "malformed_response",
  };
}

/** Chrome sentence for a listing state. Never empty. */
export function listingStateCopy(state: ListingState): string {
  switch (state.status) {
    case "listed_with_details":
      return "";
    case "listed_details_unreadable":
      return `${LISTING_DETAILS_UNREADABLE_PREFIX} ${commerceFactCauseCopy(state.cause)}`;
    case "not_listed":
      return LISTING_NOT_CURRENTLY_LISTED;
    case "pending":
      return LISTING_CHECKING;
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

/** True only for a known not-listed lot. */
export function listingStateIsNotListed(
  state: ListingState,
): state is { readonly status: "not_listed" } {
  return state.status === "not_listed";
}

export function listingStateListedDetails(
  state: ListingState,
): ActiveEffectiveListing | undefined {
  return state.status === "listed_with_details" ? state.listing : undefined;
}
