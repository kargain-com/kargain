/**
 * Read-only JSON-RPC source of the history archive build. One source serves
 * one share of a range: a production primary at or above its measured floor,
 * or the seed endpoint given on the command line below that floor.
 *
 * A rate limit, a free-plan timeout (HTTP 408), a network error, or a request
 * timeout is retried at most {@link RATE_LIMIT_RETRY_DELAYS_MS}.length times
 * with those delays, then the run fails. A window has that one bound: any
 * failed or missing answer is asked again, whatever the provider text, and a
 * log outside the request or a removed log fails at once. None of those
 * answers counts as an empty window.
 *
 * A source may scan only when repeated requests return an array for a held
 * block behind the lowest latest seen and a JSON-RPC error for a block
 * {@link UNHELD_RANGE_AHEAD} past the highest latest seen. That distance is
 * past the latest spreads measured on the production sources. The unheld
 * block is asked {@link UNHELD_REPEATS} times: one array refuses the source,
 * and a pool in which one node in four answers an array passes only if every
 * repeat refuses, about 1% of the time. A rate limit, timeout, HTTP
 * error, or network failure is not a proof and refuses the source. A window
 * then counts only when `eth_getLogs` returns an array and the same source
 * serves the window's last block. One JSON-RPC batch is not treated as one
 * node: a production primary has answered the logs call and the header call of
 * one batch from two nodes. An empty log array also counts only when the same
 * source serves the lowest block of its share before and after the scan.
 *
 * Progress belongs to a chain, an address set, a start and an end block. A
 * continued scan keeps every proven window and reads only the rest.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  erpcRowGetLogsThreshold,
  type ErpcUpstreamRow,
} from "../../lib/architecture/erpc-upstream-config.ts";
import { commercialErpcGetLogsMaxAllowedRange } from "../../lib/architecture/erpc-writer-transport.ts";
import type { RpcBlock, RpcLog } from "./segment-format.ts";
import { parseQuantity, toQuantity } from "./segment-format.ts";

export const RATE_LIMIT_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000];
export const RPC_REQUEST_TIMEOUT_MS = 30_000;
/** How far behind the lowest latest the held-block probe asks. */
export const HELD_RANGE_BEHIND = 32;
/**
 * How far past the highest latest the unheld-range probe asks. The live
 * latest spreads were 62 blocks on the Base seed, 20 on publicnode, and 1 on
 * sentio. 10 000 is past every one of those spreads.
 */
export const UNHELD_RANGE_AHEAD = 10_000;
/** How many times admission repeats the latest and held-block probes. */
export const ADMISSION_REPEATS = 3;
/**
 * How many times admission asks the unheld block. One array refuses the
 * source. If one node in four answers an array, `(3/4)^16` is about 1%.
 */
export const UNHELD_REPEATS = 16;

export class SourceRefusedError extends Error {
  /** True when the node answered a JSON-RPC error, rather than a transport or HTTP failure. */
  readonly rpc: boolean;
  constructor(label: string, detail: string, rpc = false) {
    super(`history archive source ${label} refused: ${detail}`);
    this.name = "SourceRefusedError";
    this.rpc = rpc;
  }
}

/** A window answer that is wrong rather than missing. The run fails at once. */
class WrongWindowAnswer extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WrongWindowAnswer";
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

function isRetryableTransport(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError" || err.name === "TypeError" || /fetch failed|network|timed out/i.test(err.message);
}

async function retryDelay(source: ChainSource, label: string, attempt: number, deps: SourceDeps): Promise<void> {
  const wait = RATE_LIMIT_RETRY_DELAYS_MS[attempt];
  if (wait === undefined) {
    throw new SourceRefusedError(
      source.label,
      `${label} still refused after ${RATE_LIMIT_RETRY_DELAYS_MS.length} retries`,
    );
  }
  await deps.delay(wait);
}

type RpcRequest = { method: string; params: unknown[] };

async function rpcExchange(
  source: ChainSource,
  requests: readonly RpcRequest[],
  deps: SourceDeps,
  retry: boolean,
): Promise<unknown[]> {
  const label = requests.map((r) => r.method).join("+");
  const payload =
    requests.length === 1
      ? { jsonrpc: "2.0", id: 1, method: requests[0]!.method, params: requests[0]!.params }
      : requests.map((r, i) => ({ jsonrpc: "2.0", id: i + 1, method: r.method, params: r.params }));
  for (let attempt = 0; ; attempt += 1) {
    let res: Response;
    try {
      res = await deps.fetch(source.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(RPC_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (!isRetryableTransport(err)) throw err;
      if (!retry) throw new SourceRefusedError(source.label, `${label} failed: ${err instanceof Error ? err.message : String(err)}`);
      await retryDelay(source, label, attempt, deps);
      continue;
    }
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
      if (!retry) throw new SourceRefusedError(source.label, `${label} answered HTTP ${res.status}`);
      await retryDelay(source, label, attempt, deps);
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
        throw new SourceRefusedError(source.label, `${request.method}: ${item.error.message ?? "error"}`, true);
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
  const [result] = await rpcExchange(source, [{ method, params }], deps, true);
  return result;
}

async function rpcCallOnce(
  source: ChainSource,
  method: string,
  params: unknown[],
  deps: SourceDeps,
): Promise<unknown> {
  const [result] = await rpcExchange(source, [{ method, params }], deps, false);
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
 * A source may scan only when repeated requests answer an array for a held
 * block and a JSON-RPC error for a block no node can hold. The unheld block
 * sits past the highest latest seen, so one lagging node does not refuse a
 * good source. One array for the unheld block refuses the source. A rate
 * limit, timeout, HTTP error, or network failure is not a proof.
 */
export async function assertLogsRefuseUnheldBlock(
  source: ChainSource,
  address: string,
  deps: SourceDeps = defaultSourceDeps,
): Promise<void> {
  let highest = 0;
  let lowest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < ADMISSION_REPEATS; i += 1) {
    let latest: number;
    try {
      latest = await readTagNumber(source, "latest", deps);
    } catch (err) {
      throw new SourceRefusedError(
        source.label,
        `latest was not proven: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (latest > highest) highest = latest;
    if (latest < lowest) lowest = latest;
  }
  // A block behind the lowest latest stays held when another node is a block ahead.
  const heldBlock = lowest > HELD_RANGE_BEHIND ? lowest - HELD_RANGE_BEHIND : lowest;
  for (let i = 0; i < ADMISSION_REPEATS; i += 1) {
    let held: unknown;
    try {
      held = await rpcCall(
        source,
        "eth_getLogs",
        [{ address: [address], fromBlock: toQuantity(heldBlock), toBlock: toQuantity(heldBlock) }],
        deps,
      );
    } catch (err) {
      throw new SourceRefusedError(
        source.label,
        `eth_getLogs of held block ${heldBlock} was not proven: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(held)) {
      throw new SourceRefusedError(source.label, `eth_getLogs of held block ${heldBlock} did not answer an array`);
    }
  }
  const ahead = highest + UNHELD_RANGE_AHEAD;
  for (let i = 0; i < UNHELD_REPEATS; i += 1) {
    let result: unknown;
    try {
      result = await rpcCall(
        source,
        "eth_getLogs",
        [{ address: [address], fromBlock: toQuantity(ahead), toBlock: toQuantity(ahead) }],
        deps,
      );
    } catch (err) {
      if (err instanceof SourceRefusedError && err.rpc) continue;
      throw new SourceRefusedError(
        source.label,
        `eth_getLogs of block ${ahead}, past latest ${highest}, was not proven: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (Array.isArray(result)) {
      throw new SourceRefusedError(
        source.label,
        `eth_getLogs of block ${ahead}, past latest ${highest}, answered an array`,
      );
    }
    throw new SourceRefusedError(source.label, `eth_getLogs of block ${ahead} did not refuse`);
  }
}

export type ShareScan = { logs: RpcLog[]; ranges: number };

export type ScanProgressIdentity = {
  chainId: number;
  addresses: string[];
  from: number;
  /** End block of the build. A continued run reuses it. */
  end: number;
};

export type ScanProgressRecord = ScanProgressIdentity & {
  lastProvenEnd: number;
  complete: boolean;
  logs: RpcLog[];
  ranges: number;
};

export type ScanProgress = {
  path: string;
  identity: ScanProgressIdentity;
  onWindow?: (provenEnd: number, logs: number) => void;
};

function sortedAddresses(addresses: readonly string[]): string[] {
  return [...addresses].map((a) => a.toLowerCase()).sort();
}

function sameIdentity(record: ScanProgressRecord, identity: ScanProgressIdentity): boolean {
  const want = sortedAddresses(identity.addresses);
  const got = sortedAddresses(record.addresses);
  return (
    record.chainId === identity.chainId &&
    record.from === identity.from &&
    record.end === identity.end &&
    want.length === got.length &&
    want.every((address, i) => address === got[i])
  );
}

export function readScanProgress(path: string): ScanProgressRecord | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return JSON.parse(text) as ScanProgressRecord;
}

function writeScanProgress(path: string, record: ScanProgressRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`);
  renameSync(tmp, path);
}

async function proveWindow(
  source: ChainSource,
  addresses: readonly string[],
  a: number,
  b: number,
  wanted: ReadonlySet<string>,
  deps: SourceDeps,
): Promise<RpcLog[]> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await rpcCallOnce(
        source,
        "eth_getLogs",
        [{ address: [...addresses], fromBlock: toQuantity(a), toBlock: toQuantity(b) }],
        deps,
      );
      if (!Array.isArray(result)) {
        throw new SourceRefusedError(source.label, `eth_getLogs ${a}–${b} did not answer an array`);
      }
      const header = (await rpcCallOnce(source, "eth_getBlockByNumber", [toQuantity(b), false], deps)) as RpcBlock | null;
      if (!header || parseQuantity(header.number) !== b || typeof header.hash !== "string") {
        throw new SourceRefusedError(source.label, `eth_getLogs ${a}–${b}: block ${b} was not served`);
      }
      const logs: RpcLog[] = [];
      for (const log of result as RpcLog[]) {
        const n = parseQuantity(log.blockNumber);
        if (n === null || n < a || n > b || !wanted.has(String(log.address).toLowerCase())) {
          throw new WrongWindowAnswer(`history archive source ${source.label} refused: eth_getLogs ${a}–${b} answered a log outside the request`);
        }
        if (log.removed === true) {
          throw new WrongWindowAnswer(`history archive source ${source.label} refused: eth_getLogs ${a}–${b} answered a removed log`);
        }
        logs.push(log);
      }
      return logs;
    } catch (err) {
      if (err instanceof WrongWindowAnswer) throw err;
      await retryDelay(source, `eth_getLogs ${a}–${b}`, attempt, deps);
    }
  }
}

/**
 * Every log of `addresses` in `from`–`to`, in windows of `range` blocks. The
 * lowest block of the share must be served before and after the scan.
 * When `progress` is given, each proven window is written under that path and
 * a later call with the same identity continues from the last proven window.
 */
export async function scanShare(
  source: ChainSource,
  addresses: readonly string[],
  from: number,
  to: number,
  range: number,
  deps: SourceDeps = defaultSourceDeps,
  progress?: ScanProgress,
): Promise<ShareScan> {
  await readBlock(source, from, false, deps);
  const wanted = new Set(addresses.map((a) => a.toLowerCase()));
  let logs: RpcLog[] = [];
  let ranges = 0;
  let next = from;
  let resumedPast = false;
  if (progress) {
    const existing = readScanProgress(progress.path);
    if (existing) {
      if (!sameIdentity(existing, progress.identity)) {
        throw new Error(`scan progress ${progress.path} does not match this chain, address set, start, or end`);
      }
      logs = existing.logs;
      ranges = existing.ranges;
      next = Math.max(from, existing.complete ? to + 1 : existing.lastProvenEnd + 1);
      resumedPast = next > to;
    }
  }
  for (let a = next; a <= to; a += range) {
    const b = Math.min(a + range - 1, to);
    const windowLogs = await proveWindow(source, addresses, a, b, wanted, deps);
    logs.push(...windowLogs);
    ranges += 1;
    if (progress) {
      writeScanProgress(progress.path, {
        ...progress.identity,
        addresses: sortedAddresses(progress.identity.addresses),
        lastProvenEnd: b,
        complete: false,
        logs,
        ranges,
      });
      progress.onWindow?.(b, logs.length);
    }
  }
  await readBlock(source, from, false, deps);
  if (progress && !resumedPast) {
    writeScanProgress(progress.path, {
      ...progress.identity,
      addresses: sortedAddresses(progress.identity.addresses),
      lastProvenEnd: to,
      complete: to === progress.identity.end,
      logs,
      ranges,
    });
  }
  return { logs, ranges };
}
