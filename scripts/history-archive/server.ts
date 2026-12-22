/**
 * History archive JSON-RPC server (ADR 0023 §c–§d, corrections 2026-12-22).
 * Serves only the verified set (`served-set.ts`); a set that fails any check
 * stops the process before it listens.
 *
 * `node scripts/history-archive/server.ts --store <dir> --port <n> [--host <h>]`
 *
 * One route per chain: `POST /<chainId>`. Answers `eth_chainId`,
 * `eth_syncing` (false), numbered `eth_getBlockByNumber` for held blocks, and
 * `eth_getLogs` only when every requested address is covered over the whole
 * range, so an empty array always means "covered, no logs". Everything else
 * is refused with `requested data is not available`. `GET /health` reports the
 * served manifest digest, the cut per chain, and request counts.
 *
 * Runs under plain `node` (type stripping): erasable TypeScript only, Node
 * built-ins only, explicit `.ts` specifiers, `import type` for types.
 */
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseArgs } from "node:util";

import { parseQuantity, toQuantity } from "./segment-format.ts";
import type { LoadedLog, RpcBlock } from "./segment-format.ts";
import { readServedSet } from "./served-set.ts";
import type { ServedSet } from "./served-set.ts";

const ARCHIVE_REFUSAL_MESSAGE = "requested data is not available";

const MAX_BODY_BYTES = 1_048_576;

type ChainIndex = {
  chainId: number;
  cut: number;
  blocks: Map<number, RpcBlock>;
  logs: LoadedLog[];
  /** Merged inclusive intervals per lowercase address. */
  coverage: Map<string, [number, number][]>;
};

type JsonRpcRequest = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
};

type Outcome =
  | { kind: "served"; result: unknown }
  | { kind: "refused"; reason: string };

type Counters = {
  served: Record<string, number>;
  refused: Record<string, number>;
};

function mergeIntervals(intervals: [number, number][]): [number, number][] {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [from, to] of sorted) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1) {
      if (to > last[1]) last[1] = to;
    } else {
      out.push([from, to]);
    }
  }
  return out;
}

function indexServedSet(set: ServedSet): Map<number, ChainIndex> {
  const chains = new Map<number, ChainIndex>();
  for (const [chainId, cut] of set.cuts) {
    chains.set(chainId, {
      chainId,
      cut,
      blocks: new Map(),
      logs: [],
      coverage: new Map(),
    });
  }
  const raw = new Map<number, Map<string, [number, number][]>>();
  for (const segment of set.segments) {
    const chain = chains.get(segment.record.chainId)!;
    for (const [n, block] of segment.blocks) chain.blocks.set(n, block);
    chain.logs.push(...segment.logs);
    const perAddress = raw.get(chain.chainId) ?? new Map<string, [number, number][]>();
    raw.set(chain.chainId, perAddress);
    for (const address of segment.record.addresses) {
      const list = perAddress.get(address) ?? [];
      list.push([segment.record.fromBlock, segment.record.toBlock]);
      perAddress.set(address, list);
    }
  }
  for (const chain of chains.values()) {
    chain.logs.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    for (const [address, list] of raw.get(chain.chainId) ?? []) {
      chain.coverage.set(address, mergeIntervals(list));
    }
  }
  return chains;
}

function covers(intervals: [number, number][] | undefined, from: number, to: number): boolean {
  if (!intervals) return false;
  return intervals.some(([a, b]) => a <= from && to <= b);
}

/** One topic position of a filter: null (any), one hash, or any of several. */
function topicMatches(filter: unknown, topic: string | undefined): boolean {
  if (filter === null || filter === undefined) return true;
  if (Array.isArray(filter)) {
    if (filter.length === 0) return true;
    return topic !== undefined && filter.some((f) => typeof f === "string" && f.toLowerCase() === topic);
  }
  return typeof filter === "string" && topic !== undefined && filter.toLowerCase() === topic;
}

function validTopicsFilter(topics: unknown): topics is unknown[] | undefined | null {
  if (topics === undefined || topics === null) return true;
  if (!Array.isArray(topics) || topics.length > 4) return false;
  return topics.every(
    (t) =>
      t === null ||
      typeof t === "string" ||
      (Array.isArray(t) && t.every((x) => typeof x === "string")),
  );
}

function headerOf(block: RpcBlock): Record<string, unknown> {
  return { ...block, transactions: block.transactions.map((tx) => tx.hash) };
}

function getBlockByNumber(chain: ChainIndex, params: unknown): Outcome {
  if (!Array.isArray(params) || params.length < 1) return { kind: "refused", reason: "params" };
  const n = parseQuantity(params[0]);
  if (n === null) return { kind: "refused", reason: "tag" };
  if (n > chain.cut) return { kind: "refused", reason: "above_cut" };
  const block = chain.blocks.get(n);
  if (!block) return { kind: "refused", reason: "not_held" };
  return { kind: "served", result: params[1] === true ? block : headerOf(block) };
}

function getLogs(chain: ChainIndex, params: unknown): Outcome {
  if (!Array.isArray(params) || params.length !== 1) return { kind: "refused", reason: "params" };
  const filter = params[0] as Record<string, unknown> | null;
  if (filter === null || typeof filter !== "object") return { kind: "refused", reason: "params" };
  if (filter.blockHash !== undefined) return { kind: "refused", reason: "block_hash" };
  const from = parseQuantity(filter.fromBlock);
  const to = parseQuantity(filter.toBlock);
  if (from === null || to === null) return { kind: "refused", reason: "tag" };
  if (from > to) return { kind: "refused", reason: "params" };
  if (to > chain.cut) return { kind: "refused", reason: "above_cut" };
  const rawAddress = filter.address;
  const addresses =
    typeof rawAddress === "string"
      ? [rawAddress]
      : Array.isArray(rawAddress) && rawAddress.every((a) => typeof a === "string")
        ? (rawAddress as string[])
        : [];
  if (addresses.length === 0) return { kind: "refused", reason: "no_address" };
  const wanted = new Set(addresses.map((a) => a.toLowerCase()));
  for (const address of wanted) {
    if (!covers(chain.coverage.get(address), from, to)) {
      return { kind: "refused", reason: "not_covered" };
    }
  }
  if (!validTopicsFilter(filter.topics)) return { kind: "refused", reason: "params" };
  const topics = (filter.topics ?? []) as unknown[];
  const result = chain.logs
    .filter(
      (log) =>
        log.blockNumber >= from &&
        log.blockNumber <= to &&
        wanted.has(log.address) &&
        topics.length <= log.topics.length &&
        topics.every((t, i) => topicMatches(t, log.topics[i])),
    )
    .map((log) => log.raw);
  return { kind: "served", result };
}

function answer(chain: ChainIndex, method: string, params: unknown): Outcome {
  switch (method) {
    case "eth_chainId":
      return { kind: "served", result: toQuantity(chain.chainId) };
    case "eth_syncing":
      return { kind: "served", result: false };
    case "eth_getBlockByNumber":
      return getBlockByNumber(chain, params);
    case "eth_getLogs":
      return getLogs(chain, params);
    default:
      return { kind: "refused", reason: "method" };
  }
}

function count(table: Record<string, number>, key: string): void {
  table[key] = (table[key] ?? 0) + 1;
}

function respondOne(
  chain: ChainIndex,
  request: unknown,
  counters: Counters,
): Record<string, unknown> {
  const req = (request ?? {}) as JsonRpcRequest;
  const id = req.id ?? null;
  const method = typeof req.method === "string" ? req.method : "";
  const outcome = method
    ? answer(chain, method, req.params)
    : ({ kind: "refused", reason: "method" } as Outcome);
  if (outcome.kind === "served") {
    count(counters.served, method);
    return { jsonrpc: "2.0", id, result: outcome.result };
  }
  count(counters.refused, `${method || "none"}:${outcome.reason}`);
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message: ARCHIVE_REFUSAL_MESSAGE },
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function createArchiveServer(set: ServedSet) {
  const chains = indexServedSet(set);
  const counters: Counters = { served: {}, refused: {} };
  return createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    if (req.method === "GET" && path === "/health") {
      send(res, 200, {
        manifestDigest: set.digest,
        cuts: Object.fromEntries([...chains.values()].map((c) => [String(c.chainId), c.cut])),
        requests: counters,
      });
      return;
    }
    const chainMatch = /^\/(\d+)$/.exec(path);
    const chain = chainMatch ? chains.get(Number(chainMatch[1])) : undefined;
    if (req.method !== "POST" || !chain) {
      send(res, 404, { error: "unknown route" });
      return;
    }
    readBody(req).then(
      (body) => {
        if (body === null) {
          send(res, 413, { error: "request body too large" });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.toString("utf8"));
        } catch {
          send(res, 200, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "parse error" },
          });
          return;
        }
        if (Array.isArray(parsed)) {
          send(res, 200, parsed.map((r) => respondOne(chain, r, counters)));
        } else {
          send(res, 200, respondOne(chain, parsed, counters));
        }
      },
      () => send(res, 400, { error: "request body unreadable" }),
    );
  });
}

function main(): void {
  const { values } = parseArgs({
    options: {
      store: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
    },
    strict: true,
  });
  if (!values.store || !values.port) {
    throw new Error("--store <dir> and --port <n> are required");
  }
  const set = readServedSet(values.store);
  const server = createArchiveServer(set);
  const host = values.host ?? "127.0.0.1";
  server.listen(Number(values.port), host, () => {
    const address = server.address();
    const port = address !== null && typeof address === "object" ? address.port : values.port;
    process.stdout.write(
      `${JSON.stringify({
        listening: `${host}:${port}`,
        manifestDigest: set.digest,
        cuts: Object.fromEntries(set.cuts),
      })}\n`,
    );
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

try {
  main();
} catch (err: unknown) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
