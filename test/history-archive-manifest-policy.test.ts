/**
 * Policy: the committed history archive manifest (ADR 0023 §f) holds, once a
 * segment exists: every commercial EVM chain has a cut; every registry address
 * is covered from the chain start; ranges of one address do not overlap; every
 * record is complete. An empty manifest is reported by name, never passed
 * silently. Each rule is shown red on a planted manifest.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  HISTORY_ARCHIVE_MANIFEST,
  historyArchiveCut,
} from "../lib/history-archive/manifest.ts";
import type {
  HistoryArchiveDumpRecord,
  HistoryArchiveManifest,
  HistoryArchiveSegmentRecord,
} from "../lib/history-archive/manifest.ts";
import {
  historyArchiveManifestDefects,
  historyArchiveManifestIsEmpty,
} from "../scripts/history-archive/manifest-check.ts";
import type { HistoryArchiveRegistryChain } from "../scripts/history-archive/manifest-check.ts";
import { historyArchiveRegistry } from "../scripts/history-archive/registry.ts";

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";
const REGISTRY: HistoryArchiveRegistryChain[] = [
  { chainId: 84532, startBlock: 100, addresses: [A, B] },
  { chainId: 11155111, startBlock: 50, addresses: [C] },
];

function seg(
  chainId: number,
  fromBlock: number,
  toBlock: number,
  addresses: string[],
): HistoryArchiveSegmentRecord {
  return {
    chainId,
    fromBlock,
    toBlock,
    addresses,
    formatVersion: 1,
    byteSize: 10,
    sha256: "a".repeat(64),
    asset: { tag: "history-archive-planted", name: `segment-${chainId}-${fromBlock}-${toBlock}.json` },
  };
}

const DUMPS: HistoryArchiveDumpRecord[] = [
  { store: "kargain_svm_raw", formatVersion: 1, byteSize: 5, sha256: "b".repeat(64), asset: { tag: "t", name: "raw.ndjson" } },
  { store: "kargain_metadata", formatVersion: 1, byteSize: 5, sha256: "c".repeat(64), asset: { tag: "t", name: "meta.ndjson" } },
];

const SOUND: HistoryArchiveManifest = {
  segments: [seg(84532, 100, 500, [A, B]), seg(84532, 501, 900, [A, B]), seg(11155111, 50, 70, [C])],
  dumps: DUMPS,
};

describe("history archive manifest policy", () => {
  it("the committed manifest holds the publication rules", (t) => {
    if (historyArchiveManifestIsEmpty(HISTORY_ARCHIVE_MANIFEST)) {
      t.skip("HISTORY_ARCHIVE_MANIFEST is empty: no segment is published yet");
      return;
    }
    assert.deepEqual(historyArchiveManifestDefects(HISTORY_ARCHIVE_MANIFEST, historyArchiveRegistry()), []);
  });

  it("a sound planted manifest has no defect and the expected cuts", () => {
    assert.deepEqual(historyArchiveManifestDefects(SOUND, REGISTRY), []);
    assert.equal(historyArchiveCut(SOUND, 84532), 900);
    assert.equal(historyArchiveCut(SOUND, 11155111), 70);
  });

  it("a chain without coverage has no cut: the lookup throws", () => {
    assert.throws(() => historyArchiveCut(SOUND, 1), /has no segment/);
    const late: HistoryArchiveManifest = {
      ...SOUND,
      segments: [seg(84532, 100, 500, [A]), seg(84532, 200, 500, [B])],
    };
    assert.throws(() => historyArchiveCut(late, 84532), /has no cut/);
  });

  it("planted: a commercial chain without a cut is red", () => {
    const defects = historyArchiveManifestDefects({ ...SOUND, segments: SOUND.segments.slice(0, 2) }, REGISTRY);
    assert.match(defects.join("\n"), /chain 11155111: history archive: chain 11155111 has no segment/);
  });

  it("planted: a registry address that is not covered is red", () => {
    const defects = historyArchiveManifestDefects(
      { ...SOUND, segments: [seg(84532, 100, 900, [A]), SOUND.segments[2]!] },
      REGISTRY,
    );
    assert.match(defects.join("\n"), new RegExp(`address ${B}: covered from 100 only through 99`));
  });

  it("the cut stops before the first gap of any address", () => {
    assert.equal(
      historyArchiveCut({ ...SOUND, segments: [seg(84532, 100, 500, [A, B]), seg(84532, 501, 900, [A])] }, 84532),
      500,
    );
    assert.equal(
      historyArchiveCut({ ...SOUND, segments: [seg(84532, 100, 500, [A, B]), seg(84532, 600, 900, [A, B])] }, 84532),
      500,
    );
  });

  it("planted: an archive that starts after the registry start is red", () => {
    const defects = historyArchiveManifestDefects(
      { ...SOUND, segments: [seg(84532, 101, 900, [A, B]), SOUND.segments[2]!] },
      REGISTRY,
    );
    assert.match(defects.join("\n"), /archive starts at 101, registry start is 100/);
  });

  it("planted: overlapping ranges of one address are red", () => {
    const defects = historyArchiveManifestDefects(
      { ...SOUND, segments: [...SOUND.segments, seg(84532, 900, 950, [A])] },
      REGISTRY,
    );
    assert.match(defects.join("\n"), new RegExp(`address ${A}: ranges 501–900 and 900–950 overlap`));
  });

  it("planted: incomplete records are red", () => {
    const bad = { ...seg(84532, 100, 900, [A, B]), sha256: "not-a-digest" };
    assert.match(
      historyArchiveManifestDefects({ ...SOUND, segments: [bad, SOUND.segments[2]!] }, REGISTRY).join("\n"),
      /segment 0 .*incomplete record/,
    );
    const unsorted = seg(84532, 100, 900, [B, A]);
    assert.match(
      historyArchiveManifestDefects({ ...SOUND, segments: [unsorted, SOUND.segments[2]!] }, REGISTRY).join("\n"),
      /incomplete record/,
    );
    const noAsset = { ...DUMPS[0]!, asset: { tag: "", name: "raw.ndjson" } };
    assert.match(
      historyArchiveManifestDefects({ ...SOUND, dumps: [noAsset, DUMPS[1]!] }, REGISTRY).join("\n"),
      /dump 0 .*incomplete record/,
    );
    assert.match(
      historyArchiveManifestDefects({ ...SOUND, dumps: [DUMPS[0]!] }, REGISTRY).join("\n"),
      /dumps: 0 records for kargain_metadata, expected 1/,
    );
  });

  it("planted: segments of a chain outside the registry are red", () => {
    const defects = historyArchiveManifestDefects(
      { ...SOUND, segments: [...SOUND.segments, seg(1, 0, 10, [A])] },
      REGISTRY,
    );
    assert.match(defects.join("\n"), /chain 1: segments for a chain that is not a commercial EVM chain/);
  });

  it("the registry view covers every commercial EVM chain with its start and addresses", () => {
    const registry = historyArchiveRegistry();
    assert.ok(registry.length >= 2);
    for (const chain of registry) {
      assert.ok(chain.startBlock > 0);
      assert.ok(chain.addresses.length > 0);
      assert.deepEqual([...chain.addresses], [...chain.addresses].sort());
    }
  });
});
