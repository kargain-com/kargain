/**
 * The one segment loader (ADR 0023 §b, §f): every refusal is shown red on a
 * planted copy of the recorded segment.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type {
  HistoryArchiveManifest,
  HistoryArchiveSegmentRecord,
} from "../lib/history-archive/manifest.ts";
import {
  encodeSegment,
  loadSegment,
  segmentRecordFor,
  SegmentRefusedError,
} from "../scripts/history-archive/segment-format.ts";
import type { SegmentContents } from "../scripts/history-archive/segment-format.ts";

const FIXTURES = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures/history-archive",
);
const MANIFEST = JSON.parse(
  readFileSync(path.join(FIXTURES, "manifest.json"), "utf8"),
) as HistoryArchiveManifest;
const RECORD = MANIFEST.segments[0]!;
const BYTES = readFileSync(path.join(FIXTURES, RECORD.asset.name));
const CONTENTS = JSON.parse(BYTES.toString("utf8")) as SegmentContents;

function plant(mutate: (c: SegmentContents) => SegmentContents): {
  bytes: Buffer;
  record: HistoryArchiveSegmentRecord;
} {
  const contents = mutate(structuredClone(CONTENTS));
  const bytes = encodeSegment(contents);
  return {
    bytes,
    record: { ...segmentRecordFor(bytes, contents), asset: RECORD.asset },
  };
}

function refusedWith(reason: string, fn: () => unknown): void {
  assert.throws(fn, (err: unknown) => err instanceof SegmentRefusedError && err.reason === reason);
}

describe("history archive segment loader", () => {
  it("loads the recorded segment and agrees with its manifest record", () => {
    const loaded = loadSegment(BYTES, RECORD);
    assert.equal(loaded.logs.length, 3);
    assert.ok(loaded.blocks.has(RECORD.fromBlock));
    assert.ok(loaded.blocks.has(RECORD.toBlock));
  });

  it("encoding is canonical", () => {
    assert.ok(encodeSegment(CONTENTS).equals(BYTES));
  });

  it("refuses a wrong byte size, digest, format version, chain, range or address set", () => {
    refusedWith("size", () => loadSegment(BYTES, { ...RECORD, byteSize: RECORD.byteSize + 1 }));
    refusedWith("digest", () => loadSegment(BYTES, { ...RECORD, sha256: "0".repeat(64) }));
    const v2 = plant((c) => ({ ...c, formatVersion: 2 }));
    refusedWith("format_version", () => loadSegment(v2.bytes, v2.record));
    refusedWith("chain", () =>
      loadSegment(BYTES, { ...RECORD, chainId: 11155111 }),
    );
    refusedWith("range", () => loadSegment(BYTES, { ...RECORD, toBlock: RECORD.toBlock + 1 }));
    refusedWith("addresses", () =>
      loadSegment(BYTES, { ...RECORD, addresses: RECORD.addresses.slice(1) }),
    );
  });

  it("refuses a log outside the range or the address set, or with another block hash", () => {
    const outside = plant((c) => {
      c.logs[0]!.address = "0x000000000000000000000000000000000000dead";
      return c;
    });
    refusedWith("log", () => loadSegment(outside.bytes, outside.record));
    const late = plant((c) => ({ ...c, toBlock: c.toBlock, fromBlock: 46_119_720 }));
    refusedWith("block", () => loadSegment(late.bytes, late.record));
    const hash = plant((c) => {
      c.logs[0]!.blockHash = `0x${"1".repeat(64)}`;
      return c;
    });
    refusedWith("log", () => loadSegment(hash.bytes, hash.record));
  });

  it("refuses a missing log block, start block or boundary block, and a stray block", () => {
    const noLogBlock = plant((c) => {
      c.blocks = c.blocks.filter((b) => b.number !== c.logs[0]!.blockNumber);
      return c;
    });
    refusedWith("log", () => loadSegment(noLogBlock.bytes, noLogBlock.record));
    const noStart = plant((c) => {
      c.blocks = c.blocks.filter((b) => Number.parseInt(b.number, 16) !== c.fromBlock);
      return c;
    });
    refusedWith("block", () => loadSegment(noStart.bytes, noStart.record));
    const noBoundary = plant((c) => {
      c.logs = c.logs.filter((l) => Number.parseInt(l.blockNumber, 16) !== c.toBlock);
      c.blocks = c.blocks.filter((b) => Number.parseInt(b.number, 16) !== c.toBlock);
      return c;
    });
    refusedWith("block", () => loadSegment(noBoundary.bytes, noBoundary.record));
    const stray = plant((c) => {
      c.blocks.push({ ...c.blocks[0]!, number: "0x2bfbb1e" });
      return c;
    });
    refusedWith("block", () => loadSegment(stray.bytes, stray.record));
  });

  it("refuses a header-only block", () => {
    const header = plant((c) => {
      c.blocks[0]!.transactions = c.blocks[0]!.transactions.map((t) => t.hash) as never;
      return c;
    });
    refusedWith("block", () => loadSegment(header.bytes, header.record));
  });
});
