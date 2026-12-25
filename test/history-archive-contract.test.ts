/**
 * Archive contract (ADR 0023 §c–§d, corrections 2026-12-22): the real server
 * process, started with plain `node`, over a segment the build command
 * recorded from Base Sepolia (test/fixtures/history-archive/recording.json).
 * No network.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type {
  HistoryArchiveManifest,
  HistoryArchiveSegmentRecord,
} from "../lib/history-archive/manifest.ts";
import {
  encodeSegment,
  parseQuantity,
  segmentRecordFor,
} from "../scripts/history-archive/segment-format.ts";
import type { SegmentContents } from "../scripts/history-archive/segment-format.ts";
import {
  historyArchiveAssetUrl,
  readServedSet,
  restoreServedSet,
} from "../scripts/history-archive/served-set.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = path.join(ROOT, "test/fixtures/history-archive");
const SERVER = path.join(ROOT, "scripts/history-archive/server.ts");
const REFUSAL = "requested data is not available";

const FIXTURE_MANIFEST = JSON.parse(
  readFileSync(path.join(FIXTURES, "manifest.json"), "utf8"),
) as HistoryArchiveManifest;
const FIXTURE_RECORD = FIXTURE_MANIFEST.segments[0]!;
const FIXTURE_BYTES = readFileSync(path.join(FIXTURES, FIXTURE_RECORD.asset.name));
const FIXTURE = JSON.parse(FIXTURE_BYTES.toString("utf8")) as SegmentContents;

const CHAIN = 84532;
const START = 46_119_704;
const CUT = 46_119_726;
const MISSING = 46_119_705;
const A = "0x003f379c8592aab993b43770414c9033fcd7004c";
const B = "0x86a3911bd2e06990d2fede37c9c552f5fffc4e99";
const QUIET = "0x3a7742eac882769351df11112bf2f8bf2d11a7a5";
const OUTSIDE = "0x000000000000000000000000000000000000dead";
const RANGE = { fromBlock: `0x${START.toString(16)}`, toBlock: `0x${CUT.toString(16)}` };

type Assets = Map<string, Uint8Array>;

function assetsFetcher(assets: Assets) {
  return async (url: string): Promise<Uint8Array> => {
    const bytes = assets.get(url);
    if (!bytes) throw new Error(`download ${url} answered HTTP 404`);
    return bytes;
  };
}

function urlOf(record: HistoryArchiveSegmentRecord): string {
  return historyArchiveAssetUrl(record.asset);
}

/** A planted segment over the fixture holding only `addresses`. */
function plantedSegment(addresses: string[]): { record: HistoryArchiveSegmentRecord; bytes: Buffer } {
  const keep = new Set(addresses);
  const logs = FIXTURE.logs.filter((l) => keep.has(l.address.toLowerCase()));
  const blockNumbers = new Set([START, CUT, ...logs.map((l) => parseQuantity(l.blockNumber)!)]);
  const contents: SegmentContents = {
    ...FIXTURE,
    addresses,
    logs,
    blocks: FIXTURE.blocks.filter((b) => blockNumbers.has(parseQuantity(b.number)!)),
  };
  const bytes = encodeSegment(contents);
  const record = {
    ...segmentRecordFor(bytes, contents),
    asset: { tag: "history-archive-planted", name: `planted-${addresses.length}.json` },
  };
  return { record, bytes };
}

/** A manifest whose chain record lists the segment's addresses from the fixture start. */
function manifestOf(record: HistoryArchiveSegmentRecord): HistoryArchiveManifest {
  return {
    chains: [
      {
        chainId: record.chainId,
        addresses: record.addresses.map((address) => ({ address, startBlock: START })),
      },
    ],
    segments: [record],
    dumps: [],
  };
}

type Running = { child: ChildProcess; port: number };

function startServer(store: string): Promise<Running> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, "--store", store, "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout!.on("data", (d: Buffer) => {
      out += d.toString();
      const line = out.split("\n").find((l) => l.includes("listening"));
      if (line) {
        const listening = (JSON.parse(line) as { listening: string }).listening;
        resolve({ child, port: Number(listening.split(":").pop()) });
      }
    });
    child.stderr!.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}: ${err}`)));
  });
}

function stopServer(running: Running): Promise<void> {
  return new Promise((resolve) => {
    running.child.removeAllListeners("exit");
    running.child.on("exit", () => resolve());
    running.child.kill("SIGTERM");
  });
}

async function rpc(
  port: number,
  method: string,
  params: unknown[],
): Promise<{ result?: unknown; error?: { message: string } }> {
  const res = await fetch(`http://127.0.0.1:${port}/${CHAIN}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  return (await res.json()) as { result?: unknown; error?: { message: string } };
}

async function health(port: number): Promise<{ manifestDigest: string; cuts: Record<string, number> }> {
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  return (await res.json()) as { manifestDigest: string; cuts: Record<string, number> };
}

function assertRefused(answer: { result?: unknown; error?: { message: string } }): void {
  assert.equal(answer.error?.message, REFUSAL);
  assert.ok(!("result" in answer), "a refusal never carries a result, not even null");
}

function logKeys(result: unknown): string[] {
  return (result as { blockNumber: string; logIndex: string }[]).map(
    (l) => `${parseQuantity(l.blockNumber)}/${parseQuantity(l.logIndex)}`,
  );
}

describe("history archive contract (recorded Base Sepolia segment)", () => {
  let store: string;
  let running: Running;
  let digest: string;
  const assets: Assets = new Map([[urlOf(FIXTURE_RECORD), FIXTURE_BYTES]]);

  before(async () => {
    store = mkdtempSync(path.join(tmpdir(), "kargain-archive-contract-"));
    const restored = await restoreServedSet({
      store,
      manifest: FIXTURE_MANIFEST,
      fetchAsset: assetsFetcher(assets),
    });
    digest = restored.digest;
    running = await startServer(store);
  });

  after(async () => {
    await stopServer(running);
    rmSync(store, { recursive: true, force: true });
  });

  it("health reports the served manifest digest and the cut", async () => {
    const h = await health(running.port);
    assert.equal(h.manifestDigest, digest);
    assert.deepEqual(h.cuts, { [String(CHAIN)]: CUT });
  });

  it("answers eth_chainId and eth_syncing", async () => {
    assert.equal((await rpc(running.port, "eth_chainId", [])).result, "0x14a34");
    assert.equal((await rpc(running.port, "eth_syncing", [])).result, false);
  });

  it("serves the start block and the boundary block, full and as a header", async () => {
    const full = (await rpc(running.port, "eth_getBlockByNumber", [`0x${START.toString(16)}`, true]))
      .result as { number: string; transactions: unknown[] };
    assert.equal(parseQuantity(full.number), START);
    assert.ok(full.transactions.length > 0);
    assert.equal(typeof full.transactions[0], "object");
    const header = (await rpc(running.port, "eth_getBlockByNumber", [`0x${START.toString(16)}`, false]))
      .result as { transactions: unknown[] };
    assert.equal(typeof header.transactions[0], "string");
    const boundary = (await rpc(running.port, "eth_getBlockByNumber", [`0x${CUT.toString(16)}`, true]))
      .result as { number: string };
    assert.equal(parseQuantity(boundary.number), CUT);
  });

  it("filters eth_getLogs by one address and by several", async () => {
    assert.deepEqual(logKeys((await rpc(running.port, "eth_getLogs", [{ ...RANGE, address: A }])).result), [
      "46119719/3",
      "46119726/169",
    ]);
    assert.deepEqual(
      logKeys((await rpc(running.port, "eth_getLogs", [{ ...RANGE, address: [A, B] }])).result),
      ["46119719/3", "46119723/438", "46119726/169"],
    );
  });

  it("filters eth_getLogs topics: null, one, any-of, by position", async () => {
    const [l19, , l26] = FIXTURE.logs as { topics: string[] }[];
    const t0 = l19!.topics[0]!;
    const t0b = l26!.topics[0]!;
    const both = [A, B];
    const q = async (topics: unknown[]) =>
      logKeys((await rpc(running.port, "eth_getLogs", [{ ...RANGE, address: both, topics }])).result);
    assert.deepEqual(await q([]), ["46119719/3", "46119723/438", "46119726/169"]);
    assert.deepEqual(await q([null]), ["46119719/3", "46119723/438", "46119726/169"]);
    assert.deepEqual(await q([t0]), ["46119719/3", "46119723/438"]);
    assert.deepEqual(await q([[t0, t0b]]), ["46119719/3", "46119723/438", "46119726/169"]);
    assert.deepEqual(await q([null, l19!.topics[1]]), ["46119719/3", "46119723/438"]);
    assert.deepEqual(await q([null, l26!.topics[1]]), ["46119726/169"]);
    assert.deepEqual(await q([t0b, null, null]), []);
  });

  it("an empty array means covered with no logs", async () => {
    const answer = await rpc(running.port, "eth_getLogs", [{ ...RANGE, address: QUIET }]);
    assert.deepEqual(answer.result, []);
  });

  it("refuses requests without an address, by block hash, or with a tag", async () => {
    assertRefused(await rpc(running.port, "eth_getLogs", [{ ...RANGE }]));
    assertRefused(await rpc(running.port, "eth_getLogs", [{ ...RANGE, address: [] }]));
    assertRefused(
      await rpc(running.port, "eth_getLogs", [{ blockHash: (FIXTURE.blocks[0] as { hash: string }).hash, address: A }]),
    );
    assertRefused(await rpc(running.port, "eth_getLogs", [{ fromBlock: RANGE.fromBlock, toBlock: "latest", address: A }]));
    assertRefused(await rpc(running.port, "eth_getLogs", [{ fromBlock: RANGE.fromBlock, address: A }]));
    assertRefused(await rpc(running.port, "eth_getBlockByNumber", ["latest", false]));
    assertRefused(await rpc(running.port, "eth_getBlockByNumber", ["finalized", false]));
  });

  it("refuses reads above the cut and any other method", async () => {
    assertRefused(await rpc(running.port, "eth_getBlockByNumber", [`0x${(CUT + 1).toString(16)}`, false]));
    assertRefused(await rpc(running.port, "eth_blockNumber", []));
    assertRefused(await rpc(running.port, "eth_getBlockByHash", [(FIXTURE.blocks[0] as { hash: string }).hash, false]));
    assertRefused(await rpc(running.port, "eth_call", [{ to: A, data: "0x" }, RANGE.toBlock]));
  });

  describe("planted cases", () => {
    it("an address outside the set is refused", async () => {
      assertRefused(await rpc(running.port, "eth_getLogs", [{ ...RANGE, address: OUTSIDE }]));
      assertRefused(await rpc(running.port, "eth_getLogs", [{ ...RANGE, address: [A, OUTSIDE] }]));
    });

    it("a missing block is refused, never null", async () => {
      assertRefused(await rpc(running.port, "eth_getBlockByNumber", [`0x${MISSING.toString(16)}`, true]));
    });

    it("a range across the cut is refused", async () => {
      assertRefused(
        await rpc(running.port, "eth_getLogs", [
          { fromBlock: `0x${(CUT - 5).toString(16)}`, toBlock: `0x${(CUT + 5).toString(16)}`, address: A },
        ]),
      );
    });

    it("a set where only one of two addresses is covered refuses the pair", async () => {
      const planted = plantedSegment([A]);
      const plantedStore = mkdtempSync(path.join(tmpdir(), "kargain-archive-planted-"));
      try {
        await restoreServedSet({
          store: plantedStore,
          manifest: manifestOf(planted.record),
          fetchAsset: assetsFetcher(new Map([[urlOf(planted.record), planted.bytes]])),
        });
        const one = await startServer(plantedStore);
        try {
          assert.deepEqual(
            logKeys((await rpc(one.port, "eth_getLogs", [{ ...RANGE, address: A }])).result),
            ["46119719/3", "46119726/169"],
          );
          assertRefused(await rpc(one.port, "eth_getLogs", [{ ...RANGE, address: [A, B] }]));
          assertRefused(await rpc(one.port, "eth_getLogs", [{ ...RANGE, address: B }]));
        } finally {
          await stopServer(one);
        }
      } finally {
        rmSync(plantedStore, { recursive: true, force: true });
      }
    });

    const next = plantedSegment([A, B]);
    const nextManifest = manifestOf(next.record);
    const damaged: [string, Assets][] = [
      [
        "a corrupted byte",
        new Map([
          [
            urlOf(next.record),
            (() => {
              // One hex digit of a block's stateRoot: still a well-formed segment, so only the digest catches it.
              const b = Buffer.from(next.bytes);
              const at = b.indexOf('"stateRoot":"0x') + '"stateRoot":"0x'.length;
              b[at] = b[at] === 0x30 ? 0x31 : 0x30;
              return b;
            })(),
          ],
        ]),
      ],
      ["a truncated file", new Map([[urlOf(next.record), next.bytes.subarray(0, next.bytes.length - 10)]])],
      ["a missing segment", new Map()],
    ];
    for (const [label, planted] of damaged) {
      it(`${label}: restore refuses and the previous set stays in service`, async () => {
        await assert.rejects(
          restoreServedSet({ store, manifest: nextManifest, fetchAsset: assetsFetcher(planted) }),
          /refused/,
        );
        assert.equal(readServedSet(store).digest, digest);
        assert.equal((await health(running.port)).manifestDigest, digest);
        const restarted = await startServer(store);
        try {
          assert.equal((await health(restarted.port)).manifestDigest, digest);
        } finally {
          await stopServer(restarted);
        }
      });
    }
  });

  it("a truncated stored segment is downloaded again and replaced", async () => {
    const stored = path.join(store, "segments", `${FIXTURE_RECORD.sha256}.json`);
    writeFileSync(stored, FIXTURE_BYTES.subarray(0, 1000));
    const repaired = await restoreServedSet({
      store,
      manifest: FIXTURE_MANIFEST,
      fetchAsset: assetsFetcher(new Map([[urlOf(FIXTURE_RECORD), FIXTURE_BYTES]])),
    });
    assert.equal(repaired.digest, digest);
    assert.deepEqual(repaired.downloaded, [FIXTURE_RECORD.asset.name]);
    assert.equal(readServedSet(store).digest, digest);
    assert.equal(readFileSync(stored).length, FIXTURE_BYTES.length);
  });

  it("restore runs again safely and switches only on a new verified set", async () => {
    const again = await restoreServedSet({
      store,
      manifest: FIXTURE_MANIFEST,
      fetchAsset: assetsFetcher(new Map()),
    });
    assert.equal(again.digest, digest);
    assert.equal(again.switched, false);
    assert.deepEqual(again.downloaded, []);
  });

  it("a store without a verified set never listens", async () => {
    const empty = mkdtempSync(path.join(tmpdir(), "kargain-archive-empty-"));
    try {
      await assert.rejects(startServer(empty), /no verified set/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
