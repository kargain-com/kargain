/**
 * Registry view of the history archive: per commercial EVM chain, the chain
 * start, each address Ponder indexes, and the block that address starts from.
 * The address set is `commercialPonderRegistryAddresses`. The start is the same
 * rule Ponder uses: the contract's registry block, else the chain start. This
 * file stays outside the Ponder closures, so reading those starts does not
 * change an identity.
 */
import { commercialEip155Ids } from "../../lib/web3/commercial-active.ts";
import { commercialIndexFromBlock, commercialPonderRegistryAddresses } from "../lib/ponder-env.ts";
import { resolveCommercialStack } from "../lib/resolve-sepolia-stack.ts";
import type { ContractBlockKey } from "../lib/ponder-env.ts";
import type { HistoryArchiveRegistryChain } from "./manifest-check.ts";

const CONTRACT_KEYS: readonly ContractBlockKey[] = [
  "karPassport",
  "karProPass",
  "karProStaking",
  "bridgeGateway",
  "fixedPriceConsignment",
  "ascendingConsignment",
];

export function historyArchiveRegistry(): HistoryArchiveRegistryChain[] {
  return commercialEip155Ids().map((chainId) => {
    const stack = resolveCommercialStack(chainId);
    const startOf = new Map<string, number>();
    const addresses: Partial<Record<ContractBlockKey, string>> = {
      karPassport: stack.karPassport,
      karProPass: stack.karProPass,
      karProStaking: stack.karProStaking,
      bridgeGateway: stack.bridgeGateway,
      fixedPriceConsignment: stack.fixedPriceConsignment,
      ascendingConsignment: stack.ascendingConsignment,
    };
    for (const key of CONTRACT_KEYS) {
      const address = addresses[key];
      if (!address) continue;
      startOf.set(address.toLowerCase(), stack.blocks[key] ?? stack.indexFromBlock);
    }
    const byAddress = new Map<string, number>();
    for (const raw of commercialPonderRegistryAddresses(chainId)) {
      const address = raw.toLowerCase();
      const startBlock = startOf.get(address);
      if (startBlock === undefined) {
        throw new Error(`chain ${chainId}: registry address ${address} has no start block`);
      }
      byAddress.set(address, startBlock);
    }
    return {
      chainId,
      indexFromBlock: commercialIndexFromBlock(chainId),
      addresses: [...byAddress.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([address, startBlock]) => ({ address, startBlock })),
    };
  });
}
