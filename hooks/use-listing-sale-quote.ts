"use client";

/**
 * Session-free fixed-price sale quote and settlement asset for one lot.
 * Returns quote data, never a mode address.
 */

import { useMemo } from "react";

import { commerceModeEvmAddress } from "@/lib/commerce/mode";
import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";
import { useKeyedReadContracts } from "@/lib/web3/keyed-multicall";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";

export function useListingSaleQuote(input: {
  chainId: number;
  tokenId: string;
  enabled?: boolean;
}): {
  quote: bigint | undefined;
  asset: `0x${string}` | undefined;
  isLoading: boolean;
  quotePending: boolean;
  quoteUnavailable: boolean;
} {
  const { chainId, tokenId, enabled = true } = input;
  const market = commerceModeEvmAddress("fixedPrice", chainId);
  const wagmi = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmi);
  const tid = useMemo(() => {
    try {
      return BigInt(tokenId);
    } catch {
      return 0n;
    }
  }, [tokenId]);

  const readsEnabled = Boolean(enabled && market && tokenId && wc != null);
  const saleReads = useKeyedReadContracts({
    contracts:
      readsEnabled && market && wc != null
        ? [
            {
              key: "quoteBuy" as const,
              address: market,
              abi: FixedPriceConsignmentAbi,
              functionName: "quoteBuy",
              args: [tid],
              chainId: wc,
            },
            {
              key: "consignmentAssetOf" as const,
              address: market,
              abi: FixedPriceConsignmentAbi,
              functionName: "consignmentAssetOf",
              args: [tid],
              chainId: wc,
            },
          ]
        : [],
  });

  const quoteEntry = saleReads.entry("quoteBuy");
  const assetEntry = saleReads.entry("consignmentAssetOf");
  const quote =
    quoteEntry?.status === "success" && quoteEntry.result != null
      ? (quoteEntry.result as bigint)
      : undefined;
  const asset =
    assetEntry?.status === "success"
      ? (assetEntry.result as `0x${string}`)
      : undefined;
  const quotePending = quoteEntry?.status === "pending";
  const quoteUnavailable =
    quoteEntry?.status === "refused" ||
    (!quotePending && !saleReads.isLoading && quote == null);

  return {
    quote,
    asset,
    isLoading: saleReads.isLoading,
    quotePending,
    quoteUnavailable,
  };
}
