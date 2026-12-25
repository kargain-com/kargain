/**
 * Policy: the committed history archive manifest (ADR 0023 §f, correction
 * 2026-12-25) holds, once a segment exists: every commercial EVM chain has a
 * cut; the manifest states every registry address with its start; every stated
 * address is covered from its own start through the cut; ranges of one address
 * do not overlap; every record is complete. An empty manifest is reported by
 * name, never passed silently. Each rule is shown red on a planted manifest.
 * The three registry changes are walked through every published state.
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
const D = "0x00000000000000000000000000000000000000d4";

const at = (address: string, startBlock: number) => ({ address, startBlock });

const REGISTRY: HistoryArchiveRegistryChain[] = [
  { chainId: 84532, indexFromBlock: 100, addresses: [at(A, 100), at(B, 100)] },
  { chainId: 11155111, indexFromBlock: 50, addresses: [at(C, 50)] },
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

function manifest(
  chains: HistoryArchiveManifest["chains"],
  segments: HistoryArchiveSegmentRecord[],
): HistoryArchiveManifest {
  return { chains, segments, dumps: DUMPS };
}

const SOUND = manifest(
  [
    { chainId: 84532, addresses: [at(A, 100), at(B, 100)] },
    { chainId: 11155111, addresses: [at(C, 50)] },
  ],
  [seg(84532, 100, 500, [A, B]), seg(84532, 501, 900, [A, B]), seg(11155111, 50, 70, [C])],
);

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
    assert.throws(() => historyArchiveCut(SOUND, 1), /states no indexed address/);
    const late = manifest(
      [{ chainId: 84532, addresses: [at(A, 100), at(B, 100)] }],
      [seg(84532, 100, 500, [A]), seg(84532, 200, 500, [B])],
    );
    assert.throws(() => historyArchiveCut(late, 84532), /has no cut/);
  });

  it("planted: a commercial chain without a cut is red", () => {
    const defects = historyArchiveManifestDefects(
      { ...SOUND, chains: SOUND.chains.slice(0, 1), segments: SOUND.segments.slice(0, 2) },
      REGISTRY,
    );
    assert.match(defects.join("\n"), /chain 11155111: the manifest states no indexed address/);
  });

  it("planted: a registry address that is not covered is red", () => {
    const defects = historyArchiveManifestDefects(
      manifest(SOUND.chains, [seg(84532, 100, 900, [A]), SOUND.segments[2]!]),
      REGISTRY,
    );
    assert.match(defects.join("\n"), new RegExp(`${B} is not covered from block 100`));
  });

  it("the cut stops before the first gap of any address indexed now", () => {
    assert.equal(
      historyArchiveCut(
        manifest([{ chainId: 84532, addresses: [at(A, 100), at(B, 100)] }], [
          seg(84532, 100, 500, [A, B]),
          seg(84532, 501, 900, [A]),
        ]),
        84532,
      ),
      500,
    );
    assert.equal(
      historyArchiveCut(
        manifest([{ chainId: 84532, addresses: [at(A, 100), at(B, 100)] }], [
          seg(84532, 100, 500, [A, B]),
          seg(84532, 600, 900, [A, B]),
        ]),
        84532,
      ),
      500,
    );
  });

  it("planted: an address whose start the manifest does not state is red", () => {
    const defects = historyArchiveManifestDefects(
      manifest(
        [
          { chainId: 84532, addresses: [at(A, 101), at(B, 100)] },
          SOUND.chains[1]!,
        ],
        [seg(84532, 100, 900, [A, B]), SOUND.segments[2]!],
      ),
      REGISTRY,
    );
    assert.match(defects.join("\n"), /manifest start 101, registry start 100/);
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
      historyArchiveManifestDefects(manifest(SOUND.chains, [bad, SOUND.segments[2]!]), REGISTRY).join("\n"),
      /segment 0 .*incomplete record/,
    );
    const unsorted = seg(84532, 100, 900, [B, A]);
    assert.match(
      historyArchiveManifestDefects(manifest(SOUND.chains, [unsorted, SOUND.segments[2]!]), REGISTRY).join("\n"),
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

  it("the registry view covers every commercial EVM chain with each address and its start", () => {
    const registry = historyArchiveRegistry();
    assert.ok(registry.length >= 2);
    for (const chain of registry) {
      assert.ok(chain.indexFromBlock > 0);
      assert.ok(chain.addresses.length > 0);
      for (const entry of chain.addresses) assert.ok(entry.startBlock >= chain.indexFromBlock);
      assert.deepEqual(
        chain.addresses.map((a) => a.address),
        [...chain.addresses.map((a) => a.address)].sort(),
      );
      for (const entry of chain.addresses) assert.ok(entry.startBlock > 0);
    }
  });
});

describe("history archive registry changes", () => {
  const published = (
    addresses: readonly { address: string; startBlock: number }[],
    segments: HistoryArchiveSegmentRecord[],
  ) => manifest([{ chainId: 84532, addresses }], segments);

  it("a contract added: each published state passes and the next publication advances the cut", () => {
    const before = published([at(A, 100), at(B, 100)], [seg(84532, 100, 1000, [A, B])]);
    const registryBefore: HistoryArchiveRegistryChain[] = [{ chainId: 84532, indexFromBlock: 100, addresses: [at(A, 100), at(B, 100)] }];
    assert.deepEqual(historyArchiveManifestDefects(before, registryBefore), []);
    assert.equal(historyArchiveCut(before, 84532), 1000);

    const added: HistoryArchiveRegistryChain[] = [
      { chainId: 84532, indexFromBlock: 100, addresses: [at(A, 100), at(B, 100), at(C, 800)] },
    ];
    const covered = published(added[0]!.addresses, [
      seg(84532, 100, 1000, [A, B]),
      seg(84532, 800, 1000, [C]),
    ]);
    assert.deepEqual(historyArchiveManifestDefects(covered, added), []);
    assert.equal(historyArchiveCut(covered, 84532), 1000);

    const advanced = published(added[0]!.addresses, [
      ...covered.segments,
      seg(84532, 1001, 2000, [A, B, C]),
    ]);
    assert.deepEqual(historyArchiveManifestDefects(advanced, added), []);
    assert.equal(historyArchiveCut(advanced, 84532), 2000);
  });

  it("one contract replaced: the retired address does not freeze the cut", () => {
    const registry: HistoryArchiveRegistryChain[] = [{ chainId: 84532, indexFromBlock: 100, addresses: [at(A, 100), at(C, 100)] }];
    const replaced = published(registry[0]!.addresses, [
      seg(84532, 100, 1000, [A, B]),
      seg(84532, 100, 1000, [C]),
      seg(84532, 1001, 2000, [A, C]),
    ]);
    assert.deepEqual(historyArchiveManifestDefects(replaced, registry), []);
    assert.equal(historyArchiveCut(replaced, 84532), 2000);

    const next = published(registry[0]!.addresses, [...replaced.segments, seg(84532, 2001, 3000, [A, C])]);
    assert.deepEqual(historyArchiveManifestDefects(next, registry), []);
    assert.equal(historyArchiveCut(next, 84532), 3000);
  });

  it("a full redeploy with a later start: the new start has a cut and the next publication advances it", () => {
    const registry: HistoryArchiveRegistryChain[] = [{ chainId: 84532, indexFromBlock: 1500, addresses: [at(C, 1500), at(D, 1500)] }];
    const redeployed = published(registry[0]!.addresses, [
      seg(84532, 100, 1000, [A, B]),
      seg(84532, 1500, 2000, [C, D]),
    ]);
    assert.deepEqual(historyArchiveManifestDefects(redeployed, registry), []);
    assert.equal(historyArchiveCut(redeployed, 84532), 2000);

    const next = published(registry[0]!.addresses, [...redeployed.segments, seg(84532, 2001, 3000, [C, D])]);
    assert.deepEqual(historyArchiveManifestDefects(next, registry), []);
    assert.equal(historyArchiveCut(next, 84532), 3000);
  });
});
