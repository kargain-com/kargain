/**
 * `pnpm history-archive:build --out <dir> [--seed <chainId>=<url>]...
 *   [--export <file>] [--chain <id>] [--to <block>] [--publish]`
 *
 * Maintainer command of ADR 0023 §g. Declarative: compares the registry with
 * the committed manifest and builds, per chain, what is missing. The first
 * segment of a chain begins at the chain start and names every current
 * address. A later build reads a newly uncovered address from the chain start
 * through the current cut, and reads the range above that cut once for every
 * current address. Each block range of a chain is read at most once.
 *
 * Sources: the production primaries, each only at or above the floor measured
 * in this run; below that floor, the seed endpoint given per chain (never
 * written into the repository). Before anything is published every segment
 * passes the one loader, the export passes its digest, and the seed check
 * holds against `ponder_rpc_cache_1`. Without `--publish` it builds, checks,
 * and prints a summary. `--publish` reads that checked output, refuses a
 * mismatch, and uploads the same bytes. It does not scan. `--chain` and
 * `--to` narrow a build for recording; they refuse `--publish`.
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
  readTagNumber,
  scanShare,
} from "./chain-source.ts";
import type { ScanProgressIdentity } from "./chain-source.ts";
import type { ChainSource, SourceDeps } from "./chain-source.ts";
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
export type ScanSource = { source: ChainSource; range: number };

/** Primaries admitted for one chain in this run. */
export type MeasuredPrimaries = {
  chosen: ScanSource;
  admitted: ScanSource[];
  report: ChainSummary["primaries"];
};

/** Assets a publication uploads. The command line hands them to `publishHistoryArchive`. */
export type HistoryArchivePublishRequest = {
  tag: string;
  assets: readonly { name: string; bytes: Buffer }[];
  manifest: HistoryArchiveManifest;
  summary: unknown;
};

/** Injected sources and fetch for an offline build. The command line uses the live defaults. */
export type HistoryArchiveBuildDeps = {
  measurePrimaries?: (chainId: number) => Promise<MeasuredPrimaries>;
  sourceDeps?: SourceDeps;
  registry?: HistoryArchiveRegistryChain[];
  manifest?: HistoryArchiveManifest;
  publish?: (request: HistoryArchivePublishRequest) => Promise<void>;
};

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

function scanProgressPath(out: string, chainId: number, from: number, end: number): string {
  return join(out, `scan-${chainId}-${from}-${end}.json`);
}

function scanEndPath(out: string, chainId: number): string {
  return join(out, `scan-end-${chainId}.json`);
}

/** End block already recorded for this chain, or `null` when no build end is present. */
export function recordedScanEnd(out: string, chainId: number): number | null {
  let text: string;
  try {
    text = readFileSync(scanEndPath(out, chainId), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const record = JSON.parse(text) as { chainId?: unknown; end?: unknown };
  if (record.chainId !== chainId || !Number.isSafeInteger(record.end)) {
    throw new Error(`chain ${chainId}: scan end record is incomplete`);
  }
  return record.end as number;
}

function writeScanEnd(out: string, chainId: number, end: number): void {
  writeFileSync(scanEndPath(out, chainId), `${JSON.stringify({ chainId, end })}\n`);
}

/** Ranges this build still has to read. Each block range of the chain appears once. */
function scanJobs(
  chain: HistoryArchiveRegistryChain,
  manifest: HistoryArchiveManifest,
  end: number,
): { from: number; to: number; addresses: string[] }[] {
  const current = chain.addresses.map((entry) => entry.address);
  const covered = chain.addresses.map((entry) => ({
    address: entry.address,
    startBlock: entry.startBlock,
    end: historyArchiveCoveredEnd(manifest, chain.chainId, entry.address, entry.startBlock),
  }));
  const anchored = covered.filter((row) => row.end >= row.startBlock);
  if (anchored.length === 0) {
    if (chain.indexFromBlock > end) return [];
    return [{ from: chain.indexFromBlock, to: end, addresses: current }];
  }
  const cut = Math.min(...anchored.map((row) => row.end));
  const jobs: { from: number; to: number; addresses: string[] }[] = [];
  const missing = covered.filter((row) => row.end < cut).map((row) => row.address);
  const fillTo = Math.min(cut, end);
  if (missing.length > 0 && chain.indexFromBlock <= fillTo) {
    jobs.push({ from: chain.indexFromBlock, to: fillTo, addresses: missing });
  }
  if (end > cut) jobs.push({ from: cut + 1, to: end, addresses: current });
  return jobs;
}

async function admitScanSource(
  source: ChainSource,
  address: string,
  deps: SourceDeps,
): Promise<void> {
  await assertLogsRefuseUnheldBlock(source, address, deps);
}

async function buildChain(opts: {
  chain: HistoryArchiveRegistryChain;
  manifest: HistoryArchiveManifest;
  seedUrl: string | undefined;
  to: number | undefined;
  out: string;
  measurePrimaries: (chainId: number) => Promise<MeasuredPrimaries>;
  sourceDeps: SourceDeps;
}): Promise<{ summary: ChainSummary; built: { contents: Buffer; record: Omit<HistoryArchiveSegmentRecord, "asset">; name: string }[] }> {
  const started = Date.now();
  const { chain, manifest, sourceDeps } = opts;
  const measured = await opts.measurePrimaries(chain.chainId);
  const probeAddress = chain.addresses[0]?.address;
  if (!probeAddress) throw new Error(`chain ${chain.chainId}: the registry indexes no address`);
  let chosen = measured.chosen;
  const report = measured.report;
  for (const candidate of measured.admitted) {
    try {
      await admitScanSource(candidate.source, probeAddress, sourceDeps);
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
  const finalized = await readTagNumber(primary, "finalized", sourceDeps);
  const recorded = recordedScanEnd(opts.out, chain.chainId);
  if (recorded !== null && opts.to !== undefined && opts.to !== recorded) {
    throw new Error(`chain ${chain.chainId}: scan progress ends at ${recorded}, not --to ${opts.to}`);
  }
  if (recorded !== null && recorded > finalized) {
    throw new Error(`chain ${chain.chainId}: scan progress ends at ${recorded}, past finalized ${finalized}`);
  }
  const end = recorded ?? (opts.to === undefined ? finalized : Math.min(opts.to, finalized));
  if (recorded === null) writeScanEnd(opts.out, chain.chainId, end);
  let seed: ChainSource | undefined;
  if (opts.seedUrl) {
    seed = { label: `seed ${chain.chainId}`, url: opts.seedUrl, floor: 0 };
    const seedChain = await readChainId(seed, sourceDeps);
    if (seedChain !== chain.chainId) {
      throw new Error(`--seed for chain ${chain.chainId} answers chain ${seedChain}`);
    }
    await admitScanSource(seed, probeAddress, sourceDeps);
  }

  const jobs = scanJobs(chain, manifest, end);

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

  for (const job of jobs) {
    const from = job.from;
    const addresses = job.addresses;
    const jobEnd = job.to;
    if (from > jobEnd) continue;
    if (from < primary.floor && !seed) {
      throw new Error(
        `chain ${chain.chainId}: blocks ${from}–${Math.min(jobEnd, primary.floor - 1)} lie below the measured floor ${primary.floor} of every admitted primary; pass --seed ${chain.chainId}=<url>`,
      );
    }
    const shares: (ScanSource & { from: number; to: number })[] = [];
    if (from < primary.floor) {
      const range = commercialErpcGetLogsMaxAllowedRange(chain.chainId);
      shares.push({ source: seed!, range, from, to: Math.min(jobEnd, primary.floor - 1) });
    }
    if (jobEnd >= primary.floor) {
      shares.push({ ...chosen, from: Math.max(from, primary.floor), to: jobEnd });
    }
    let logs: RpcLog[] = [];
    let ranges = 0;
    const identity: ScanProgressIdentity = {
      chainId: chain.chainId,
      addresses,
      from,
      end: jobEnd,
    };
    const progressPath = scanProgressPath(opts.out, chain.chainId, from, jobEnd);
    for (const share of shares) {
      const scan = await scanShare(share.source, addresses, share.from, share.to, share.range, sourceDeps, {
        path: progressPath,
        identity,
        onWindow: (provenEnd, logCount) => {
          process.stderr.write(
            `${JSON.stringify({
              chainId: chain.chainId,
              addresses: addresses.length,
              from,
              provenEnd,
              to: jobEnd,
              logs: logCount,
            })}\n`,
          );
        },
      });
      // Each share returns the logs and windows already proven for this range.
      logs = scan.logs;
      ranges = scan.ranges;
    }
    const needed = new Set<number>([from, jobEnd]);
    for (const log of logs) needed.add(parseQuantity(log.blockNumber)!);
    const blocks: RpcBlock[] = [];
    let fullBlockBytes = 0;
    for (const n of [...needed].sort((a, b) => a - b)) {
      const block = await readBlock(sourceFor(n, primary, seed), n, true, sourceDeps);
      fullBlockBytes += Buffer.byteLength(JSON.stringify(block));
      blocks.push(block);
    }
    const segment = {
      formatVersion: HISTORY_ARCHIVE_SEGMENT_FORMAT_VERSION,
      chainId: chain.chainId,
      fromBlock: from,
      toBlock: jobEnd,
      addresses,
      logs,
      blocks,
    };
    const contents = encodeSegment(segment);
    const record = segmentRecordFor(contents, segment);
    built.push({
      contents,
      record,
      name: `segment-${chain.chainId}-${from}-${jobEnd}-${record.sha256.slice(0, 12)}.json`,
    });
    summary.segments.push({
      fromBlock: from,
      toBlock: jobEnd,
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

export type HistoryArchiveBuildRequest = {
  out: string;
  seeds: ReadonlyMap<number, string>;
  exportPath?: string;
  chainId?: number;
  to?: number;
  publish?: boolean;
  deps?: HistoryArchiveBuildDeps;
};

function sameSegment(a: HistoryArchiveSegmentRecord, b: HistoryArchiveSegmentRecord): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Publish the checked output in `--out`. Makes no chain request. */
async function publishCheckedOutput(request: HistoryArchiveBuildRequest): Promise<0> {
  const out = request.out;
  if (!request.exportPath) throw new Error("--publish requires --export");
  const registry = request.deps?.registry ?? historyArchiveRegistry();
  const committed = request.deps?.manifest ?? HISTORY_ARCHIVE_MANIFEST;
  let candidate: HistoryArchiveManifest;
  try {
    candidate = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as HistoryArchiveManifest;
  } catch (err) {
    throw new Error(`publish refused: ${join(out, "manifest.json")} was not read: ${err instanceof Error ? err.message : String(err)}`);
  }

  const assets: { name: string; bytes: Buffer }[] = [];
  const loaded = [];
  for (const record of candidate.segments) {
    const path = join(out, record.asset.name);
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch (err) {
      throw new Error(`publish refused: ${record.asset.name} was not read: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (bytes.length !== record.byteSize || sha256Hex(bytes) !== record.sha256) {
      throw new Error(`publish refused: ${record.asset.name} does not match its manifest digest`);
    }
    loaded.push(loadSegment(bytes, record));
    assets.push({ name: record.asset.name, bytes });
  }
  for (const record of candidate.dumps) {
    const path = join(out, record.asset.name);
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch (err) {
      throw new Error(`publish refused: ${record.asset.name} was not read: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (bytes.length !== record.byteSize || sha256Hex(bytes) !== record.sha256) {
      throw new Error(`publish refused: ${record.asset.name} does not match its manifest digest`);
    }
    verifyDump(bytes, record);
    assets.push({ name: record.asset.name, bytes });
  }

  for (const old of committed.segments) {
    const held = candidate.segments.find((segment) => sameSegment(segment, old));
    if (!held) throw new Error(`publish refused: committed segment ${old.asset.name} is missing or changed`);
  }

  const exportContents = parseExport(readFileSync(request.exportPath));
  const committedShas = new Set(committed.segments.map((segment) => segment.sha256));
  const fresh = loaded.filter((segment) => !committedShas.has(segment.record.sha256));
  const seed = seedCheckDefects(fresh, exportContents, registry);
  const defects = [
    ...seed.defects,
    ...historyArchiveManifestDefects(candidate, registry, { dumps: "required" }),
  ];
  if (defects.length > 0) throw new Error(`check failed: ${defects.join("; ")}`);
  if (fresh.length === 0) throw new Error("nothing to publish: the manifest already covers the registry");

  const tags = new Set(
    [...candidate.segments, ...candidate.dumps].map((record) => record.asset.tag),
  );
  if (tags.size !== 1) throw new Error("publish refused: the output manifest names more than one release tag");
  const tag = [...tags][0]!;
  process.stdout.write(
    `${JSON.stringify({ tag, out, cuts: Object.fromEntries(historyArchiveChainIds(candidate).map((chainId) => [String(chainId), historyArchiveCut(candidate, chainId)])), published: true }, null, 2)}\n`,
  );
  await (request.deps?.publish ?? publishHistoryArchive)({
    tag,
    assets,
    manifest: candidate,
    summary: candidate,
  });
  return 0;
}

/** Build, check, and write the archive output. Returns the process exit code. */
export async function runHistoryArchiveBuild(request: HistoryArchiveBuildRequest): Promise<0 | 1> {
  const out = request.out;
  const narrowed = request.chainId !== undefined || request.to !== undefined;
  if (request.publish && narrowed) throw new Error("--chain and --to refuse --publish");
  if (request.publish && !request.exportPath) throw new Error("--publish requires --export");
  if (request.publish) return publishCheckedOutput(request);
  const to = request.to;
  const seeds = request.seeds;
  const registry = (request.deps?.registry ?? historyArchiveRegistry()).filter(
    (c) => request.chainId === undefined || c.chainId === request.chainId,
  );
  if (registry.length === 0) throw new Error(`--chain ${request.chainId} is not a commercial EVM chain`);

  const manifest = request.deps?.manifest ?? HISTORY_ARCHIVE_MANIFEST;
  const measure = request.deps?.measurePrimaries ?? measuredPrimaries;
  const sourceDeps = request.deps?.sourceDeps ?? defaultSourceDeps;
  mkdirSync(out, { recursive: true });
  const started = Date.now();
  const summaries: ChainSummary[] = [];
  const built: { contents: Buffer; record: Omit<HistoryArchiveSegmentRecord, "asset">; name: string }[] = [];
  for (const chain of registry) {
    const result = await buildChain({
      chain,
      manifest,
      seedUrl: seeds.get(chain.chainId),
      to,
      out,
      measurePrimaries: measure,
      sourceDeps,
    });
    summaries.push(result.summary);
    built.push(...result.built);
    process.stderr.write(`${JSON.stringify(result.summary)}\n`);
  }

  let exportContents: ExportContents | undefined;
  const dumps: { record: Omit<HistoryArchiveDumpRecord, "asset">; asset: BuiltAsset }[] = [];
  if (request.exportPath) {
    exportContents = parseExport(readFileSync(request.exportPath));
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
    narrowed ? registry : (request.deps?.registry ?? historyArchiveRegistry()),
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
        published: false,
      },
      null,
      2,
    )}\n`,
  );

  return historyArchiveBuildExitCode(seedDefects, defects);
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
  const to = values.to === undefined ? undefined : Number(values.to);
  if (to !== undefined && !Number.isSafeInteger(to)) throw new Error("--to expects a block number");
  const chainId = values.chain === undefined ? undefined : Number(values.chain);
  if (chainId !== undefined && !Number.isSafeInteger(chainId)) throw new Error("--chain expects a chain id");
  const exitCode = await runHistoryArchiveBuild({
    out,
    seeds: parseSeeds(values.seed),
    exportPath: values.export,
    chainId,
    to,
    publish: values.publish,
  });
  if (exitCode !== 0) process.exitCode = exitCode;
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
