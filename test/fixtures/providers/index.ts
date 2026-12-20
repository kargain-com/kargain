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
 *
 * Provenance (live Ponder 0.18.2, 2026-12-16, local Docker harness):
 * - ponder-ready-200.txt — GET http://127.0.0.1:42069/ready → HTTP 200 empty body
 *   after `PONDER_ENABLE_LOCAL=1 PONDER_LOCAL_ONLY=1` catch-up on Hardhat 31337
 *   (own Postgres `kargain-record-liveness-pg`).
 * - ponder-ready-503.txt — GET /ready → HTTP 503 body
 *   `Historical indexing is not complete.` with `PONDER_START_BLOCK_31337=999999999`
 *   so historical indexing never completes (same Ponder 0.18.2 binary).
 * - ponder-status-local.json — GET /status after ready 200 (localhost chain only).
 *   Commercial-chain liveness cases build `/status` observations in the test from
 *   the commercial registry; they are not presented as a production response file.
 *
 * Provenance (ADR 0022 / #140 evidence fixtures, shapes recorded 2026-12-17):
 * - erpc-eth-chain-id-84532.json — eth_chainId result 0x14a34 (84532)
 * - erpc-get-block-start-84532.json — eth_getBlockByNumber at registry start
 * - erpc-get-block-null.json — null block (head-only provider missing history)
 * - erpc-get-block-pruned-error.json — explicit prune error below floor
 * - erpc-get-logs-empty.json — empty eth_getLogs result
 * - erpc-rate-limited.json — JSON-RPC rate limit error (-32005)
 *
 * Provenance (live, keyless, 2026-12-20T17:44:00Z, #167):
 * POST with `{"jsonrpc":"2.0","id":1,...}` to the three Context endpoints.
 * - rpc-publicnode-eth-chain-id-84532.json — eth_chainId
 *   https://base-sepolia-rpc.publicnode.com
 * - rpc-publicnode-eth-block-number.json — eth_blockNumber (head 74333859)
 * - rpc-publicnode-get-block-below-floor.json — eth_getBlockByNumber(60499999)
 * - rpc-publicnode-get-logs-below-floor.json — eth_getLogs 60499999..60499999
 * - rpc-publicnode-get-block-at-floor.json — eth_getBlockByNumber(60500000)
 * - rpc-publicnode-get-block-head.json — eth_getBlockByNumber(74333859)
 * - rpc-base-org-get-block-below-floor.json — eth_getBlockByNumber(60499999)
 *   https://sepolia.base.org
 * - rpc-base-org-get-logs-below-floor.json — eth_getLogs 60499999..60499999
 * - rpc-drpc-get-block-start-84532.json — eth_getBlockByNumber(46119704)
 *   https://base-sepolia.drpc.org
 *
 * Provenance (live, keyless, 2026-12-20T18:37:49Z, #168 review):
 * POST `{"jsonrpc":"2.0","id":1,...}` to https://base-sepolia.gateway.tenderly.co
 * - rpc-tenderly-eth-chain-id-84532.json — eth_chainId
 * - rpc-tenderly-eth-block-number.json — eth_blockNumber
 * - rpc-tenderly-get-block-start-84532.json — eth_getBlockByNumber(46119704)
 * - rpc-tenderly-get-block-below-start-84532.json — eth_getBlockByNumber(46119703)
 *
 * Provenance (pinned eRPC image erpcImageRef(), ADR harness, 2026-12-18, #138):
 * - erpc-budget-exhausted.json — budget-plus-floor profile: spent protected
 *   2/min budget + head primary below floor (18 Dec shape). cause[] has
 *   ErrUpstreamRateLimitRuleExceeded and ErrUpstreamBlockUnavailable.
 * - erpc-missing-history-causes.json — missing-history-only profile: sole
 *   head-only peer below start → ErrUpstreamBlockUnavailable only.
 * - erpc-upstream-unreachable.json — design profile after stopping history
 *   mocks: transport failures + one below-floor peer → unreachable (not
 *   history_pruned). All three: error.data BaseError cause tree; no data.causes.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));

function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(join(DIR, name), "utf8")) as T;
}

function readText(name: string): string {
  return readFileSync(join(DIR, name), "utf8");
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

/** Recorded GET /ready HTTP 200 body (empty). */
export const providerFixturePonderReady200 = readText("ponder-ready-200.txt");

/** Recorded GET /ready HTTP 503 body. */
export const providerFixturePonderReady503 = readText("ponder-ready-503.txt");

/** Recorded GET /status from local-only Ponder (localhost chain). */
export const providerFixturePonderStatusLocal = readJson<
  Record<
    string,
    { id: number; block: { number: number; timestamp: number } }
  >
>("ponder-status-local.json");

/** ADR 0022: recorded eth_chainId for Base Sepolia (84532). */
export const providerFixtureErpcEthChainId84532 = readJson<{
  jsonrpc: string;
  result: string;
  id: number;
}>("erpc-eth-chain-id-84532.json");

/** ADR 0022: recorded eth_getBlockByNumber at the registry start block. */
export const providerFixtureErpcGetBlockStart84532 = readJson<{
  jsonrpc: string;
  result: Record<string, unknown>;
  id: number;
}>("erpc-get-block-start-84532.json");

/** ADR 0022: null block — head-only provider missing history. */
export const providerFixtureErpcGetBlockNull = readJson<{
  jsonrpc: string;
  result: null;
  id: number;
}>("erpc-get-block-null.json");

/** ADR 0022: explicit prune error below a head-only floor. */
export const providerFixtureErpcGetBlockPrunedError = readJson<{
  jsonrpc: string;
  id: number;
  error: { code: number; message: string };
}>("erpc-get-block-pruned-error.json");

/** ADR 0022: empty eth_getLogs. */
export const providerFixtureErpcGetLogsEmpty = readJson<{
  jsonrpc: string;
  result: unknown[];
  id: number;
}>("erpc-get-logs-empty.json");

/** ADR 0022: rate-limited JSON-RPC error. */
export const providerFixtureErpcRateLimited = readJson<{
  jsonrpc: string;
  id: number;
  error: { code: number; message: string };
}>("erpc-rate-limited.json");

type ErpcWireError = {
  jsonrpc: string;
  id: number;
  error: {
    code: number;
    message: string;
    data: Record<string, unknown>;
  };
};

/** #138: 18 Dec — spent protected budget + primary below floor. */
export const providerFixtureErpcBudgetExhausted =
  readJson<ErpcWireError>("erpc-budget-exhausted.json");

/** #138: every asked upstream answered missing / below-floor only. */
export const providerFixtureErpcMissingHistoryCauses =
  readJson<ErpcWireError>("erpc-missing-history-causes.json");

/** #138: history-capable upstream transport failure (may mix below-floor). */
export const providerFixtureErpcUpstreamUnreachable =
  readJson<ErpcWireError>("erpc-upstream-unreachable.json");

type JsonRpcOk<T> = { jsonrpc: string; result: T; id: number };
type JsonRpcErr = {
  jsonrpc: string;
  id: number;
  error: { code: number; message: string };
};

/** #167 2026-12-20: publicnode eth_chainId. */
export const providerFixturePublicnodeEthChainId84532 = readJson<
  JsonRpcOk<string>
>("rpc-publicnode-eth-chain-id-84532.json");

/** #167 2026-12-20: publicnode eth_blockNumber at recording time. */
export const providerFixturePublicnodeEthBlockNumber = readJson<
  JsonRpcOk<string>
>("rpc-publicnode-eth-block-number.json");

/** #167 2026-12-20: publicnode eth_getBlockByNumber below its floor. */
export const providerFixturePublicnodeGetBlockBelowFloor = readJson<JsonRpcErr>(
  "rpc-publicnode-get-block-below-floor.json",
);

/** #167 2026-12-20: publicnode eth_getLogs below its floor. */
export const providerFixturePublicnodeGetLogsBelowFloor = readJson<JsonRpcErr>(
  "rpc-publicnode-get-logs-below-floor.json",
);

/** #167 2026-12-20: publicnode eth_getBlockByNumber at its floor. */
export const providerFixturePublicnodeGetBlockAtFloor = readJson<
  JsonRpcOk<Record<string, unknown>>
>("rpc-publicnode-get-block-at-floor.json");

/** #167 2026-12-20: publicnode eth_getBlockByNumber at the recorded head. */
export const providerFixturePublicnodeGetBlockHead = readJson<
  JsonRpcOk<Record<string, unknown>>
>("rpc-publicnode-get-block-head.json");

/** #167 2026-12-20: sepolia.base.org eth_getBlockByNumber below its floor. */
export const providerFixtureBaseOrgGetBlockBelowFloor = readJson<JsonRpcErr>(
  "rpc-base-org-get-block-below-floor.json",
);

/** #167 2026-12-20: sepolia.base.org eth_getLogs below its floor. */
export const providerFixtureBaseOrgGetLogsBelowFloor = readJson<
  JsonRpcOk<unknown[]>
>("rpc-base-org-get-logs-below-floor.json");

/** #167 2026-12-20: base-sepolia.drpc.org eth_getBlockByNumber at the start block. */
export const providerFixtureDrpcGetBlockStart84532 = readJson<{
  jsonrpc: string;
  result: null;
  id: number;
}>("rpc-drpc-get-block-start-84532.json");

/** #168 2026-12-20: Tenderly gateway eth_chainId. */
export const providerFixtureTenderlyEthChainId84532 = readJson<
  JsonRpcOk<string>
>("rpc-tenderly-eth-chain-id-84532.json");

/** #168 2026-12-20: Tenderly gateway eth_blockNumber at recording time. */
export const providerFixtureTenderlyEthBlockNumber = readJson<
  JsonRpcOk<string>
>("rpc-tenderly-eth-block-number.json");

/** #168 2026-12-20: Tenderly serves the registry start block. */
export const providerFixtureTenderlyGetBlockStart84532 = readJson<
  JsonRpcOk<Record<string, unknown>>
>("rpc-tenderly-get-block-start-84532.json");

/** #168 2026-12-20: Tenderly serves one block below the registry start (archive). */
export const providerFixtureTenderlyGetBlockBelowStart84532 = readJson<
  JsonRpcOk<Record<string, unknown>>
>("rpc-tenderly-get-block-below-start-84532.json");
