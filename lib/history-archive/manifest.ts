/**
 * Sole owner of the Kargain history archive manifest (ADR 0023 §f): the
 * segment list, the dump records of the newest publication, and the cut per
 * chain. The manifest in git is the trust anchor; restore checks every byte
 * against these records before the archive serves.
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

export type HistoryArchiveManifest = {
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
 * Lowest block any segment of the chain starts at. Every address of the chain
 * is covered from this block. Throws when the chain has no segment.
 */
export function historyArchiveChainStart(
  manifest: HistoryArchiveManifest,
  chainId: number,
): number {
  const segments = chainSegments(manifest, chainId);
  if (segments.length === 0) {
    throw new Error(`history archive: chain ${chainId} has no segment`);
  }
  return segments[0]!.fromBlock;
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

/** Every address any segment of the chain names, sorted. */
export function historyArchiveChainAddresses(
  manifest: HistoryArchiveManifest,
  chainId: number,
): string[] {
  const out = new Set<string>();
  for (const segment of chainSegments(manifest, chainId)) {
    for (const address of segment.addresses) out.add(address);
  }
  return [...out].sort();
}

/**
 * Newest cut of a chain: the last block up to which every address of the
 * chain is covered from the chain start with no gap. A chain without that
 * coverage has no cut, and the lookup throws.
 */
export function historyArchiveCut(
  manifest: HistoryArchiveManifest,
  chainId: number,
): number {
  const start = historyArchiveChainStart(manifest, chainId);
  let cut = Number.POSITIVE_INFINITY;
  for (const address of historyArchiveChainAddresses(manifest, chainId)) {
    const end = historyArchiveCoveredEnd(manifest, chainId, address, start);
    if (end < cut) cut = end;
  }
  if (!Number.isFinite(cut) || cut < start) {
    throw new Error(
      `history archive: chain ${chainId} has no cut (an address is not covered from block ${start})`,
    );
  }
  return cut;
}

/** Chain ids that hold at least one segment, ascending. */
export function historyArchiveChainIds(
  manifest: HistoryArchiveManifest,
): number[] {
  return [...new Set(manifest.segments.map((s) => s.chainId))].sort(
    (a, b) => a - b,
  );
}

export const HISTORY_ARCHIVE_MANIFEST: HistoryArchiveManifest = {
  "segments": [],
  "dumps": []
};
