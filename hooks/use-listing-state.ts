"use client";

/**
 * React port for {@link resolveListingState}. Session-free reads stay in hooks.
 */

import { useListingChainReads } from "@/hooks/use-listing-chain-reads";
import { usePassportCommerceFacts } from "@/hooks/use-passport-commerce-facts";
import { resolveCommerceMode } from "@/lib/commerce/mode";
import type { FixedPriceListingDetailProp } from "@/lib/passport/fetch-passport-detail";
import {
  resolveListingState,
  type ListingState,
} from "@/lib/marketplace/listing-state";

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
  });
  return { state, commerce, facts };
}
