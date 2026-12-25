/**
 * Seed check of a history archive build (ADR 0023 §g), against the
 * `ponder_rpc_cache_1` rows of the export.
 */
import type { ExportContents } from "./dump-format.ts";
import type { HistoryArchiveRegistryChain } from "./manifest-check.ts";
import type { LoadedSegment } from "./segment-format.ts";

/**
 * Seed check (ADR 0023 §g): every cached log of an address indexed now, inside
 * a new segment, is in the archive, and the cached hash of every block that
 * holds such a log matches. A cached block that holds no compared log is not
 * compared: after a replacement it may belong to a contract that left the
 * registry. Refuses an empty comparison.
 */
export function seedCheckDefects(
  segments: readonly LoadedSegment[],
  cache: Pick<ExportContents, "cacheBlocks" | "cacheLogs">,
  registry: readonly HistoryArchiveRegistryChain[],
): { defects: string[]; comparedLogs: number; comparedBlocks: number } {
  const defects: string[] = [];
  let comparedLogs = 0;
  let comparedBlocks = 0;
  const registryAddresses = new Map(
    registry.map((r) => [r.chainId, new Set(r.addresses.map((a) => a.address))]),
  );
  const comparedBlockKeys = new Set<string>();
  for (const log of cache.cacheLogs) {
    const address = log.address.toLowerCase();
    if (!registryAddresses.get(log.chainId)?.has(address)) continue;
    const segment = segments.find(
      (s) =>
        s.record.chainId === log.chainId &&
        s.record.fromBlock <= log.blockNumber &&
        log.blockNumber <= s.record.toBlock &&
        s.record.addresses.includes(address),
    );
    if (!segment) continue;
    comparedLogs += 1;
    comparedBlockKeys.add(`${log.chainId}:${log.blockNumber}`);
    const held = segment.logs.find(
      (l) => l.blockNumber === log.blockNumber && l.logIndex === log.logIndex,
    );
    const same =
      held !== undefined &&
      held.address === address &&
      String(held.raw.blockHash).toLowerCase() === log.blockHash.toLowerCase() &&
      String(held.raw.transactionHash).toLowerCase() === log.transactionHash.toLowerCase() &&
      String(held.raw.data).toLowerCase() === log.data.toLowerCase() &&
      held.topics.length === log.topics.length &&
      held.topics.every((t, i) => t === log.topics[i]!.toLowerCase());
    if (!same) {
      defects.push(`chain ${log.chainId}: cached log ${log.blockNumber}/${log.logIndex} is not in the archive`);
    }
  }
  for (const block of cache.cacheBlocks) {
    if (!comparedBlockKeys.has(`${block.chainId}:${block.number}`)) continue;
    const segment = segments.find(
      (s) =>
        s.record.chainId === block.chainId &&
        s.record.fromBlock <= block.number &&
        block.number <= s.record.toBlock,
    );
    if (!segment) continue;
    comparedBlocks += 1;
    const held = segment.blocks.get(block.number);
    if (!held) {
      defects.push(`chain ${block.chainId}: cached block ${block.number} is not in the archive`);
    } else if (held.hash.toLowerCase() !== block.hash.toLowerCase()) {
      defects.push(`chain ${block.chainId}: cached block ${block.number} hash differs from the archive`);
    }
  }
  if (comparedLogs === 0) defects.push("seed check compared no cached log");
  return { defects, comparedLogs, comparedBlocks };
}
