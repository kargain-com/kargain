/**
 * Registry view of the history archive: per commercial EVM chain, the start
 * block and the registry addresses Ponder indexes. The owners are
 * `commercialIndexFromBlock` and `commercialPonderRegistryAddresses`.
 */
import { commercialEip155Ids } from "../../lib/web3/commercial-active.ts";
import {
  commercialIndexFromBlock,
  commercialPonderRegistryAddresses,
} from "../lib/ponder-env.ts";
import type { HistoryArchiveRegistryChain } from "./manifest-check.ts";

export function historyArchiveRegistry(): HistoryArchiveRegistryChain[] {
  return commercialEip155Ids().map((chainId) => ({
    chainId,
    startBlock: commercialIndexFromBlock(chainId),
    addresses: [
      ...new Set(commercialPonderRegistryAddresses(chainId).map((a) => a.toLowerCase())),
    ].sort(),
  }));
}
