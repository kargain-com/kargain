"use client";

/**
 * Keyed Solana buy-plan read. One plan per lot, price, seller, asset, and
 * buyer. A write or a stop refreshes it with the other reads.
 */

import { useQuery } from "@tanstack/react-query";

import {
  isFixedPriceBuyPlanRetryable,
  planFixedPriceBuy,
  type PlanFixedPriceBuyResult,
} from "@/lib/commerce/fixed-price-buy";
import type { ActiveAccount } from "@/lib/web3/active-account";
import { indexerQueryKey } from "@/lib/web3/indexer-query-keys";

export function fixedPriceBuyPlanQueryKey(input: {
  chainId: number;
  tokenId: string;
  shownPrice: string;
  shownSeller: string;
  shownAsset: string;
  buyer: string;
}): readonly unknown[] {
  return indexerQueryKey(
    "fixed-price-buy-plan",
    input.chainId,
    input.tokenId,
    input.shownPrice,
    input.shownSeller,
    input.shownAsset,
    input.buyer,
  );
}

export function useFixedPriceBuyPlan(input: {
  enabled: boolean;
  account: ActiveAccount;
  chainId: number;
  tokenId: string;
  shownPrice: bigint | null;
  shownSeller: string;
  shownAsset: string;
  buyer: string | undefined;
}): {
  planned: PlanFixedPriceBuyResult | undefined;
  isPending: boolean;
  refetch: () => Promise<unknown>;
} {
  const buyer = input.buyer ?? "";
  const shownPrice = input.shownPrice;
  const query = useQuery({
    queryKey: fixedPriceBuyPlanQueryKey({
      chainId: input.chainId,
      tokenId: input.tokenId,
      shownPrice: shownPrice != null ? shownPrice.toString() : "",
      shownSeller: input.shownSeller,
      shownAsset: input.shownAsset,
      buyer,
    }),
    queryFn: async (): Promise<PlanFixedPriceBuyResult> => {
      if (shownPrice == null) {
        return {
          ok: false,
          cause: "invalid_price",
          detail: "price must be a positive u64",
        };
      }
      return planFixedPriceBuy({
        account: input.account,
        chainId: input.chainId,
        tokenId: input.tokenId,
        shownPrice,
        shownSeller: input.shownSeller,
        shownAsset: input.shownAsset,
      });
    },
    enabled: input.enabled && shownPrice != null && buyer.length > 0,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: (current) => {
      const data = current.state.data;
      if (data != null && !data.ok && isFixedPriceBuyPlanRetryable(data.cause)) {
        return 4_000;
      }
      return false;
    },
  });

  return {
    planned: query.data,
    isPending: query.isPending,
    refetch: () => query.refetch(),
  };
}
