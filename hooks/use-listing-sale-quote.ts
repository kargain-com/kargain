"use client";

/**
 * Session-free fixed-price sale quote and settlement asset for one lot.
 * Returns quote data, never a mode address. Dual-VM plan lives in the lib owner.
 */

import { useEffect, useState } from "react";

import {
  planListingSaleQuoteReads,
  resolveListingSaleQuote,
  type ListingSaleQuotePlan,
} from "@/lib/commerce/listing-sale-quote";
import { useKeyedReadContracts } from "@/lib/web3/keyed-multicall";

export function useListingSaleQuote(input: {
  chainId: number;
  tokenId: string;
  enabled?: boolean;
}): {
  quote: bigint | undefined;
  asset: string | undefined;
  isLoading: boolean;
  quotePending: boolean;
  quoteUnavailable: boolean;
} {
  const { chainId, tokenId, enabled = true } = input;
  const depsKey = `${chainId}:${tokenId}:${enabled ? "1" : "0"}`;
  const [snapshot, setSnapshot] = useState<{
    key: string;
    plan: ListingSaleQuotePlan;
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void planListingSaleQuoteReads({ chainId, tokenId }).then((plan) => {
      if (!cancelled) setSnapshot({ key: depsKey, plan });
    });
    return () => {
      cancelled = true;
    };
  }, [chainId, tokenId, depsKey, enabled]);

  const planning = enabled && (snapshot == null || snapshot.key !== depsKey);
  const plan = planning ? null : snapshot?.plan ?? null;
  const contracts = plan != null && plan.ok ? plan.contracts : [];

  const saleReads = useKeyedReadContracts({
    contracts,
    query: { enabled: enabled && contracts.length > 0 },
  });

  const resolved = resolveListingSaleQuote({
    plan,
    planning,
    entry: (key) => saleReads.entry(key),
    isPending: saleReads.isLoading,
  });

  return {
    quote: resolved.quote,
    asset: resolved.asset,
    isLoading: planning || saleReads.isLoading,
    quotePending: resolved.quotePending,
    quoteUnavailable: resolved.quoteUnavailable,
  };
}
