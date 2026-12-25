"use client";

/**
 * Session-free fixed-price settlement note for one lot.
 * Returns the decoded note, never a mode address.
 */

import { useReadContract } from "wagmi";

import { commerceModeEvmAddress } from "@/lib/commerce/mode";
import { FixedPriceConsignmentAbi } from "@/lib/contracts/abis.generated";
import { decodeSettlementNote } from "@/lib/marketplace/settlement-note";
import { evmWagmiChain } from "@/lib/web3/supported-chains";
import { wagmiWriteUnionId } from "@/lib/web3/evm-wagmi-chrome";

export function useFixedPriceSettlementNote(input: {
  chainId: number;
  tokenId: string;
  enabled?: boolean;
}): { note: string } {
  const { chainId, tokenId, enabled = true } = input;
  const market = commerceModeEvmAddress("fixedPrice", chainId);
  const wagmi = evmWagmiChain(chainId);
  const wc = wagmiWriteUnionId(wagmi);
  const { data } = useReadContract({
    address: market,
    abi: FixedPriceConsignmentAbi,
    functionName: "settlementNotes",
    args: [BigInt(tokenId)],
    chainId: wc,
    query: { enabled: Boolean(enabled && market && wc != null) },
  });
  return { note: decodeSettlementNote(data).trim() };
}
