"use client";

/**
 * React port for {@link resolveListingState}. Session-free reads stay in hooks.
 */

import { useListingChainReads } from "@/hooks/use-listing-chain-reads";
import { usePassportCommerceFacts } from "@/hooks/use-passport-commerce-facts";
import { resolveCommerceMode } from "@/lib/commerce/mode";
import type { FixedPriceListingDetailProp } from "@/lib/passport/fetch-passport-detail";
import { svmLotListingFromFact } from "@/lib/marketplace/effective-listing";
import {
  listingStateListedDetails,
  resolveListingState,
  type ListingState,
} from "@/lib/marketplace/listing-state";
import type { CommerceFact } from "@/lib/passport/commerce-fact";
import type { ActiveEffectiveListing } from "@/lib/marketplace/effective-listing";

function svmLotFactFromCommerce(
  facts: ReturnType<typeof usePassportCommerceFacts>,
): CommerceFact<ActiveEffectiveListing | null> | undefined {
  if (facts.fixedPrice.configured && facts.fixedPriceLot.status === "pending") {
    return { status: "pending" };
  }
  const mapped = svmLotListingFromFact(facts.fixedPriceLot);
  if (mapped.status === "pending") return { status: "pending" };
  if (mapped.status === "refused") {
    return { status: "refused", cause: mapped.cause };
  }
  return { status: "known", value: mapped.listing };
}

export function useListingState(input: {
  chainId: number;
  tokenId: string;
  ponderListing: FixedPriceListingDetailProp | null;
}): {
  state: ListingState;
  commerce: ReturnType<typeof useListingChainReads>;
  facts: ReturnType<typeof usePassportCommerceFacts>;
  /** Mode pause from the listing batch. `undefined` while unread. */
  paused: boolean | undefined;
} {
  const commerce = useListingChainReads({
    chainId: input.chainId,
    tokenId: input.tokenId,
  });
  const facts = usePassportCommerceFacts({
    chainId: input.chainId,
    tokenId: input.tokenId,
  });
  const mode = resolveCommerceMode("fixedPrice", input.chainId);
  const state = resolveListingState({
    mode,
    evmChainReadsPlanned: commerce.evmReadsPlanned,
    chainRead: commerce.chainListingRead,
    chainRow: commerce.listing,
    ponderListing: input.ponderListing,
    live: facts.fixedPrice.live,
    svmLot: commerce.evmReadsPlanned
      ? undefined
      : svmLotFactFromCommerce(facts),
  });
  const paused = commerce.evmReadsPlanned
    ? commerce.paused
    : facts.fixedPricePaused.status === "known"
      ? facts.fixedPricePaused.value
      : undefined;
  const listed = listingStateListedDetails(state);
  const listing =
    listed != null && commerce.evmReadsPlanned
      ? {
          ...listed,
          ...(commerce.agent != null ? { agent: commerce.agent } : {}),
          ...(commerce.floor != null ? { floor: commerce.floor } : {}),
          ...(commerce.compensationForm != null
            ? { compensationForm: commerce.compensationForm }
            : {}),
          ...(commerce.commissionBps != null
            ? { commissionBps: commerce.commissionBps }
            : {}),
        }
      : listed;
  const stateWithTerms =
    listing != null && state.status === "listed_with_details"
      ? { ...state, listing }
      : state;
  return { state: stateWithTerms, commerce, facts, paused };
}
