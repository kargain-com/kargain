/**
 * Read-only JSON-RPC source of the history archive build. One source serves
 * one share of a range: a production primary at or above its measured floor,
 * or the seed endpoint given on the command line below that floor.
 *
 * A rate limit, or a free-plan timeout (HTTP 408, ADR 0023 measurement: retried,
 * never read as a prune), is retried at most
 * {@link RATE_LIMIT_RETRY_DELAYS_MS}.length times with those delays, then the
 * run fails. Any other error fails at once.
 * An empty log array counts only when the same source serves the lowest block
 * of its share before and after the scan.
 */
import {
  erpcRowGetLogsThreshold,
  type ErpcUpstreamRow,
} from "../../lib/architecture/erpc-upstream-config.ts";
import { commercialErpcGetLogsMaxAllowedRange } from "../../lib/architecture/erpc-writer-transport.ts";
import type { RpcBlock, RpcLog } from "./segment-format.ts";
import { parseQuantity, toQuantity } from "./segment-format.ts";

export const RATE_LIMIT_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000];
export const RPC_REQUEST_TIMEOUT_MS = 30_000;

export class SourceRefusedError extends Error {
  constructor(label: string, detail: string) {
    super(`history archive source ${label} refused: ${detail}`);
    this.name = "SourceRefusedError";
  }
}

export type ChainSource = {
  label: string;
  url: string;
  /** Lowest block this source is used for. */
  floor: number;
};

/**
 * Widest `eth_getLogs` range the build sends to a production row: its split
 * threshold from the production table (what the endpoint accepts), never
 * wider than the writer range of its chain.
 */
export function productionRowScanRange(row: ErpcUpstreamRow): number {
  return Math.min(commercialErpcGetLogsMaxAllowedRange(row.chainId), erpcRowGetLogsThreshold(row));
}

export type SourceDeps = {
  fetch: typeof globalThis.fetch;
  delay: (ms: number) => Promise<void>;
};

export const defaultSourceDeps: SourceDeps = {
  fetch: globalThis.fetch.bind(globalThis),
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

type RpcBody = { result?: unknown; error?: { code?: number; message?: string } };

function isRateLimited(status: number, body: RpcBody | null): boolean {
  if (status === 429 || status === 408) return true;
  const err = body?.error;
  if (!err) return false;
  return err.code === -32005 || /rate limit|too many requests/i.test(err.message ?? "");
}

export async function rpcCall(
  source: ChainSource,
  method: string,
  params: unknown[],
  deps: SourceDeps = defaultSourceDeps,
): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    const res = await deps.fetch(source.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(RPC_REQUEST_TIMEOUT_MS),
    });
    let body: RpcBody | null = null;
    try {
      body = (await res.json()) as RpcBody;
    } catch {
      body = null;
    }
    if (isRateLimited(res.status, body)) {
      const wait = RATE_LIMIT_RETRY_DELAYS_MS[attempt];
      if (wait === undefined) {
        throw new SourceRefusedError(
          source.label,
          `${method} still rate limited or timed out after ${RATE_LIMIT_RETRY_DELAYS_MS.length} retries`,
        );
      }
      await deps.delay(wait);
      continue;
    }
    if (!res.ok || body === null) {
      throw new SourceRefusedError(source.label, `${method} answered HTTP ${res.status}`);
    }
    if (body.error) {
      throw new SourceRefusedError(source.label, `${method}: ${body.error.message ?? "error"}`);
    }
    return body.result;
  }
}

/** Numbered block; full when `full`. `null`, a wrong number, or an error refuses. */
export async function readBlock(
  source: ChainSource,
  n: number,
  full: boolean,
  deps: SourceDeps = defaultSourceDeps,
): Promise<RpcBlock> {
  const result = (await rpcCall(source, "eth_getBlockByNumber", [toQuantity(n), full], deps)) as
    | RpcBlock
    | null;
  if (!result || parseQuantity(result.number) !== n || typeof result.hash !== "string") {
    throw new SourceRefusedError(source.label, `block ${n} was not served`);
  }
  return result;
}

export async function readTagNumber(
  source: ChainSource,
  tag: "finalized" | "latest",
  deps: SourceDeps = defaultSourceDeps,
): Promise<number> {
  const result = (await rpcCall(source, "eth_getBlockByNumber", [tag, false], deps)) as
    | { number?: unknown }
    | null;
  const n = parseQuantity(result?.number);
  if (n === null) throw new SourceRefusedError(source.label, `${tag} block was not served`);
  return n;
}

export async function readChainId(
  source: ChainSource,
  deps: SourceDeps = defaultSourceDeps,
): Promise<number> {
  const n = parseQuantity(await rpcCall(source, "eth_chainId", [], deps));
  if (n === null) throw new SourceRefusedError(source.label, "eth_chainId was not served");
  return n;
}

export type ShareScan = { logs: RpcLog[]; ranges: number };

/**
 * Every log of `addresses` in `from`–`to`, in windows of `range` blocks. The
 * lowest block of the share must be served before and after the scan.
 */
export async function scanShare(
  source: ChainSource,
  addresses: readonly string[],
  from: number,
  to: number,
  range: number,
  deps: SourceDeps = defaultSourceDeps,
): Promise<ShareScan> {
  await readBlock(source, from, false, deps);
  const wanted = new Set(addresses);
  const logs: RpcLog[] = [];
  let ranges = 0;
  for (let a = from; a <= to; a += range) {
    const b = Math.min(a + range - 1, to);
    const result = await rpcCall(
      source,
      "eth_getLogs",
      [{ address: [...addresses], fromBlock: toQuantity(a), toBlock: toQuantity(b) }],
      deps,
    );
    ranges += 1;
    if (!Array.isArray(result)) {
      throw new SourceRefusedError(source.label, `eth_getLogs ${a}–${b} did not answer an array`);
    }
    for (const log of result as RpcLog[]) {
      const n = parseQuantity(log.blockNumber);
      if (n === null || n < a || n > b || !wanted.has(String(log.address).toLowerCase())) {
        throw new SourceRefusedError(source.label, `eth_getLogs ${a}–${b} answered a log outside the request`);
      }
      if (log.removed === true) {
        throw new SourceRefusedError(source.label, `eth_getLogs ${a}–${b} answered a removed log`);
      }
      logs.push(log);
    }
  }
  await readBlock(source, from, false, deps);
  return { logs, ranges };
}
