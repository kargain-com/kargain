"use client";

/**
 * EVM hex view for session-free commerce reads. Not a presence gate —
 * {@link resolveCommerceMode} owns presence. Components must not import
 * {@link commerceModeEvmAddress}.
 */

import {
  commerceModeEvmAddress,
  type CommerceMode,
} from "@/lib/commerce/mode";
import type { CommercialRegistry } from "@/lib/web3/commercial-active";

export function useCommerceModeEvmReadAddress(
  mode: CommerceMode,
  namespace: number | null | undefined,
  registry?: CommercialRegistry,
): `0x${string}` | undefined {
  return commerceModeEvmAddress(mode, namespace, registry);
}
