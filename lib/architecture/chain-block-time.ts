/**
 * Sole owner of the commercial-chain block-time invariant (#169).
 *
 * Ponder's finalized-block search stays near the head only when the block time
 * it assumes is at most the chain's real block time. The assumed value is the
 * installed viem chain `blockTime` Ponder matches by id; a missing or
 * non-positive value uses Ponder's 1 s default. The measured value comes from
 * the timestamps of two blocks a stated distance apart, read at run time.
 *
 * Timestamps are integer seconds, so the check refuses only when the assumed
 * millisecond value exceeds the largest mean consistent with those timestamps.
 */

import * as viemChains from "viem/chains";

import { commercialEip155Ids } from "@/lib/web3/commercial-active";
import { PRODUCTION_ERPC_UPSTREAM_TABLE } from "@/lib/architecture/erpc-upstream-config";

/** Distance, in blocks, between the two timestamp samples. Not a block time. */
export const CHAIN_BLOCK_TIME_SAMPLE_DISTANCE = 10_000;

/** Ponder `0.18.2` default when viem omits `blockTime` (`finality.js`). */
export const PONDER_DEFAULT_BLOCK_TIME_MS = 1_000;

export const CHAIN_BLOCK_TIME_RPC_TIMEOUT_MS = 10_000;

export type ChainBlockTimeVerdict =
  | "ok"
  | "exceeds"
  | "unmeasured"
  | "rate_limited";

export type ChainBlockTimeRefusal =
  | "block_time_exceeds_chain"
  | "block_time_unmeasured";

export type ChainBlockTimeResult = {
  chainId: number;
  verdict: ChainBlockTimeVerdict;
  assumedMs: number;
  measuredUpperMs?: number;
};

type JsonRpcBody = {
  result?: unknown;
  error?: { message?: string };
};

type ViemChainLike = {
  id: number;
  blockTime?: number;
};

function matchViemChain(chainId: number): ViemChainLike | undefined {
  return (Object.values(viemChains) as ViemChainLike[]).find(
    (chain) => chain.id === chainId,
  );
}

/**
 * Block time Ponder uses for `chainId`: viem `blockTime` when present and
 * positive, otherwise Ponder's 1 s assumption.
 */
export function assumedBlockTimeMs(
  chainId: number,
  overrideMs?: number,
): number {
  if (overrideMs !== undefined) return overrideMs;
  const blockTime = matchViemChain(chainId)?.blockTime;
  if (blockTime === undefined || blockTime <= 0) {
    return PONDER_DEFAULT_BLOCK_TIME_MS;
  }
  return blockTime;
}

/**
 * Largest mean block time, in milliseconds, consistent with two integer-second
 * timestamps `distance` blocks apart.
 */
export function measuredBlockTimeUpperMs(
  earlierTs: number,
  laterTs: number,
  distance: number = CHAIN_BLOCK_TIME_SAMPLE_DISTANCE,
): number {
  return ((laterTs - earlierTs + 1) * 1000) / distance;
}

export function blockTimeExceedsMeasured(
  assumedMs: number,
  earlierTs: number,
  laterTs: number,
  distance: number = CHAIN_BLOCK_TIME_SAMPLE_DISTANCE,
): boolean {
  return assumedMs > measuredBlockTimeUpperMs(earlierTs, laterTs, distance);
}

export function chainBlockTimeRefusal(
  verdict: ChainBlockTimeVerdict,
): ChainBlockTimeRefusal | undefined {
  switch (verdict) {
    case "ok":
    case "rate_limited":
      return undefined;
    case "exceeds":
      return "block_time_exceeds_chain";
    case "unmeasured":
      return "block_time_unmeasured";
    default: {
      const _exhaustive: never = verdict;
      return _exhaustive;
    }
  }
}

/** First production primary endpoint for `chainId`. */
export function productionPrimaryRpcUrl(chainId: number): string {
  const row = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.find(
    (entry) => entry.chainId === chainId && entry.role === "primary",
  );
  if (row == null) {
    throw new Error(
      `productionPrimaryRpcUrl: no primary row for chain ${chainId}`,
    );
  }
  return row.endpoint;
}

function parseHexQuantity(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 16);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function toHexBlock(blockNumber: number): string {
  return `0x${blockNumber.toString(16)}`;
}

async function jsonRpc(
  fetchFn: typeof fetch,
  url: string,
  method: string,
  params: unknown[],
  timeoutMs: number,
): Promise<{ httpStatus: number; body: JsonRpcBody }> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body: JsonRpcBody;
  try {
    body = JSON.parse(text) as JsonRpcBody;
  } catch {
    body = { error: { message: `non_json_body status=${res.status}` } };
  }
  return { httpStatus: res.status, body };
}

function isRateLimited(httpStatus: number, body: JsonRpcBody): boolean {
  if (httpStatus === 429) return true;
  const message = body.error?.message?.toLowerCase() ?? "";
  return message.includes("rate limit") || message.includes("too many requests");
}

async function readBlock(
  fetchFn: typeof fetch,
  url: string,
  tag: "latest" | number,
  timeoutMs: number,
): Promise<
  | { kind: "ok"; number: number; timestamp: number }
  | { kind: "rate_limited" }
  | { kind: "unmeasured" }
> {
  const blockTag = tag === "latest" ? "latest" : toHexBlock(tag);
  let response: { httpStatus: number; body: JsonRpcBody };
  try {
    response = await jsonRpc(
      fetchFn,
      url,
      "eth_getBlockByNumber",
      [blockTag, false],
      timeoutMs,
    );
  } catch {
    return { kind: "unmeasured" };
  }
  if (isRateLimited(response.httpStatus, response.body)) {
    return { kind: "rate_limited" };
  }
  if (response.body.error || response.body.result == null) {
    return { kind: "unmeasured" };
  }
  const block = response.body.result as {
    number?: unknown;
    timestamp?: unknown;
  };
  const number = parseHexQuantity(block.number);
  const timestamp = parseHexQuantity(block.timestamp);
  if (number === undefined || timestamp === undefined) {
    return { kind: "unmeasured" };
  }
  return { kind: "ok", number, timestamp };
}

export type CheckChainBlockTimeDeps = {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Planted-control override of the assumed viem / Ponder block time. */
  assumedMs?: number;
};

/**
 * Compare the assumed block time for `chainId` with the chain at `rpcUrl`.
 * `rpcUrl` is eRPC in the deploy preflight and a production primary in the
 * canary. Absence is named; no timestamp is invented.
 */
export async function checkChainBlockTime(
  chainId: number,
  rpcUrl: string,
  deps?: CheckChainBlockTimeDeps,
): Promise<ChainBlockTimeResult> {
  const assumedMs = assumedBlockTimeMs(chainId, deps?.assumedMs);
  const fetchFn = deps?.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = deps?.timeoutMs ?? CHAIN_BLOCK_TIME_RPC_TIMEOUT_MS;

  const latest = await readBlock(fetchFn, rpcUrl, "latest", timeoutMs);
  if (latest.kind !== "ok") {
    return { chainId, verdict: latest.kind, assumedMs };
  }
  if (latest.number < CHAIN_BLOCK_TIME_SAMPLE_DISTANCE) {
    return { chainId, verdict: "unmeasured", assumedMs };
  }

  const earlierNumber = latest.number - CHAIN_BLOCK_TIME_SAMPLE_DISTANCE;
  const earlier = await readBlock(fetchFn, rpcUrl, earlierNumber, timeoutMs);
  if (earlier.kind !== "ok") {
    return { chainId, verdict: earlier.kind, assumedMs };
  }
  if (earlier.number !== earlierNumber) {
    return { chainId, verdict: "unmeasured", assumedMs };
  }
  if (latest.timestamp <= earlier.timestamp) {
    return { chainId, verdict: "unmeasured", assumedMs };
  }

  const measuredUpperMs = measuredBlockTimeUpperMs(
    earlier.timestamp,
    latest.timestamp,
  );
  if (blockTimeExceedsMeasured(assumedMs, earlier.timestamp, latest.timestamp)) {
    return {
      chainId,
      verdict: "exceeds",
      assumedMs,
      measuredUpperMs,
    };
  }
  return { chainId, verdict: "ok", assumedMs, measuredUpperMs };
}

export async function checkCommercialChainBlockTimes(
  rpcUrl: (chainId: number) => string,
  deps?: CheckChainBlockTimeDeps,
): Promise<ChainBlockTimeResult[]> {
  const out: ChainBlockTimeResult[] = [];
  for (const chainId of commercialEip155Ids()) {
    out.push(await checkChainBlockTime(chainId, rpcUrl(chainId), deps));
  }
  return out;
}
