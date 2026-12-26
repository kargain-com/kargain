"use client";

/**
 * Session-free `platformFeeBps` for one commerce mode.
 * Returns the fee, never a mode address.
 */

import { useReadContract } from "wagmi";

import {
  commerceModeAbi,
  commerceModeEvmAddress,
  type CommerceMode,
} from "@/lib/commerce/mode";
import { evmWagmiChain } from "@/lib/web3/supported-chains";

export function useCommercePlatformFee(input: {
  mode: CommerceMode;
  chainId: number;
  enabled?: boolean;
}): { platformFeeBps: bigint | undefined } {
  const { mode, chainId, enabled = true } = input;
  const market = commerceModeEvmAddress(mode, chainId);
  const wagmi = evmWagmiChain(chainId);
  const wc = wagmi.ok ? wagmi.chainId : undefined;
  const { data } = useReadContract({
    address: market,
    abi: commerceModeAbi(mode),
    functionName: "platformFeeBps",
    chainId: wc,
    query: { enabled: Boolean(enabled && market && wc != null) },
  });
  return {
    platformFeeBps: typeof data === "bigint" ? data : undefined,
  };
}
