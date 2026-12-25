"use client";

/**
 * Session-free `recallCooldown` for one commerce mode.
 * Returns the cooldown in seconds, never a mode address.
 */

import { useReadContract } from "wagmi";

import {
  commerceModeAbi,
  commerceModeEvmAddress,
  type CommerceMode,
} from "@/lib/commerce/mode";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";

export function useRecallCooldown(input: {
  mode: CommerceMode;
  chainId: number;
  enabled?: boolean;
}): { cooldownSec: number | null } {
  const { mode, chainId, enabled = true } = input;
  const market = commerceModeEvmAddress(mode, chainId);
  const wagmi = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmi);
  const { data: cooldownRaw } = useReadContract({
    address: market,
    abi: commerceModeAbi(mode),
    functionName: "recallCooldown",
    chainId: wc,
    query: { enabled: Boolean(enabled && market && wc != null), staleTime: 300_000 },
  });
  const cooldownSec =
    typeof cooldownRaw === "bigint"
      ? Number(cooldownRaw)
      : typeof cooldownRaw === "number"
        ? cooldownRaw
        : null;
  return { cooldownSec };
}
