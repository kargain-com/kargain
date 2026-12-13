/**
 * Recorded provider responses for the offline canary verdict tests.
 * Turbo and gateway answers are reused from `test/fixtures/turbo/` and
 * `test/fixtures/ar-gateway-metadata/`.
 *
 * Provenance (live, keyless, 2026-12-13):
 * - ponder-metadata-status.json — GET https://ponder.kargain.com/metadata-status
 * - rpc-eth-chain-id-base-sepolia.json — POST https://base-sepolia-rpc.publicnode.com eth_chainId
 * - chainlink-native-usd-base-sepolia.json — on-chain reads for namespace 84532:
 *   FixedPriceConsignment.nativeUsdFeed / nativeUsdStalenessTolerance, the feed's
 *   latestRoundData (answer, updatedAt) and the latest block timestamp.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));

function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(join(DIR, name), "utf8")) as T;
}

export const providerFixtureMetadataStatus = readJson<{
  lastPassCompletedAt: string | null;
  pendingUriCount: number;
  oldestRecoverablePendingAt: string | null;
  lostPastRetentionCount: number;
}>("ponder-metadata-status.json");

export const providerFixtureEthChainId = readJson<{
  jsonrpc: string;
  result: string;
  id: number;
}>("rpc-eth-chain-id-base-sepolia.json");

export const providerFixtureChainlinkNative = readJson<{
  namespace: string;
  feed: `0x${string}`;
  toleranceSeconds: number;
  answer: string;
  updatedAt: string;
  blockTimestamp: string;
}>("chainlink-native-usd-base-sepolia.json");
