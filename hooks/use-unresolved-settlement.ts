"use client";

/**
 * Session-free ascending unresolved-settlement readout for one lot.
 * Returns hold facts, never a mode address.
 */

import { useReadContract } from "wagmi";

import { commerceModeEvmAddress } from "@/lib/commerce/mode";
import { AscendingConsignmentAbi } from "@/lib/contracts/abis.generated";
import { evmWagmiChain } from "@/lib/web3/supported-chains";

export function useUnresolvedSettlement(input: {
  chainId: number;
  tokenId: string;
  enabled?: boolean;
}): {
  settlementPending: boolean;
  releaseAt: bigint;
} {
  const { chainId, tokenId, enabled = true } = input;
  const mode = commerceModeEvmAddress("ascending", chainId);
  const wagmi = evmWagmiChain(chainId);
  const wc = wagmi.ok ? wagmi.chainId : undefined;
  const readsEnabled = Boolean(enabled && mode && tokenId && wc != null);

  const { data: unresolvedSettlement } = useReadContract({
    address: mode,
    abi: AscendingConsignmentAbi,
    functionName: "hasUnresolvedSettlement",
    args: [BigInt(tokenId)],
    chainId: wc,
    query: { enabled: readsEnabled },
  });

  const { data: protectionEndsAt } = useReadContract({
    address: mode,
    abi: AscendingConsignmentAbi,
    functionName: "holdProtectionEndsAt",
    args: [BigInt(tokenId)],
    chainId: wc,
    query: { enabled: Boolean(readsEnabled && unresolvedSettlement === true) },
  });

  return {
    settlementPending: unresolvedSettlement === true,
    releaseAt: typeof protectionEndsAt === "bigint" ? protectionEndsAt : 0n,
  };
}
