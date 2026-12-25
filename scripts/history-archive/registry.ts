/**
 * Registry view of the history archive: per commercial EVM chain, each address
 * Ponder indexes and the block it starts from. The owner is
 * `commercialPonderRegistryContracts`.
 */
import { commercialEip155Ids } from "../../lib/web3/commercial-active.ts";
import { commercialPonderRegistryContracts } from "../lib/ponder-env.ts";
import type { HistoryArchiveRegistryChain } from "./manifest-check.ts";

export function historyArchiveRegistry(): HistoryArchiveRegistryChain[] {
  return commercialEip155Ids().map((chainId) => {
    const byAddress = new Map<string, number>();
    for (const contract of commercialPonderRegistryContracts(chainId)) {
      const address = contract.address.toLowerCase();
      const prior = byAddress.get(address);
      if (prior !== undefined && prior !== contract.startBlock) {
        throw new Error(`chain ${chainId}: address ${address} has two start blocks`);
      }
      byAddress.set(address, contract.startBlock);
    }
    return {
      chainId,
      addresses: [...byAddress.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([address, startBlock]) => ({ address, startBlock })),
    };
  });
}
