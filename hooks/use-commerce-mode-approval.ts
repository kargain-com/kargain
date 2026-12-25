"use client";

/**
 * Passport approval for a commerce mode spender.
 * Components pass the mode name; the hex spender stays in this hook.
 */

import { usePassportApproval } from "@/hooks/use-passport-approval";
import {
  commerceModeEvmAddress,
  type CommerceMode,
} from "@/lib/commerce/mode";

export function useCommerceModeApproval(input: {
  mode: CommerceMode;
  chainId: number;
  tokenId: string;
  enabled?: boolean;
}) {
  const spender = commerceModeEvmAddress(input.mode, input.chainId);
  return usePassportApproval({
    chainId: input.chainId,
    tokenId: input.tokenId,
    spender,
    enabled: input.enabled,
  });
}
