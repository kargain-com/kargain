/**
 * Recorded provider responses for the offline canary verdict tests.
 * Turbo and gateway answers are reused from `test/fixtures/turbo/` and
 * `test/fixtures/ar-gateway-metadata/`.
 *
 * Provenance (live, keyless, 2026-12-13):
 * - ponder-metadata-status.json — GET https://ponder.kargain.com/metadata-status
 *   (production two-field body; protocol finding until indexer deploy of the
 *   capture-health fields).
 * - ponder-metadata-status-local.json — GET /metadata-status from `pnpm test:e2e`
 *   13 Dec 2026 (Docker Postgres + real Ponder). One well-formed `ar://` passport
 *   on 31337 (no storage row → unaged). Body: pendingUriCount 1,
 *   unagedPendingCount 1, oldestRecoverablePendingAt null, lastPassCompletedAt
 *   null. Same run: listPendingUris becameCurrentAtSec = mint block time.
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
}>("ponder-metadata-status.json");

export const providerFixtureMetadataStatusLocal = readJson<{
  lastPassCompletedAt: string | null;
  pendingUriCount: number;
  oldestRecoverablePendingAt: string | null;
  lostPastRetentionCount: number;
  unagedPendingCount: number;
}>("ponder-metadata-status-local.json");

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
