/**
 * History archive build rules (ADR 0023 §g; #174 Task 8): no silent gap, a
 * bounded rate-limit retry, the seed check, and the manifest literal rewrite.
 * Fake JSON-RPC sources; no network.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { PRODUCTION_ERPC_UPSTREAM_TABLE } from "../lib/architecture/erpc-upstream-config.ts";
import { commercialErpcGetLogsMaxAllowedRange } from "../lib/architecture/erpc-writer-transport.ts";
import { HISTORY_ARCHIVE_MANIFEST } from "../lib/history-archive/manifest.ts";
import type { HistoryArchiveManifest } from "../lib/history-archive/manifest.ts";
import {
  productionRowScanRange,
  RATE_LIMIT_RETRY_DELAYS_MS,
  readBlock,
  assertBatchFromOneNode,
  scanShare,
} from "../scripts/history-archive/chain-source.ts";
import type { SourceDeps } from "../scripts/history-archive/chain-source.ts";
import { renderManifestModule } from "../scripts/history-archive/manifest-render.ts";
import { seedCheckDefects } from "../scripts/history-archive/seed-check.ts";
import { loadSegment } from "../scripts/history-archive/segment-format.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = path.join(ROOT, "test/fixtures/history-archive");
const SOURCE = { label: "fake", url: "http://fake.invalid", floor: 0 };
const ADDRESS = "0x003f379c8592aab993b43770414c9033fcd7004c";

type Handler = (method: string, params: unknown[]) => { status?: number; body: unknown };

function fakeDeps(handler: Handler, delays: number[] = []): SourceDeps {
  return {
    fetch: (async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as
        | { id?: number; method: string; params: unknown[] }
        | { id?: number; method: string; params: unknown[] }[];
      if (Array.isArray(parsed)) {
        const answers = parsed.map((req) => {
          const { status, body } = handler(req.method, req.params);
          return { status: status ?? 200, body: { ...(body as object), id: req.id } };
        });
        const status = answers.find((a) => a.status !== 200)?.status ?? 200;
        return new Response(JSON.stringify(answers.map((a) => a.body)), { status });
      }
      const { status, body } = handler(parsed.method, parsed.params);
      return new Response(JSON.stringify(body), { status: status ?? 200 });
    }) as typeof globalThis.fetch,
    delay: async (ms) => {
      delays.push(ms);
    },
  };
}

const block = (n: number) => ({ number: `0x${n.toString(16)}`, hash: `0x${"a".repeat(64)}`, transactions: [] });

describe("history archive build sources", () => {
  it("an empty log array counts when the lowest block is served before and after", async () => {
    const scan = await scanShare(SOURCE, [ADDRESS], 100, 2_599, 1_000, fakeDeps((method, params) => ({
      body: { result: method === "eth_getLogs" ? [] : block(Number.parseInt(String(params[0]), 16)) },
    })));
    assert.deepEqual(scan, { logs: [], ranges: 3 });
  });

  it("no silent gap: the lowest block refused after the scan fails the run", async () => {
    let fromReads = 0;
    const deps = fakeDeps((method, params) => {
      if (method === "eth_getLogs") return { body: { result: [] } };
      const n = Number.parseInt(String(params[0]), 16);
      if (n === 100) {
        fromReads += 1;
        return { body: { result: fromReads === 1 ? block(100) : null } };
      }
      return { body: { result: block(n) } };
    });
    await assert.rejects(scanShare(SOURCE, [ADDRESS], 100, 199, 1_000, deps), /block 100 was not served/);
  });

  it("a batch whose logs call does not hold the block its header serves is refused", async () => {
    const deps = fakeDeps((method, params) => {
      if (method === "eth_getLogs") {
        return { body: { error: { code: -32000, message: "block is beyond the latest block of this node" } } };
      }
      return { body: { result: block(Number.parseInt(String(params[0]), 16)) } };
    });
    await assert.rejects(assertBatchFromOneNode(SOURCE, ADDRESS, 199, deps), /beyond the latest block/);
    await assertBatchFromOneNode(
      SOURCE,
      ADDRESS,
      199,
      fakeDeps((method, params) => ({
        body: { result: method === "eth_getLogs" ? [] : block(Number.parseInt(String(params[0]), 16)) },
      })),
    );
  });

  it("a window answered by a node behind its last block fails the run", async () => {
    // Two nodes behind one URL. The batch of a window is answered by one node.
    // The node behind returns an empty log array and does not hold the window's last block.
    let batches = 0;
    const deps = fakeDeps((method, params) => {
      if (method === "eth_getLogs") {
        batches += 1;
        return { body: { result: [] } };
      }
      const n = Number.parseInt(String(params[0]), 16);
      if (batches > 0 && n === 199) return { body: { result: null } };
      return { body: { result: block(n) } };
    });
    await assert.rejects(
      scanShare(SOURCE, [ADDRESS], 100, 199, 1_000, deps),
      /block 199 was not served with the window/,
    );
  });

  it("no silent gap: a pruned share fails before the scan", async () => {
    const deps = fakeDeps(() => ({ body: { error: { code: -32000, message: "pruned history unavailable" } } }));
    await assert.rejects(scanShare(SOURCE, [ADDRESS], 100, 199, 1_000, deps), /pruned history/);
  });

  it("a log outside the request fails the run", async () => {
    const deps = fakeDeps((method, params) => ({
      body: {
        result:
          method === "eth_getLogs"
            ? [{ address: "0x000000000000000000000000000000000000dead", blockNumber: "0x64", topics: [] }]
            : block(Number.parseInt(String(params[0]), 16)),
      },
    }));
    await assert.rejects(scanShare(SOURCE, [ADDRESS], 100, 199, 1_000, deps), /outside the request/);
  });

  it("a rate limit is retried within the stated bound, then fails", async () => {
    const delays: number[] = [];
    await assert.rejects(
      readBlock(SOURCE, 5, false, fakeDeps(() => ({ status: 429, body: {} }), delays)),
      /still rate limited or timed out after 5 retries/,
    );
    assert.deepEqual(delays, [...RATE_LIMIT_RETRY_DELAYS_MS]);
    let calls = 0;
    const ok = await readBlock(
      SOURCE,
      5,
      false,
      fakeDeps(() => {
        calls += 1;
        return calls < 3
          ? { body: { error: { code: -32005, message: "rate limit exceeded" } } }
          : { body: { result: block(5) } };
      }),
    );
    assert.equal(ok.number, "0x5");
  });

  it("a free-plan timeout (HTTP 408) is retried within the same bound, then fails", async () => {
    let calls = 0;
    const served = await readBlock(
      SOURCE,
      5,
      false,
      fakeDeps(() => {
        calls += 1;
        return calls < 2 ? { status: 408, body: {} } : { body: { result: block(5) } };
      }),
    );
    assert.equal(served.number, "0x5");
    const delays: number[] = [];
    await assert.rejects(
      readBlock(SOURCE, 5, false, fakeDeps(() => ({ status: 408, body: {} }), delays)),
      /still rate limited or timed out after 5 retries/,
    );
    assert.deepEqual(delays, [...RATE_LIMIT_RETRY_DELAYS_MS]);
  });

  it("each production primary is scanned within its own split threshold, never the wider writer range", () => {
    const primaries = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.filter((r) => r.role === "primary");
    assert.ok(primaries.length > 0);
    for (const row of primaries) {
      const range = productionRowScanRange(row);
      assert.ok(range <= row.getLogsAutoSplittingRangeThreshold, `${row.id}: ${range}`);
      assert.ok(range <= commercialErpcGetLogsMaxAllowedRange(row.chainId), `${row.id}: ${range}`);
    }
    const drpc = primaries.find((r) => r.id === "11155111-drpc")!;
    assert.equal(commercialErpcGetLogsMaxAllowedRange(drpc.chainId), 1_000);
    assert.equal(productionRowScanRange(drpc), 100, "the free plan refuses getLogs ranges over 100 blocks");
  });

  it("a null block is refused", async () => {
    await assert.rejects(readBlock(SOURCE, 5, true, fakeDeps(() => ({ body: { result: null } }))), /not served/);
  });
});

describe("history archive seed check", () => {
  const manifest = JSON.parse(readFileSync(path.join(FIXTURES, "manifest.json"), "utf8")) as HistoryArchiveManifest;
  const record = manifest.segments[0]!;
  const segment = loadSegment(readFileSync(path.join(FIXTURES, record.asset.name)), record);
  const registry = [
    {
      chainId: 84532,
      addresses: record.addresses.map((address) => ({ address, startBlock: record.fromBlock })),
    },
  ];
  const held = segment.logs[0]!;
  const cachedLog = {
    chainId: 84532,
    blockNumber: held.blockNumber,
    logIndex: held.logIndex,
    blockHash: String(held.raw.blockHash),
    transactionHash: String(held.raw.transactionHash),
    address: held.address,
    topics: held.topics,
    data: String(held.raw.data),
  };
  const cachedBlock = { chainId: 84532, number: held.blockNumber, hash: String(held.raw.blockHash) };

  it("holds when every cached log is in the archive and every cached block hash matches", () => {
    const result = seedCheckDefects([segment], { cacheLogs: [cachedLog], cacheBlocks: [cachedBlock] }, registry);
    assert.deepEqual(result, { defects: [], comparedLogs: 1, comparedBlocks: 1 });
  });

  it("a cached log missing from the archive is red", () => {
    const result = seedCheckDefects(
      [segment],
      { cacheLogs: [{ ...cachedLog, logIndex: cachedLog.logIndex + 1 }], cacheBlocks: [] },
      registry,
    );
    assert.match(result.defects.join(), /is not in the archive/);
  });

  it("a cached block hash that differs is red", () => {
    const result = seedCheckDefects(
      [segment],
      { cacheLogs: [cachedLog], cacheBlocks: [{ ...cachedBlock, hash: `0x${"1".repeat(64)}` }] },
      registry,
    );
    assert.match(result.defects.join(), /hash differs/);
  });

  it("an empty comparison is red, never green", () => {
    const result = seedCheckDefects([segment], { cacheLogs: [], cacheBlocks: [] }, registry);
    assert.deepEqual(result.defects, ["seed check compared no cached log"]);
  });

  it("a cached block that holds no compared log is not compared", () => {
    const result = seedCheckDefects(
      [segment],
      {
        cacheLogs: [cachedLog],
        cacheBlocks: [cachedBlock, { chainId: 84532, number: record.fromBlock, hash: `0x${"2".repeat(64)}` }],
      },
      registry,
    );
    assert.deepEqual(result, { defects: [], comparedLogs: 1, comparedBlocks: 1 });
  });
});

describe("history archive build exit", () => {
  it("a clean check exits 0 and a seed or manifest defect exits 1", async () => {
    const { historyArchiveBuildExitCode } = await import("../scripts/history-archive/build.ts");
    assert.equal(historyArchiveBuildExitCode([], []), 0);
    assert.equal(historyArchiveBuildExitCode(["seed check compared no cached log"], []), 1);
    assert.equal(historyArchiveBuildExitCode([], ["dumps: 0 records for kargain_svm_raw, expected 1"]), 1);
  });
});

describe("history archive manifest rewrite", () => {
  const source = readFileSync(path.join(ROOT, "lib/history-archive/manifest.ts"), "utf8");

  it("rendering the committed manifest is the identity", () => {
    assert.equal(renderManifestModule(source, HISTORY_ARCHIVE_MANIFEST), source);
  });

  it("only the literal changes", () => {
    const manifest = JSON.parse(readFileSync(path.join(FIXTURES, "manifest.json"), "utf8")) as HistoryArchiveManifest;
    const next = renderManifestModule(source, manifest);
    const head = source.slice(0, source.indexOf("export const HISTORY_ARCHIVE_MANIFEST"));
    assert.ok(next.startsWith(head));
    assert.ok(next.includes(manifest.segments[0]!.sha256));
  });
});
