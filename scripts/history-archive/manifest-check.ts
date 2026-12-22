/**
 * Publication rules of the history archive manifest (ADR 0023 §b, §e, §f).
 * Held by the manifest policy test in CI and by the build command before it
 * publishes. Pure: the registry view is an argument.
 */
import {
  historyArchiveChainAddresses,
  historyArchiveChainIds,
  historyArchiveChainStart,
  historyArchiveCoveredEnd,
  historyArchiveCut,
} from "../../lib/history-archive/manifest.ts";
import type {
  HistoryArchiveAsset,
  HistoryArchiveManifest,
} from "../../lib/history-archive/manifest.ts";
import { HISTORY_ARCHIVE_DUMP_STORES } from "./dump-format.ts";

/** What the registry says one commercial EVM chain indexes. */
export type HistoryArchiveRegistryChain = {
  chainId: number;
  startBlock: number;
  addresses: readonly string[];
};

const HEX_ADDRESS = /^0x[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const isPositiveInt = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) > 0;
const isBlock = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 0;

function assetDefect(asset: HistoryArchiveAsset | undefined): boolean {
  return (
    !asset ||
    typeof asset.tag !== "string" ||
    asset.tag.length === 0 ||
    typeof asset.name !== "string" ||
    asset.name.length === 0
  );
}

export function historyArchiveManifestIsEmpty(manifest: HistoryArchiveManifest): boolean {
  return manifest.segments.length === 0 && manifest.dumps.length === 0;
}

/** Every rule the manifest must hold once a segment exists. Empty = sound. */
export function historyArchiveManifestDefects(
  manifest: HistoryArchiveManifest,
  registry: readonly HistoryArchiveRegistryChain[],
): string[] {
  const defects: string[] = [];

  manifest.segments.forEach((s, i) => {
    const label = `segment ${i} (${s.asset?.name ?? "no asset"})`;
    const sortedUnique =
      Array.isArray(s.addresses) &&
      s.addresses.length > 0 &&
      s.addresses.every((a, j) => HEX_ADDRESS.test(a) && (j === 0 || s.addresses[j - 1]! < a));
    if (
      !isPositiveInt(s.chainId) ||
      !isBlock(s.fromBlock) ||
      !isBlock(s.toBlock) ||
      s.fromBlock > s.toBlock ||
      !sortedUnique ||
      !isPositiveInt(s.formatVersion) ||
      !isPositiveInt(s.byteSize) ||
      typeof s.sha256 !== "string" ||
      !SHA256.test(s.sha256) ||
      assetDefect(s.asset)
    ) {
      defects.push(`${label}: incomplete record`);
    }
  });

  manifest.dumps.forEach((d, i) => {
    if (
      !HISTORY_ARCHIVE_DUMP_STORES.includes(d.store) ||
      !isPositiveInt(d.formatVersion) ||
      !isPositiveInt(d.byteSize) ||
      typeof d.sha256 !== "string" ||
      !SHA256.test(d.sha256) ||
      assetDefect(d.asset)
    ) {
      defects.push(`dump ${i} (${d.asset?.name ?? "no asset"}): incomplete record`);
    }
  });
  if (manifest.segments.length > 0) {
    for (const store of HISTORY_ARCHIVE_DUMP_STORES) {
      const n = manifest.dumps.filter((d) => d.store === store).length;
      if (n !== 1) defects.push(`dumps: ${n} records for ${store}, expected 1`);
    }
  }

  const registryChains = new Map(registry.map((r) => [r.chainId, r]));
  for (const chainId of historyArchiveChainIds(manifest)) {
    if (!registryChains.has(chainId)) {
      defects.push(`chain ${chainId}: segments for a chain that is not a commercial EVM chain`);
    }
    for (const address of historyArchiveChainAddresses(manifest, chainId)) {
      const ranges = manifest.segments
        .filter((s) => s.chainId === chainId && s.addresses.includes(address))
        .sort((a, b) => a.fromBlock - b.fromBlock);
      for (let i = 1; i < ranges.length; i += 1) {
        if (ranges[i]!.fromBlock <= ranges[i - 1]!.toBlock) {
          defects.push(
            `chain ${chainId} address ${address}: ranges ${ranges[i - 1]!.fromBlock}–${ranges[i - 1]!.toBlock} and ${ranges[i]!.fromBlock}–${ranges[i]!.toBlock} overlap`,
          );
        }
      }
    }
  }

  if (manifest.segments.length === 0) return defects;

  for (const chain of registry) {
    let cut: number;
    try {
      cut = historyArchiveCut(manifest, chain.chainId);
    } catch (err) {
      defects.push(`chain ${chain.chainId}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const start = historyArchiveChainStart(manifest, chain.chainId);
    if (start !== chain.startBlock) {
      defects.push(`chain ${chain.chainId}: archive starts at ${start}, registry start is ${chain.startBlock}`);
    }
    for (const address of chain.addresses) {
      const end = historyArchiveCoveredEnd(manifest, chain.chainId, address, chain.startBlock);
      if (end < cut) {
        defects.push(
          `chain ${chain.chainId} address ${address.toLowerCase()}: covered from ${chain.startBlock} only through ${end}, cut is ${cut}`,
        );
      }
    }
  }
  return defects;
}
