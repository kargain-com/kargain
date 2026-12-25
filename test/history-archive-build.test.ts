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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  productionRowScanRange,
  RATE_LIMIT_RETRY_DELAYS_MS,
  readBlock,
  assertLogsRefuseUnheldBlock,
  scanShare,
} from "../scripts/history-archive/chain-source.ts";
import type { ScanProgressIdentity, SourceDeps } from "../scripts/history-archive/chain-source.ts";
import { encodeSegment, HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION } from "../scripts/history-archive/segment-format.ts";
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

  it("a source that answers an array for a block past its latest is refused", async () => {
    const deps = fakeDeps((method, params) => {
      if (method === "eth_getBlockByNumber" && params[0] === "latest") {
        return { body: { result: block(200) } };
      }
      if (method === "eth_getLogs") return { body: { result: [] } };
      return { body: { result: block(Number.parseInt(String(params[0]), 16)) } };
    });
    await assert.rejects(assertLogsRefuseUnheldBlock(SOURCE, ADDRESS, deps), /answered an array/);
    await assertLogsRefuseUnheldBlock(
      SOURCE,
      ADDRESS,
      fakeDeps((method, params) => {
        if (method === "eth_getBlockByNumber" && params[0] === "latest") {
          return { body: { result: block(200) } };
        }
        if (method === "eth_getLogs") {
          const filter = params[0] as { fromBlock: string };
          const from = Number.parseInt(filter.fromBlock, 16);
          if (from > 200) {
            return { body: { error: { code: -32000, message: "block is beyond the latest block of this node" } } };
          }
          return { body: { result: [] } };
        }
        return { body: { result: block(Number.parseInt(String(params[0]), 16)) } };
      }),
    );
  });

  it("a latest spread of 62 blocks does not refuse a source that holds the lower head", async () => {
    let latestReads = 0;
    let unheldReads = 0;
    await assertLogsRefuseUnheldBlock(
      SOURCE,
      ADDRESS,
      fakeDeps((method, params) => {
        if (method === "eth_getBlockByNumber" && params[0] === "latest") {
          latestReads += 1;
          return { body: { result: block(latestReads === 1 ? 200 : 262) } };
        }
        if (method === "eth_getLogs") {
          const from = Number.parseInt((params[0] as { fromBlock: string }).fromBlock, 16);
          if (from > 262) {
            unheldReads += 1;
            return { body: { error: { code: -32000, message: "block is beyond the latest block of this node" } } };
          }
          return { body: { result: [] } };
        }
        return { body: { result: block(Number.parseInt(String(params[0]), 16)) } };
      }),
    );
    assert.equal(unheldReads, 16);
  });

  it("a rate limit, an HTTP error, or one array for the unheld block refuses the source", async () => {
    await assert.rejects(
      assertLogsRefuseUnheldBlock(SOURCE, ADDRESS, fakeDeps(() => ({ status: 429, body: {} }))),
      /not proven|still refused/,
    );
    await assert.rejects(
      assertLogsRefuseUnheldBlock(SOURCE, ADDRESS, fakeDeps(() => ({ status: 500, body: {} }))),
      /not proven|HTTP 500/,
    );
    let unheld = 0;
    await assert.rejects(
      assertLogsRefuseUnheldBlock(
        SOURCE,
        ADDRESS,
        fakeDeps((method, params) => {
          if (method === "eth_getBlockByNumber" && params[0] === "latest") {
            return { body: { result: block(200) } };
          }
          if (method === "eth_getLogs") {
            const from = Number.parseInt((params[0] as { fromBlock: string }).fromBlock, 16);
            if (from > 200) {
              unheld += 1;
              if (unheld === 2) return { body: { result: [] } };
              return { body: { error: { code: -32000, message: "block is beyond the latest block of this node" } } };
            }
            return { body: { result: [] } };
          }
          return { body: { result: block(Number.parseInt(String(params[0]), 16)) } };
        }),
      ),
      /answered an array/,
    );
  });

  it("a window whose last block is not served is retried, and an empty array is not kept", async () => {
    let headerReads = 0;
    const delays: number[] = [];
    const deps = fakeDeps((method, params) => {
      if (method === "eth_getLogs") return { body: { result: [] } };
      const n = Number.parseInt(String(params[0]), 16);
      if (n === 199) {
        headerReads += 1;
        return { body: { result: headerReads === 1 ? null : block(199) } };
      }
      return { body: { result: block(n) } };
    }, delays);
    const scan = await scanShare(SOURCE, [ADDRESS], 100, 199, 1_000, deps);
    assert.deepEqual(scan, { logs: [], ranges: 1 });
    assert.deepEqual(delays, [RATE_LIMIT_RETRY_DELAYS_MS[0]]);
  });

  it("a window whose node says the header is missing is retried, whatever the text", async () => {
    let headerReads = 0;
    const delays: number[] = [];
    const deps = fakeDeps((method, params) => {
      if (method === "eth_getLogs") return { body: { result: [] } };
      const n = Number.parseInt(String(params[0]), 16);
      if (n === 199) {
        headerReads += 1;
        if (headerReads === 1) return { body: { error: { code: -32000, message: "header not found" } } };
      }
      return { body: { result: block(n) } };
    }, delays);
    const scan = await scanShare(SOURCE, [ADDRESS], 100, 199, 1_000, deps);
    assert.deepEqual(scan, { logs: [], ranges: 1 });
    assert.deepEqual(delays, [RATE_LIMIT_RETRY_DELAYS_MS[0]]);
  });

  it("a window with the network down uses one retry bound", async () => {
    const delays: number[] = [];
    let logCalls = 0;
    const deps: SourceDeps = {
      fetch: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as { method: string };
        if (parsed.method === "eth_getLogs") {
          logCalls += 1;
          throw new TypeError("fetch failed");
        }
        return new Response(JSON.stringify({ result: block(100) }), { status: 200 });
      }) as typeof globalThis.fetch,
      delay: async (ms) => {
        delays.push(ms);
      },
    };
    await assert.rejects(scanShare(SOURCE, [ADDRESS], 100, 199, 1_000, deps), /still refused after 5 retries/);
    assert.deepEqual(delays, [...RATE_LIMIT_RETRY_DELAYS_MS]);
    assert.equal(logCalls, RATE_LIMIT_RETRY_DELAYS_MS.length + 1);
  });

  it("a window whose last block stays unserved fails after the bound", async () => {
    const delays: number[] = [];
    const deps = fakeDeps((method, params) => {
      if (method === "eth_getLogs") return { body: { result: [] } };
      const tag = params[0];
      const n = typeof tag === "string" && tag.startsWith("0x") ? Number.parseInt(tag, 16) : 0;
      if (n === 199) return { body: { result: null } };
      return { body: { result: block(n) } };
    }, delays);
    await assert.rejects(scanShare(SOURCE, [ADDRESS], 100, 199, 1_000, deps), /still refused after 5 retries/);
    assert.deepEqual(delays, [...RATE_LIMIT_RETRY_DELAYS_MS]);
  });

  it("a network error is retried within the same bound, then fails", async () => {
    const delays: number[] = [];
    let calls = 0;
    const deps: SourceDeps = {
      fetch: (async () => {
        calls += 1;
        if (calls < 3) throw new TypeError("fetch failed");
        return new Response(JSON.stringify({ result: block(5) }), { status: 200 });
      }) as typeof globalThis.fetch,
      delay: async (ms) => {
        delays.push(ms);
      },
    };
    const served = await readBlock(SOURCE, 5, false, deps);
    assert.equal(served.number, "0x5");
    assert.deepEqual(delays, [1_000, 2_000]);
    const failDelays: number[] = [];
    await assert.rejects(
      readBlock(SOURCE, 5, false, {
        fetch: (async () => {
          throw new TypeError("fetch failed");
        }) as typeof globalThis.fetch,
        delay: async (ms) => {
          failDelays.push(ms);
        },
      }),
      /still refused after 5 retries/,
    );
    assert.deepEqual(failDelays, [...RATE_LIMIT_RETRY_DELAYS_MS]);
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
      /still refused after 5 retries/,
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
      /still refused after 5 retries/,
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
      indexFromBlock: record.fromBlock,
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

describe("history archive scan progress", () => {
  const identity = (over: Partial<ScanProgressIdentity> = {}): ScanProgressIdentity => ({
    chainId: 84532,
    addresses: [ADDRESS],
    from: 100,
    end: 299,
    ...over,
  });

  function logAt(n: number) {
    return {
      address: ADDRESS,
      blockNumber: `0x${n.toString(16)}`,
      blockHash: `0x${"b".repeat(64)}`,
      transactionHash: `0x${"c".repeat(64)}`,
      logIndex: "0x0",
      topics: [],
      data: "0x",
      removed: false,
    };
  }

  it("a continued scan writes the same segment bytes as an uninterrupted scan", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kargain-scan-"));
    try {
      const progressPath = path.join(dir, "scan.json");
      const handler: Handler = (method, params) => {
        if (method === "eth_getLogs") {
          const filter = params[0] as { fromBlock: string };
          const from = Number.parseInt(filter.fromBlock, 16);
          return { body: { result: from === 200 ? [logAt(200)] : [] } };
        }
        return { body: { result: block(Number.parseInt(String(params[0]), 16)) } };
      };
      const uninterrupted = await scanShare(SOURCE, [ADDRESS], 100, 299, 100, fakeDeps(handler));
      let windows = 0;
      const interrupting: Handler = (method, params) => {
        if (method === "eth_getLogs") {
          windows += 1;
          if (windows >= 2) throw new Error("interrupted");
        }
        return handler(method, params);
      };
      await assert.rejects(
        scanShare(SOURCE, [ADDRESS], 100, 299, 100, fakeDeps(interrupting), {
          path: progressPath,
          identity: identity(),
        }),
        /interrupted|still refused after 5 retries/,
      );
      const lines: string[] = [];
      const continued = await scanShare(SOURCE, [ADDRESS], 100, 299, 100, fakeDeps(handler), {
        path: progressPath,
        identity: identity(),
        onWindow: (provenEnd, logs) => {
          lines.push(`${provenEnd}:${logs}`);
        },
      });
      assert.deepEqual(continued.logs, uninterrupted.logs);
      assert.deepEqual(lines, ["299:1"]);
      const blocks = [100, 200, 299].map((n) => ({ ...block(n), transactions: [] }));
      const encode = (logs: typeof uninterrupted.logs) =>
        encodeSegment({
          formatVersion: HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION,
          chainId: 84532,
          fromBlock: 100,
          toBlock: 299,
          addresses: [ADDRESS],
          logs,
          blocks,
        });
      assert.equal(encode(continued.logs).equals(encode(uninterrupted.logs)), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("progress from another chain, address set, start, or end is refused, and another source is kept", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kargain-scan-"));
    try {
      const progressPath = path.join(dir, "scan.json");
      const deps = fakeDeps((method, params) => ({
        body: { result: method === "eth_getLogs" ? [] : block(Number.parseInt(String(params[0]), 16)) },
      }));
      await scanShare(SOURCE, [ADDRESS], 100, 199, 100, deps, {
        path: progressPath,
        identity: identity({ end: 199 }),
      });
      for (const over of [
        { chainId: 11155111 },
        { addresses: ["0x86a3911bd2e06990d2fede37c9c552f5fffc4e99"] },
        { from: 101 },
        { end: 198 },
      ]) {
        await assert.rejects(
          scanShare(SOURCE, [ADDRESS], 100, 199, 100, deps, {
            path: progressPath,
            identity: identity({ end: 199, ...over }),
          }),
          /does not match/,
        );
      }
      const other = { label: "other", url: "http://other.invalid", floor: 0 };
      const continued = await scanShare(other, [ADDRESS], 100, 199, 100, deps, {
        path: progressPath,
        identity: identity({ end: 199 }),
      });
      assert.equal(continued.ranges, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
