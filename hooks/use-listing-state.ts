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
  return { state, commerce, facts };
}
