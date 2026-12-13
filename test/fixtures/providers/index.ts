/**
 * Recorded provider responses for the offline canary verdict tests.
 * Turbo and gateway answers are reused from `test/fixtures/turbo/` and
 * `test/fixtures/ar-gateway-metadata/`.
 *
 * Provenance (live, keyless, 2026-12-13):
 * - ponder-metadata-status.json — GET https://ponder.kargain.com/metadata-status
 *   (production two-field body; protocol finding until indexer deploy of the
 *   capture-health fields).
 * - ponder-metadata-status-local.json — GET /metadata-status 13 Dec 2026 from
 *   `scripts/metadata-status-local.ts` (Compose project kargain-metadata-status,
 *   Postgres pin). Planted pending URIs on 84532: fresh passport; passport past
 *   the 12 h bound; passport past 3 d retention; verifier with joined_at past
 *   retention (unaged). Body: pendingUriCount 4, lostPastRetentionCount 1,
 *   unagedPendingCount 1.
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
