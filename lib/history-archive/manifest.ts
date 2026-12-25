/**
 * Sole owner of the Kargain history archive manifest (ADR 0023 §f): the
 * segment list, the dump records of the newest publication, the addresses
 * indexed now with the start block of each, and the cut per chain. The
 * manifest in git is the trust anchor; restore checks every byte against
 * these records before the archive serves.
 *
 * This file imports nothing, so the eRPC TypeScript entry can mount it as one
 * more file. `pnpm history-archive:build --publish` rewrites the literal at
 * the end of the file and nothing else.
 */

/** A public release asset of this repository. */
export type HistoryArchiveAsset = {
  tag: string;
  name: string;
};

/** One immutable segment (ADR 0023 §b). Range bounds are inclusive. */
export type HistoryArchiveSegmentRecord = {
  chainId: number;
  fromBlock: number;
  toBlock: number;
  /** Lowercase hex addresses the segment was built for, sorted. */
  addresses: readonly string[];
  formatVersion: number;
  byteSize: number;
  /** Lowercase hex SHA-256 of the asset bytes. */
  sha256: string;
  asset: HistoryArchiveAsset;
};

export type HistoryArchiveDumpStore = "kargain_svm_raw" | "kargain_metadata";

/** One store dump of the newest publication (ADR 0023 §f correction 2026-12-22). */
export type HistoryArchiveDumpRecord = {
  store: HistoryArchiveDumpStore;
  formatVersion: number;
  byteSize: number;
  sha256: string;
  asset: HistoryArchiveAsset;
};

/** One address indexed now, with the block Ponder starts it from (ADR 0023 §e and §f, correction 2026-12-25). */
export type HistoryArchiveIndexedAddress = {
  /** Lowercase hex. */
  address: string;
  startBlock: number;
};

/**
 * The addresses indexed now on one chain, written by publication from the
 * registry. Only these addresses bound the cut. An address that left the
 * registry keeps its segments; they no longer bound the cut.
 */
export type HistoryArchiveChainRecord = {
  chainId: number;
  /** Sorted by address. */
  addresses: readonly HistoryArchiveIndexedAddress[];
};

export type HistoryArchiveManifest = {
  chains: readonly HistoryArchiveChainRecord[];
  segments: readonly HistoryArchiveSegmentRecord[];
  dumps: readonly HistoryArchiveDumpRecord[];
};

function chainSegments(
  manifest: HistoryArchiveManifest,
  chainId: number,
): HistoryArchiveSegmentRecord[] {
  return manifest.segments
    .filter((s) => s.chainId === chainId)
    .sort((a, b) => a.fromBlock - b.fromBlock || a.toBlock - b.toBlock);
}

/**
 * Last block up to which `address` is covered without a gap from `fromBlock`,
 * or `fromBlock - 1` when the first block is not covered.
 */
export function historyArchiveCoveredEnd(
  manifest: HistoryArchiveManifest,
  chainId: number,
  address: string,
  fromBlock: number,
): number {
  const needle = address.toLowerCase();
  let end = fromBlock - 1;
  for (const segment of chainSegments(manifest, chainId)) {
    if (!segment.addresses.includes(needle)) continue;
    if (segment.fromBlock > end + 1) break;
    if (segment.toBlock > end) end = segment.toBlock;
  }
  return end;
}

/** The chain record of `chainId`, or undefined when the manifest states none. */
export function historyArchiveChain(
  manifest: HistoryArchiveManifest,
  chainId: number,
): HistoryArchiveChainRecord | undefined {
  return manifest.chains.find((c) => c.chainId === chainId);
}

/**
 * Newest cut of a chain: the last block up to which every address indexed now
 * is covered from its own start with no gap. An address that is not in the
 * chain record does not bound the cut. A chain without that coverage has no
 * cut, and the lookup throws.
 */
export function historyArchiveCut(
  manifest: HistoryArchiveManifest,
  chainId: number,
): number {
  const chain = historyArchiveChain(manifest, chainId);
  if (!chain || chain.addresses.length === 0) {
    throw new Error(`history archive: chain ${chainId} has no cut (the manifest states no indexed address)`);
  }
  let cut = Number.POSITIVE_INFINITY;
  let floor = 0;
  for (const entry of chain.addresses) {
    const end = historyArchiveCoveredEnd(manifest, chainId, entry.address, entry.startBlock);
    if (end < entry.startBlock) {
      throw new Error(
        `history archive: chain ${chainId} has no cut (${entry.address} is not covered from block ${entry.startBlock})`,
      );
    }
    if (end < cut) cut = end;
    if (entry.startBlock > floor) floor = entry.startBlock;
  }
  if (!Number.isFinite(cut) || cut < floor) {
    throw new Error(`history archive: chain ${chainId} has no cut`);
  }
  return cut;
}

/** Chain ids the manifest states, ascending. */
export function historyArchiveChainIds(
  manifest: HistoryArchiveManifest,
): number[] {
  return [...new Set(manifest.chains.map((c) => c.chainId))].sort((a, b) => a - b);
}

export const HISTORY_ARCHIVE_MANIFEST: HistoryArchiveManifest = {
  "chains": [],
  "segments": [],
  "dumps": []
};
