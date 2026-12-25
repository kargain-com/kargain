/**
 * `pnpm history-archive:build --out <dir> [--seed <chainId>=<url>]...
 *   [--export <file>] [--chain <id>] [--to <block>] [--publish]`
 *
 * Maintainer command of ADR 0023 §g. Declarative: compares the registry with
 * the committed manifest and builds, per chain and address set, what is
 * missing from each address's covered end (or the chain start) to the newest
 * finalized block. A new address with an earlier start is the same case (§e).
 *
 * Sources: the production primaries, each only at or above the floor measured
 * in this run; below that floor, the seed endpoint given per chain (never
 * written into the repository). Before anything is published every segment
 * passes the one loader, the export passes its digest, and the seed check
 * holds against `ponder_rpc_cache_1`. Without `--publish` it builds, checks,
 * and prints a summary. `--chain` and `--to` narrow a build for recording;
 * they refuse `--publish`.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  HISTORY_ARCHIVE_MANIFEST,
  historyArchiveChainIds,
  historyArchiveCoveredEnd,
  historyArchiveCut,
} from "../../lib/history-archive/manifest.ts";
import type {
  HistoryArchiveDumpRecord,
  HistoryArchiveManifest,
  HistoryArchiveSegmentRecord,
} from "../../lib/history-archive/manifest.ts";
import { PRODUCTION_ERPC_UPSTREAM_TABLE } from "../../lib/architecture/erpc-upstream-config.ts";
import { commercialErpcGetLogsMaxAllowedRange } from "../../lib/architecture/erpc-writer-transport.ts";
import { probeErpcUpstreamTableForChain } from "../lib/ponder-rpc-probe.ts";
import {
  productionRowScanRange,
  assertLogsRefuseUnheldBlock,
  readBlock,
  readChainId,
  defaultSourceDeps,
  readScanProgress,
  readTagNumber,
  scanShare,
} from "./chain-source.ts";
import type { ScanProgressIdentity } from "./chain-source.ts";
import type { ChainSource } from "./chain-source.ts";
import {
  buildDump,
  HISTORY_ARCHIVE_DUMP_FORMAT_VERSION,
  HISTORY_ARCHIVE_DUMP_STORES,
  parseExport,
} from "./dump-format.ts";
import type { ExportContents } from "./dump-format.ts";
import { verifyDump } from "./dump-restore.ts";
import { historyArchiveManifestDefects } from "./manifest-check.ts";
import { seedCheckDefects } from "./seed-check.ts";
import { publishHistoryArchive } from "./publish.ts";
import { historyArchiveRegistry } from "./registry.ts";
import type { HistoryArchiveRegistryChain } from "./manifest-check.ts";
import {
  encodeSegment,
  HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION,
  loadSegment,
  parseQuantity,
  segmentRecordFor,
  sha256Hex,
} from "./segment-format.ts";
import type { RpcBlock, RpcLog } from "./segment-format.ts";

type BuiltAsset = { name: string; bytes: Buffer };

/** A source and the widest `eth_getLogs` range it accepts. */
type ScanSource = { source: ChainSource; range: number };

type ChainSummary = {
  chainId: number;
  primaries: { id: string; admitted: boolean; floor: number | null; detail?: string }[];
  source: string;
  floor: number;
  getLogsRange: number;
  finalized: number;
  end: number;
  segments: {
    fromBlock: number;
    toBlock: number;
    addresses: number;
    ranges: number;
    logs: number;
    blocks: number;
    fullBlockBytes: number;
    segmentBytes: number;
  }[];
  elapsedSeconds: number;
};

function parseSeeds(values: string[] | undefined): Map<number, string> {
  const seeds = new Map<number, string>();
  for (const value of values ?? []) {
    const eq = value.indexOf("=");
    const chainId = Number(value.slice(0, eq));
    if (eq <= 0 || !Number.isSafeInteger(chainId)) {
      throw new Error(`--seed expects <chainId>=<url>, got ${value}`);
    }
    seeds.set(chainId, value.slice(eq + 1));
  }
  return seeds;
}

/**
 * Production primaries admitted in this run, lowest measured floor first, each
 * with its own scan range ({@link productionRowScanRange}).
 */
async function measuredPrimaries(chainId: number): Promise<{
  chosen: ScanSource;
  admitted: ScanSource[];
  report: ChainSummary["primaries"];
}> {
  const primaries = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.filter((r) => r.role === "primary");
  const table = { ...PRODUCTION_ERPC_UPSTREAM_TABLE, upstreams: primaries };
  const probe = await probeErpcUpstreamTableForChain(chainId, { table });
  const report = probe.upstreams.map((u) => ({
    id: u.id,
    admitted: u.admitted,
    floor: u.admitted ? (u.measuredFloor ?? u.configuredFloor) : null,
    ...(u.detail ? { detail: u.detail } : {}),
  }));
  const admitted = probe.upstreams
    .filter((u) => u.admitted)
    .map((u) => {
      const row = primaries.find((r) => r.id === u.id)!;
      return {
        source: { label: u.id, url: u.url, floor: u.measuredFloor ?? u.configuredFloor },
        range: productionRowScanRange(row),
      };
    })
    .sort((a, b) => a.source.floor - b.source.floor);
  const chosen = admitted[0];
  if (!chosen) {
    throw new Error(`chain ${chainId}: no production primary was admitted in this run`);
  }
  return { chosen, admitted, report };
}

function sourceFor(n: number, primary: ChainSource, seed: ChainSource | undefined): ChainSource {
  if (n >= primary.floor) return primary;
  if (!seed) throw new Error(`block ${n} has no source`);
  return seed;
}

function scanProgressPath(out: string, chainId: number, from: number, sourceLabel: string): string {
  return join(out, `scan-${chainId}-${from}-${sourceLabel.replaceAll(" ", "-")}.json`);
}

/** End block already recorded for this chain, or `null` when no scan progress is present. */
export function recordedScanEnd(out: string, chainId: number): number | null {
  let names: string[] = [];
  try {
    names = readdirSync(out).filter((name) => name.startsWith(`scan-${chainId}-`) && name.endsWith(".json"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const ends = new Set<number>();
  for (const name of names) {
    const record = readScanProgress(join(out, name));
    if (record) ends.add(record.chainEnd);
  }
  if (ends.size === 0) return null;
  if (ends.size > 1) throw new Error(`chain ${chainId}: scan progress records more than one end block`);
  return [...ends][0]!;
}

async function admitScanSource(
  source: ChainSource,
  address: string,
): Promise<void> {
  await assertLogsRefuseUnheldBlock(source, address);
}

async function buildChain(opts: {
  chain: HistoryArchiveRegistryChain;
  manifest: HistoryArchiveManifest;
  seedUrl: string | undefined;
  to: number | undefined;
  out: string;
}): Promise<{ summary: ChainSummary; built: { contents: Buffer; record: Omit<HistoryArchiveSegmentRecord, "asset">; name: string }[] }> {
  const started = Date.now();
  const { chain, manifest } = opts;
  const measured = await measuredPrimaries(chain.chainId);
  const probeAddress = chain.addresses[0]?.address;
  if (!probeAddress) throw new Error(`chain ${chain.chainId}: the registry indexes no address`);
  let chosen = measured.chosen;
  const report = measured.report;
  for (const candidate of measured.admitted) {
    try {
      await admitScanSource(candidate.source, probeAddress);
      chosen = candidate;
      break;
    } catch (err) {
      const row = report.find((r) => r.id === candidate.source.label);
      if (row) {
        row.admitted = false;
        row.detail = err instanceof Error ? err.message : String(err);
      }
      if (candidate === measured.admitted[measured.admitted.length - 1]) throw err;
    }
  }
  const primary = chosen.source;
  const finalized = await readTagNumber(primary, "finalized");
  const recorded = recordedScanEnd(opts.out, chain.chainId);
  if (recorded !== null && opts.to !== undefined && opts.to !== recorded) {
    throw new Error(`chain ${chain.chainId}: scan progress ends at ${recorded}, not --to ${opts.to}`);
  }
  if (recorded !== null && recorded > finalized) {
    throw new Error(`chain ${chain.chainId}: scan progress ends at ${recorded}, past finalized ${finalized}`);
  }
  const end = recorded ?? (opts.to === undefined ? finalized : Math.min(opts.to, finalized));
  let seed: ChainSource | undefined;
  if (opts.seedUrl) {
    seed = { label: `seed ${chain.chainId}`, url: opts.seedUrl, floor: 0 };
    const seedChain = await readChainId(seed);
    if (seedChain !== chain.chainId) {
      throw new Error(`--seed for chain ${chain.chainId} answers chain ${seedChain}`);
    }
    await admitScanSource(seed, probeAddress);
  }

  const groups = new Map<number, string[]>();
  for (const entry of chain.addresses) {
    const covered = historyArchiveCoveredEnd(manifest, chain.chainId, entry.address, entry.startBlock);
    groups.set(covered, [...(groups.get(covered) ?? []), entry.address]);
  }

  const summary: ChainSummary = {
    chainId: chain.chainId,
    primaries: report,
    source: primary.label,
    floor: primary.floor,
    getLogsRange: chosen.range,
    finalized,
    end,
    segments: [],
    elapsedSeconds: 0,
  };
  const built: { contents: Buffer; record: Omit<HistoryArchiveSegmentRecord, "asset">; name: string }[] = [];

  for (const [covered, addresses] of [...groups].sort((a, b) => a[0] - b[0])) {
    const from = covered + 1;
    if (from > end) continue;
    if (from < primary.floor && !seed) {
      throw new Error(
        `chain ${chain.chainId}: blocks ${from}–${Math.min(end, primary.floor - 1)} lie below the measured floor ${primary.floor} of every admitted primary; pass --seed ${chain.chainId}=<url>`,
      );
    }
    const shares: (ScanSource & { from: number; to: number })[] = [];
    if (from < primary.floor) {
      const range = commercialErpcGetLogsMaxAllowedRange(chain.chainId);
      shares.push({ source: seed!, range, from, to: Math.min(end, primary.floor - 1) });
    }
    if (end >= primary.floor) {
      shares.push({ ...chosen, from: Math.max(from, primary.floor), to: end });
    }
    const logs: RpcLog[] = [];
    let ranges = 0;
    for (const share of shares) {
      const identity: ScanProgressIdentity = {
        chainId: chain.chainId,
        addresses,
        sourceUrl: share.source.url,
        from: share.from,
        end: share.to,
        chainEnd: end,
        range: share.range,
      };
      const scan = await scanShare(share.source, addresses, share.from, share.to, share.range, defaultSourceDeps, {
        path: scanProgressPath(opts.out, chain.chainId, share.from, share.source.label),
        identity,
        onWindow: (provenEnd, logCount) => {
          process.stderr.write(
            `${JSON.stringify({
              chainId: chain.chainId,
              addresses: addresses.length,
              from: share.from,
              provenEnd,
              to: share.to,
              logs: logCount,
            })}\n`,
          );
        },
      });
      logs.push(...scan.logs);
      ranges += scan.ranges;
    }
    const needed = new Set<number>([from, end]);
    for (const log of logs) needed.add(parseQuantity(log.blockNumber)!);
    const blocks: RpcBlock[] = [];
    let fullBlockBytes = 0;
    for (const n of [...needed].sort((a, b) => a - b)) {
      const block = await readBlock(sourceFor(n, primary, seed), n, true);
      fullBlockBytes += Buffer.byteLength(JSON.stringify(block));
      blocks.push(block);
    }
    const segment = {
      formatVersion: HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION,
      chainId: chain.chainId,
      fromBlock: from,
      toBlock: end,
      addresses,
      logs,
      blocks,
    };
    const contents = encodeSegment(segment);
    const record = segmentRecordFor(contents, segment);
    built.push({
      contents,
      record,
      name: `segment-${chain.chainId}-${from}-${end}-${record.sha256.slice(0, 12)}.json`,
    });
    summary.segments.push({
      fromBlock: from,
      toBlock: end,
      addresses: addresses.length,
      ranges,
      logs: logs.length,
      blocks: blocks.length,
      fullBlockBytes,
      segmentBytes: contents.length,
    });
  }
  summary.elapsedSeconds = Math.round((Date.now() - started) / 100) / 10;
  return { summary, built };
}

function releaseTag(shas: readonly string[]): string {
  return `history-archive-${sha256Hex(Buffer.from([...shas].sort().join("\n"))).slice(0, 12)}`;
}

/** Exit code of a build: 1 when the seed check or the manifest check has a defect. */
export function historyArchiveBuildExitCode(
  seedDefects: readonly string[],
  manifestDefects: readonly string[],
): 0 | 1 {
  return seedDefects.length > 0 || manifestDefects.length > 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      seed: { type: "string", multiple: true },
      export: { type: "string" },
      chain: { type: "string" },
      to: { type: "string" },
      publish: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (!values.out) throw new Error("--out <dir> is required");
  const out = resolve(values.out);
  const rel = relative(process.cwd(), out);
  if (!rel.startsWith("..") && !isAbsolute(rel)) {
    throw new Error("--out must be outside the repository");
  }
  const narrowed = values.chain !== undefined || values.to !== undefined;
  if (values.publish && narrowed) throw new Error("--chain and --to refuse --publish");
  if (values.publish && !values.export) throw new Error("--publish requires --export");
  const to = values.to === undefined ? undefined : Number(values.to);
  if (to !== undefined && !Number.isSafeInteger(to)) throw new Error("--to expects a block number");
  const seeds = parseSeeds(values.seed);
  const registry = historyArchiveRegistry().filter(
    (c) => values.chain === undefined || c.chainId === Number(values.chain),
  );
  if (registry.length === 0) throw new Error(`--chain ${values.chain} is not a commercial EVM chain`);

  const manifest = HISTORY_ARCHIVE_MANIFEST;
  mkdirSync(out, { recursive: true });
  const started = Date.now();
  const summaries: ChainSummary[] = [];
  const built: { contents: Buffer; record: Omit<HistoryArchiveSegmentRecord, "asset">; name: string }[] = [];
  for (const chain of registry) {
    const result = await buildChain({ chain, manifest, seedUrl: seeds.get(chain.chainId), to, out });
    summaries.push(result.summary);
    built.push(...result.built);
    process.stderr.write(`${JSON.stringify(result.summary)}\n`);
  }

  let exportContents: ExportContents | undefined;
  const dumps: { record: Omit<HistoryArchiveDumpRecord, "asset">; asset: BuiltAsset }[] = [];
  if (values.export) {
    exportContents = parseExport(readFileSync(values.export));
    for (const store of HISTORY_ARCHIVE_DUMP_STORES) {
      const bytes = buildDump(exportContents, store);
      const sha256 = sha256Hex(bytes);
      dumps.push({
        record: { store, formatVersion: HISTORY_ARCHIVE_DUMP_FORMAT_VERSION, byteSize: bytes.length, sha256 },
        asset: { name: `dump-${store}-${sha256.slice(0, 12)}.ndjson`, bytes },
      });
    }
  }

  const tag = releaseTag([...built.map((b) => b.record.sha256), ...dumps.map((d) => d.record.sha256)]);
  const segments: HistoryArchiveSegmentRecord[] = built.map((b) => ({
    ...b.record,
    asset: { tag, name: b.name },
  }));
  const builtChains = new Set(registry.map((c) => c.chainId));
  const candidate: HistoryArchiveManifest = {
    chains: [
      ...manifest.chains.filter((c) => !builtChains.has(c.chainId)),
      ...registry.map((c) => ({
        chainId: c.chainId,
        addresses: c.addresses.map((a) => ({ address: a.address, startBlock: a.startBlock })),
      })),
    ].sort((a, b) => a.chainId - b.chainId),
    segments: [...manifest.segments, ...segments],
    dumps: exportContents
      ? dumps.map((d) => ({ ...d.record, asset: { tag, name: d.asset.name } }))
      : manifest.dumps,
  };

  const loaded = built.map((b, i) => loadSegment(b.contents, segments[i]!));
  for (const d of dumps) {
    verifyDump(d.asset.bytes, { ...d.record, asset: { tag, name: d.asset.name } });
  }
  const checks: Record<string, unknown> = { segmentsLoaded: loaded.length };
  const seedDefects: string[] = [];
  if (exportContents) {
    const seed = seedCheckDefects(loaded, exportContents, registry);
    checks.seed = seed;
    seedDefects.push(...seed.defects);
  } else {
    checks.seed = "not checked";
    checks.dumps = "not checked";
  }
  const defects = historyArchiveManifestDefects(
    candidate,
    narrowed ? registry : historyArchiveRegistry(),
    { dumps: exportContents ? "required" : "not-checked" },
  );
  checks.manifestDefects = defects;

  for (const b of built) writeFileSync(join(out, b.name), b.contents);
  for (const name of readdirSync(out)) {
    if (name.startsWith("scan-") && name.endsWith(".json")) rmSync(join(out, name));
  }
  for (const d of dumps) writeFileSync(join(out, d.asset.name), d.asset.bytes);
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(candidate, null, 2)}\n`);

  const cuts: Record<string, number> = {};
  for (const chainId of historyArchiveChainIds(candidate)) {
    try {
      cuts[String(chainId)] = historyArchiveCut(candidate, chainId);
    } catch {
      continue;
    }
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        tag,
        out,
        chains: summaries,
        dumps: dumps.map((d) => d.record),
        cuts,
        checks,
        elapsedSeconds: Math.round((Date.now() - started) / 100) / 10,
        published: values.publish,
      },
      null,
      2,
    )}\n`,
  );

  const exitCode = historyArchiveBuildExitCode(seedDefects, defects);
  if (exitCode !== 0) {
    process.exitCode = exitCode;
    if (!values.publish) return;
    throw new Error(`check failed: ${[...seedDefects, ...defects].join("; ")}`);
  }
  if (!values.publish) return;
  if (built.length === 0) throw new Error("nothing to publish: the manifest already covers the registry");
  await publishHistoryArchive({
    tag,
    assets: [
      ...built.map((b) => ({ name: b.name, bytes: b.contents })),
      ...dumps.map((d) => d.asset),
    ],
    manifest: candidate,
    summary: summaries,
  });
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
