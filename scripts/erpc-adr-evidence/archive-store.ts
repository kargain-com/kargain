/**
 * Served set of the archive pool of `pnpm erpc:adr-evidence` (ADR 0023): one
 * segment for the harness chain written by the real format module and
 * installed by the real restore, so the real archive server serves it.
 *
 *   node --import tsx scripts/erpc-adr-evidence/archive-store.ts <store dir>
 *
 * Contents: the marker log at the start block, that block with one
 * transaction, and the boundary block at the harness cut. Block
 * `START + 1` is absent, so the archive refuses it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { HistoryArchiveManifest } from "../../lib/history-archive/manifest.ts";
import {
  encodeSegment,
  HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION,
  segmentRecordFor,
  toQuantity,
} from "../history-archive/segment-format.ts";
import type { RpcBlock, SegmentContents } from "../history-archive/segment-format.ts";
import { historyArchiveAssetUrl, restoreServedSet } from "../history-archive/served-set.ts";
import { HARNESS_ARCHIVE_CUT, HARNESS_CHAIN } from "./config/harness-tables.ts";

const START = 46_119_704;
const START_HASH = `0x${"a".repeat(64)}`;
const MARKER = "0x00000000000000000000000000000000000000aa";
const MARKER_TX = `0x${"c".repeat(64)}`;

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../test/fixtures/providers/erpc-get-block-start-84532.json",
);

async function main(): Promise<void> {
  const store = process.argv[2];
  if (!store) throw new Error("usage: archive-store.ts <store dir>");
  const base = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { result: RpcBlock }).result;
  const startBlock: RpcBlock = {
    ...base,
    number: toQuantity(START),
    hash: START_HASH,
    transactions: [{ hash: MARKER_TX, blockNumber: toQuantity(START), transactionIndex: "0x0" }],
  };
  const boundary: RpcBlock = {
    ...base,
    number: toQuantity(HARNESS_ARCHIVE_CUT),
    hash: `0x${HARNESS_ARCHIVE_CUT.toString(16).padStart(64, "0")}`,
    transactions: [],
  };
  const contents: SegmentContents = {
    formatVersion: HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION,
    chainId: HARNESS_CHAIN,
    fromBlock: START,
    toBlock: HARNESS_ARCHIVE_CUT,
    addresses: [MARKER],
    logs: [
      {
        address: MARKER,
        topics: [`0x${"b".repeat(64)}`],
        data: "0x",
        blockNumber: toQuantity(START),
        blockHash: START_HASH,
        transactionHash: MARKER_TX,
        transactionIndex: "0x0",
        logIndex: "0x0",
        removed: false,
      },
    ],
    blocks: [startBlock, boundary],
  };
  const bytes = encodeSegment(contents);
  const record = {
    ...segmentRecordFor(bytes, contents),
    asset: { tag: "erpc-adr-evidence", name: "segment-harness.json" },
  };
  const manifest: HistoryArchiveManifest = {
    chains: [{ chainId: HARNESS_CHAIN, addresses: [{ address: MARKER, startBlock: START }] }],
    segments: [record],
    dumps: [],
  };
  const url = historyArchiveAssetUrl(record.asset);
  const result = await restoreServedSet({
    store,
    manifest,
    fetchAsset: async (requested) => {
      if (requested !== url) throw new Error(`unexpected asset ${requested}`);
      return bytes;
    },
  });
  process.stdout.write(
    `${JSON.stringify({ archive_store: store, digest: result.digest, cuts: Object.fromEntries(result.cuts) })}\n`,
  );
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
