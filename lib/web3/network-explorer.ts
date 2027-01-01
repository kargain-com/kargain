/**
 * Sole owner of commercial-network explorer URL construction (S8-1).
 * Base URL comes from the network class (`stack.explorerBaseUrl`) — never
 * invent a hub explorer or read viem `blockExplorers`.
 */

import {
  requireCommercialActive,
  walletStandardChainOf,
  type CommercialActiveStack,
} from "@/lib/web3/commercial-active";
import { normalizeProtocolAddressForVm } from "@/lib/web3/protocol-address";

/** Solana Devnet explorer links need `?cluster=devnet`; mainnet omits it. */
function explorerClusterQuery(stack: CommercialActiveStack): string {
  if (stack.vm !== "svm") return "";
  const chain = walletStandardChainOf(stack);
  if (!chain.ok) {
    throw new Error(`explorerClusterQuery: ${chain.cause}:${chain.detail}`);
  }
  return chain.chain === "solana:devnet" ? "?cluster=devnet" : "";
}

/**
 * Address page on the stack's explorer.
 * Normalizes via the stack VM.
 */
export function explorerAddressUrl(
  stack: CommercialActiveStack,
  address: string,
): string {
  const base = stack.explorerBaseUrl;
  const normalized =
    normalizeProtocolAddressForVm(stack.vm, address) ?? address;
  return `${base}/address/${normalized}${explorerClusterQuery(stack)}`;
}

/**
 * Transaction (or signature) page on the stack's explorer.
 * Refuses empty transaction id (parameter, not a stack field).
 */
export function explorerTxUrl(
  stack: CommercialActiveStack,
  txId: string,
): string {
  const base = stack.explorerBaseUrl;
  const id = txId.trim();
  if (id.length === 0) {
    throw new Error("explorerTxUrl: empty transaction id");
  }
  return `${base}/tx/${id}${explorerClusterQuery(stack)}`;
}

/**
 * Address explorer URL for a commercial EIP-155 / registry key.
 * Pure producer for chrome that holds a chain id, not a stack.
 */
export function commercialExplorerAddressUrl(
  chainId: number,
  address: string,
): string {
  return explorerAddressUrl(requireCommercialActive(chainId), address);
}
