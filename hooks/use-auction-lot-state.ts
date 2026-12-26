"use client";

/**
 * React port for {@link resolveAuctionLotState}. Session-free reads stay in hooks.
 */

import { useAuctionChainReads } from "@/hooks/use-auction-chain-reads";
import { usePassportCommerceFacts } from "@/hooks/use-passport-commerce-facts";
import { resolveCommerceMode } from "@/lib/commerce/mode";
import {
  resolveAuctionLotState,
  type AuctionLotState,
} from "@/lib/auction/auction-lot-state";

export function useAuctionLotState(input: {
  chainId: number;
  tokenId: string;
  ponderHasAuction: boolean;
}): {
  state: AuctionLotState;
  chain: ReturnType<typeof useAuctionChainReads>;
  facts: ReturnType<typeof usePassportCommerceFacts>;
} {
  const chain = useAuctionChainReads({
    chainId: input.chainId,
    tokenId: input.tokenId,
  });
  const facts = usePassportCommerceFacts({
    chainId: input.chainId,
    tokenId: input.tokenId,
  });
  const mode = resolveCommerceMode("ascending", input.chainId);
  const state = resolveAuctionLotState({
    mode,
    evmChainReadsPlanned: chain.evmReadsPlanned,
    chainRead: chain.chainAuctionRead,
    chainHasAuction: chain.chainHasAuction,
    ponderHasAuction: input.ponderHasAuction,
    live: facts.ascending.live,
  });
  return { state, chain, facts };
}
