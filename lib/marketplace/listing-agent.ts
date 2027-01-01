import { getAddress, zeroAddress } from "viem";

import { SVM_NATIVE_SETTLEMENT_ASSET } from "@/lib/commerce/listing-settlement-display";

/**
 * True when the lot names an agent. Native / zero means a direct lot on
 * either VM. A base58 agent is an agent; it is not treated as absent.
 */
export function hasListingAgent(agent: string | undefined | null): boolean {
  if (!agent?.trim()) return false;
  const raw = agent.trim();
  if (raw === SVM_NATIVE_SETTLEMENT_ASSET) return false;
  try {
    return getAddress(raw) !== zeroAddress;
  } catch {
    return true;
  }
}

export function parseReturnRequestedAt(
  value: string | number | bigint | undefined | null,
): bigint {
  if (value == null || value === "" || value === "0") return 0n;
  try {
    const parsed = BigInt(value);
    return parsed > 0n ? parsed : 0n;
  } catch {
    return 0n;
  }
}

export function effectiveReturnRequestedAt(
  ponderAt: bigint,
  chainAt: bigint | undefined,
): bigint {
  if (chainAt != null && chainAt > ponderAt) return chainAt;
  return ponderAt;
}
