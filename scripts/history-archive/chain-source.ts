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
 * of its share before and after the scan, and the node that answered the
 * window also serves the window's last block, in the same JSON-RPC batch.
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

type RpcRequest = { method: string; params: unknown[] };

async function rpcExchange(
  source: ChainSource,
  requests: readonly RpcRequest[],
  deps: SourceDeps,
): Promise<unknown[]> {
  const label = requests.map((r) => r.method).join("+");
  const payload =
    requests.length === 1
      ? { jsonrpc: "2.0", id: 1, method: requests[0]!.method, params: requests[0]!.params }
      : requests.map((r, i) => ({ jsonrpc: "2.0", id: i + 1, method: r.method, params: r.params }));
  for (let attempt = 0; ; attempt += 1) {
    const res = await deps.fetch(source.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(RPC_REQUEST_TIMEOUT_MS),
    });
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    const items: RpcBody[] | null = Array.isArray(parsed)
      ? (parsed as RpcBody[])
      : parsed !== null && typeof parsed === "object"
        ? [parsed as RpcBody]
        : null;
    const limited =
      isRateLimited(res.status, items?.[0] ?? null) ||
      (items ?? []).some((item) => isRateLimited(res.status, item));
    if (limited) {
      const wait = RATE_LIMIT_RETRY_DELAYS_MS[attempt];
      if (wait === undefined) {
        throw new SourceRefusedError(
          source.label,
          `${label} still rate limited or timed out after ${RATE_LIMIT_RETRY_DELAYS_MS.length} retries`,
        );
      }
      await deps.delay(wait);
      continue;
    }
    if (!res.ok || items === null) {
      throw new SourceRefusedError(source.label, `${label} answered HTTP ${res.status}`);
    }
    if (requests.length > 1 && !Array.isArray(parsed)) {
      throw new SourceRefusedError(source.label, `${label} did not answer a batch`);
    }
    if (items.length !== requests.length) {
      throw new SourceRefusedError(source.label, `${label} answered ${items.length} results, expected ${requests.length}`);
    }
    const byId = new Map<number, RpcBody>();
    for (const item of items) {
      const id = requests.length === 1 ? 1 : (item as RpcBody & { id?: unknown }).id;
      if (typeof id !== "number" || byId.has(id)) {
        throw new SourceRefusedError(source.label, `${label} answered a result without its request id`);
      }
      byId.set(id, item);
    }
    return requests.map((request, i) => {
      const item = byId.get(i + 1);
      if (!item) {
        throw new SourceRefusedError(source.label, `${label} answered no result for ${request.method}`);
      }
      if (item.error) {
        throw new SourceRefusedError(source.label, `${request.method}: ${item.error.message ?? "error"}`);
      }
      return item.result;
    });
  }
}

export async function rpcCall(
  source: ChainSource,
  method: string,
  params: unknown[],
  deps: SourceDeps = defaultSourceDeps,
): Promise<unknown> {
  const [result] = await rpcExchange(source, [{ method, params }], deps);
  return result;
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

/**
 * A source may scan only when one batch is answered from one node: the logs
 * of `block` and that block's header, asked together, both served. A source
 * that splits the batch, or whose logs call does not hold a block its header
 * call serves, is refused.
 */
export async function assertBatchFromOneNode(
  source: ChainSource,
  address: string,
  block: number,
  deps: SourceDeps = defaultSourceDeps,
): Promise<void> {
  const [logs, header] = await rpcExchange(
    source,
    [
      {
        method: "eth_getLogs",
        params: [{ address: [address], fromBlock: toQuantity(block), toBlock: toQuantity(block) }],
      },
      { method: "eth_getBlockByNumber", params: [toQuantity(block), false] },
    ],
    deps,
  );
  const end = header as RpcBlock | null;
  if (!Array.isArray(logs) || !end || parseQuantity(end.number) !== block || typeof end.hash !== "string") {
    throw new SourceRefusedError(source.label, `batch of block ${block} was not answered from one node`);
  }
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
    const [result, header] = await rpcExchange(
      source,
      [
        {
          method: "eth_getLogs",
          params: [{ address: [...addresses], fromBlock: toQuantity(a), toBlock: toQuantity(b) }],
        },
        { method: "eth_getBlockByNumber", params: [toQuantity(b), false] },
      ],
      deps,
    );
    ranges += 1;
    const end = header as RpcBlock | null;
    if (!end || parseQuantity(end.number) !== b || typeof end.hash !== "string") {
      throw new SourceRefusedError(source.label, `eth_getLogs ${a}–${b}: block ${b} was not served with the window`);
    }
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
