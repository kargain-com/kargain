/**
 * Closing build test (PR #176): the real build, emulated sources, and the
 * real registry view of both commercial EVM chains. The output then starts
 * the real server, and the deploy probe reads it. Publication reads that
 * output. No network.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { PRODUCTION_ERPC_UPSTREAM_TABLE } from "../lib/architecture/erpc-upstream-config.ts";
import { commercialErpcGetLogsMaxAllowedRange } from "../lib/architecture/erpc-writer-transport.ts";
import type { HistoryArchiveManifest } from "../lib/history-archive/manifest.ts";
import { historyArchiveCut } from "../lib/history-archive/manifest.ts";
import { commercialIndexFromBlock } from "../scripts/lib/ponder-env.ts";
import { probeErpcEndToEnd } from "../scripts/lib/ponder-rpc-probe.ts";
import { productionRowScanRange } from "../scripts/history-archive/chain-source.ts";
import type { SourceDeps } from "../scripts/history-archive/chain-source.ts";
import { runHistoryArchiveBuild } from "../scripts/history-archive/build.ts";
import type { HistoryArchivePublishRequest, MeasuredPrimaries } from "../scripts/history-archive/build.ts";
import {
  DigestedNdjsonWriter,
  HISTORY_ARCHIVE_EXPORT_FORMAT,
  HISTORY_ARCHIVE_EXPORT_FORMAT_VERSION,
} from "../scripts/history-archive/dump-format.ts";
import { historyArchiveRegistry } from "../scripts/history-archive/registry.ts";
import { parseQuantity, sha256Hex } from "../scripts/history-archive/segment-format.ts";
import {
  historyArchiveAssetUrl,
  restoreServedSet,
} from "../scripts/history-archive/served-set.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "scripts/history-archive/server.ts");

const TO = 46_129_720;
const FLOOR_BEFORE = new Map<number, number>([
  [84532, 46_122_000],
  [11155111, 11_593_200],
]);
const FLOOR_AFTER = new Map<number, number>([
  [84532, 46_123_000],
  [11155111, 11_593_400],
]);

type ChainEmulation = {
  chainId: number;
  latest: number;
  finalized: number;
  logAddress: string;
  logBlock: number;
};

function hashOf(n: number): string {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

function blockOf(n: number, full: boolean) {
  return {
    number: `0x${n.toString(16)}`,
    hash: hashOf(n),
    transactions: full ? [] : [],
  };
}

function chainOfUrl(url: string): number {
  const id = Number(new URL(url).hostname.split(".")[0]);
  if (!Number.isSafeInteger(id)) throw new Error(`emulated url has no chain: ${url}`);
  return id;
}

function sourceUrl(chainId: number, role: string): string {
  return `http://${chainId}.${role}.invalid`;
}

describe("history archive build drive", () => {
  it("reads each chain range once, starts at the chain start, resumes after a moved floor, publishes the checked output, publishes again after the head moves and after a replaced contract, and answers the deploy probe", async () => {
    const registry = historyArchiveRegistry();
    assert.equal(registry.length, 2);
    const chains = new Map<number, ChainEmulation>();
    for (const chain of registry) {
      const start = commercialIndexFromBlock(chain.chainId);
      const window = commercialErpcGetLogsMaxAllowedRange(chain.chainId);
      const end = Math.min(TO, start + window + 20);
      chains.set(chain.chainId, {
        chainId: chain.chainId,
        latest: end + 64,
        finalized: end,
        logAddress: chain.addresses[0]!.address,
        logBlock: start + 1,
      });
    }

    const defects: string[] = [];
    const hits = new Map<number, Map<number, number>>();
    let scanLogs = 0;
    let interruptAfter = Number.POSITIVE_INFINITY;
    const continuedFrom = new Map<number, number>();
    const provenTo = new Map<number, number>();

    const fetchFor = (countScan: boolean): typeof globalThis.fetch =>
      (async (url: string | URL, init?: RequestInit) => {
        const chain = chains.get(chainOfUrl(String(url)));
        if (!chain) throw new Error(`no emulated chain for ${String(url)}`);
        const parsed = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
        const answer = (result: unknown) =>
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
        const refuse = (message: string) =>
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message } }), { status: 200 });

        if (parsed.method === "eth_chainId") return answer(`0x${chain.chainId.toString(16)}`);
        if (parsed.method === "eth_getBlockByNumber") {
          const tag = parsed.params[0];
          const full = parsed.params[1] === true;
          if (tag === "latest") return answer(blockOf(chain.latest, full));
          if (tag === "finalized") return answer(blockOf(chain.finalized, full));
          const n = parseQuantity(tag);
          if (n === null || n > chain.latest) return answer(null);
          return answer(blockOf(n, full));
        }
        if (parsed.method === "eth_getLogs") {
          const filter = parsed.params[0] as { address?: string[]; fromBlock: string; toBlock: string };
          const from = parseQuantity(filter.fromBlock);
          const to = parseQuantity(filter.toBlock);
          if (from === null || to === null) return refuse("bad range");
          if (from > chain.latest || to > chain.latest) {
            return refuse("block is beyond the latest block of this node");
          }
          if (from <= chain.finalized) {
            if (countScan) {
              scanLogs += 1;
              if (scanLogs > interruptAfter) throw new Error("interrupted");
              provenTo.set(chain.chainId, to);
              const perChain = hits.get(chain.chainId) ?? new Map<number, number>();
              hits.set(chain.chainId, perChain);
              for (let n = from; n <= to; n += 1) perChain.set(n, (perChain.get(n) ?? 0) + 1);
            } else {
              const seen = continuedFrom.get(chain.chainId);
              if (seen === undefined || from < seen) continuedFrom.set(chain.chainId, from);
            }
          }
          const wanted = new Set((filter.address ?? []).map((a) => a.toLowerCase()));
          const logs =
            wanted.has(chain.logAddress) && chain.logBlock >= from && chain.logBlock <= to
              ? [
                  {
                    address: chain.logAddress,
                    blockNumber: `0x${chain.logBlock.toString(16)}`,
                    blockHash: hashOf(chain.logBlock),
                    transactionHash: `0x${"c".repeat(64)}`,
                    logIndex: "0x0",
                    topics: [],
                    data: "0x",
                    removed: false,
                  },
                ]
              : [];
          return answer(logs);
        }
        return refuse(`unexpected ${parsed.method}`);
      }) as typeof globalThis.fetch;

    const depsOf = (countScan: boolean): SourceDeps => ({
      fetch: fetchFor(countScan),
      delay: async () => {},
    });

    const measure = (floors: Map<number, number>) => async (chainId: number): Promise<MeasuredPrimaries> => {
      const floor = floors.get(chainId);
      if (floor === undefined) throw new Error(`no floor for ${chainId}`);
      const row = PRODUCTION_ERPC_UPSTREAM_TABLE.upstreams.find((r) => r.role === "primary" && r.chainId === chainId);
      if (!row) throw new Error(`no primary row for ${chainId}`);
      const chosen = {
        source: { label: row.id, url: sourceUrl(chainId, "primary"), floor },
        range: productionRowScanRange(row),
      };
      return {
        chosen,
        admitted: [chosen],
        report: [{ id: row.id, admitted: true, floor }],
      };
    };

    const seeds = new Map(
      registry.map((chain) => [chain.chainId, sourceUrl(chain.chainId, "seed")] as const),
    );

    const uninterrupted = mkdtempSync(path.join(tmpdir(), "kargain-archive-drive-"));
    const resumed = mkdtempSync(path.join(tmpdir(), "kargain-archive-resume-"));
    const store = mkdtempSync(path.join(tmpdir(), "kargain-archive-store-"));
    let child: ChildProcess | undefined;
    try {
      scanLogs = 0;
      interruptAfter = Number.POSITIVE_INFINITY;
      hits.clear();
      const built = await runHistoryArchiveBuild({
        out: uninterrupted,
        seeds,
        to: TO,
        deps: {
          registry,
          measurePrimaries: measure(FLOOR_BEFORE),
          sourceDeps: depsOf(true),
        },
      });
      if (built !== 0) defects.push(`uninterrupted build exited ${built}`);

      const manifest = JSON.parse(readFileSync(path.join(uninterrupted, "manifest.json"), "utf8")) as HistoryArchiveManifest;
      for (const chain of registry) {
        const start = commercialIndexFromBlock(chain.chainId);
        const segments = manifest.segments.filter((s) => s.chainId === chain.chainId);
        if (segments.length !== 1) {
          defects.push(`A: chain ${chain.chainId} first build wrote ${segments.length} segments`);
        }
        if (segments.some((s) => s.fromBlock !== start)) {
          defects.push(
            `B: chain ${chain.chainId} first segment begins at ${segments.map((s) => s.fromBlock).join(",")}, chain start ${start}`,
          );
        }
        const perChain = hits.get(chain.chainId) ?? new Map<number, number>();
        let worst = 0;
        let worstBlock = start;
        for (const [n, count] of perChain) {
          if (count > worst) {
            worst = count;
            worstBlock = n;
          }
        }
        if (worst !== 1) {
          defects.push(`A: chain ${chain.chainId} block ${worstBlock} was requested ${worst} times`);
        }
      }

      const bytesOf = (dir: string, written: HistoryArchiveManifest) =>
        written.segments
          .map((s) => `${s.chainId}:${readFileSync(path.join(dir, s.asset.name)).toString("hex")}`)
          .sort()
          .join("\n");

      const replacedOut = mkdtempSync(path.join(tmpdir(), "kargain-archive-replace-"));
      try {
        const replaceTo = TO + 40;
        for (const chain of chains.values()) {
          chain.finalized = Math.min(replaceTo, chain.finalized + 40);
          chain.latest = chain.finalized + 64;
        }
        const newAddress = "0x00000000000000000000000000000000000000aa";
        const replacedRegistry = registry.map((chain) => ({
          ...chain,
          addresses: chain.addresses
            .map((entry, i) => (i === 0 ? { address: newAddress, startBlock: entry.startBlock } : entry))
            .sort((a, b) => (a.address < b.address ? -1 : 1)),
        }));
        const replaceHits = new Map<number, { below: Set<string>; above: number }>();
        const replaceFetch: typeof globalThis.fetch = (async (url, init) => {
          const chainId = chainOfUrl(String(url));
          const chain = chains.get(chainId)!;
          const parsed = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
          if (parsed.method === "eth_getLogs") {
            const filter = parsed.params[0] as { address?: string[]; fromBlock: string; toBlock: string };
            const from = parseQuantity(filter.fromBlock);
            const to = parseQuantity(filter.toBlock);
            const cut = manifest.segments.find((s) => s.chainId === chainId)?.toBlock;
            if (from !== null && to !== null && cut !== undefined && from <= chain.finalized) {
              const row = replaceHits.get(chainId) ?? { below: new Set<string>(), above: 0 };
              const names = (filter.address ?? []).map((a) => a.toLowerCase()).sort().join(",");
              if (to <= cut) row.below.add(names);
              else row.above += 1;
              replaceHits.set(chainId, row);
            }
          }
          return depsOf(false).fetch(url, init);
        }) as typeof globalThis.fetch;
        const replaced = await runHistoryArchiveBuild({
          out: replacedOut,
          seeds,
          to: replaceTo,
          deps: {
            registry: replacedRegistry,
            manifest,
            measurePrimaries: measure(FLOOR_BEFORE),
            sourceDeps: { fetch: replaceFetch, delay: async () => {} },
          },
        });
        if (replaced !== 0) defects.push(`replacement build exited ${replaced}`);
        for (const chain of registry) {
          const row = replaceHits.get(chain.chainId);
          if (!row || row.below.size !== 1 || ![...row.below][0]!.includes(newAddress) || [...row.below][0]!.split(",").length !== 1) {
            defects.push(`A: chain ${chain.chainId} replacement read ${row ? [...row.below].join(";") : "nothing"} below the cut`);
          }
          if (!row || row.above < 1) {
            defects.push(`A: chain ${chain.chainId} replacement did not read the range above the cut`);
          }
        }
        const replacedManifest = JSON.parse(
          readFileSync(path.join(replacedOut, "manifest.json"), "utf8"),
        ) as HistoryArchiveManifest;
        const writtenHere = (written: HistoryArchiveManifest) => ({
          ...written,
          segments: written.segments.filter((s) => !manifest.segments.some((old) => old.sha256 === s.sha256)),
        });
        const replaceBytes = bytesOf(replacedOut, writtenHere(replacedManifest));
        const replaceEnds = new Map(
          registry.map((chain) => [
            chain.chainId,
            Math.max(...replacedManifest.segments.filter((s) => s.chainId === chain.chainId).map((s) => s.toBlock)),
          ]),
        );

        const resumeReplacement = async (label: string, stop: "below" | "above") => {
          const out = mkdtempSync(path.join(tmpdir(), `kargain-archive-replace-${stop}-`));
          try {
            let stopped = false;
            let belowWindows = 0;
            const stopFetch: typeof globalThis.fetch = (async (url, init) => {
              if (stopped) throw new Error("interrupted");
              const chainId = chainOfUrl(String(url));
              const parsed = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
              if (parsed.method === "eth_getLogs") {
                const filter = parsed.params[0] as { fromBlock: string; toBlock: string };
                const from = parseQuantity(filter.fromBlock);
                const to = parseQuantity(filter.toBlock);
                const cut = manifest.segments.find((s) => s.chainId === chainId)?.toBlock;
                if (from !== null && to !== null && cut !== undefined && from !== to) {
                  if (stop === "below" && to <= cut) {
                    belowWindows += 1;
                    if (belowWindows > 2) {
                      stopped = true;
                      throw new Error("interrupted");
                    }
                  }
                  if (stop === "above" && from > cut) {
                    stopped = true;
                    throw new Error("interrupted");
                  }
                }
              }
              return depsOf(false).fetch(url, init);
            }) as typeof globalThis.fetch;
            await assert.rejects(
              runHistoryArchiveBuild({
                out,
                seeds,
                to: replaceTo,
                deps: {
                  registry: replacedRegistry,
                  manifest,
                  measurePrimaries: measure(FLOOR_BEFORE),
                  sourceDeps: { fetch: stopFetch, delay: async () => {} },
                },
              }),
              /interrupted|still refused after 5 retries/,
            );
            const continued = await runHistoryArchiveBuild({
              out,
              seeds,
              to: replaceTo,
              deps: {
                registry: replacedRegistry,
                manifest,
                measurePrimaries: measure(FLOOR_BEFORE),
                sourceDeps: depsOf(false),
              },
            });
            if (continued !== 0) {
              defects.push(`2: ${label} continued build exited ${continued}`);
              return;
            }
            const continuedManifest = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8")) as HistoryArchiveManifest;
            if (bytesOf(out, writtenHere(continuedManifest)) !== replaceBytes) {
              defects.push(`2: ${label} continued build wrote different segment bytes`);
            }
            for (const chain of registry) {
              const end = Math.max(
                ...continuedManifest.segments.filter((s) => s.chainId === chain.chainId).map((s) => s.toBlock),
              );
              if (end !== replaceEnds.get(chain.chainId)) {
                defects.push(`2: ${label} chain ${chain.chainId} ended at ${end}, uninterrupted end ${replaceEnds.get(chain.chainId)}`);
              }
            }
          } catch (err) {
            defects.push(`2: ${label} continued build refused: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            rmSync(out, { recursive: true, force: true });
          }
        };
        await resumeReplacement("stop below the old cut", "below");
        await resumeReplacement("stop above the old cut", "above");
      } finally {
        rmSync(replacedOut, { recursive: true, force: true });
        for (const chain of registry) {
          const start = commercialIndexFromBlock(chain.chainId);
          const window = commercialErpcGetLogsMaxAllowedRange(chain.chainId);
          const end = Math.min(TO, start + window + 20);
          const emulated = chains.get(chain.chainId)!;
          emulated.finalized = end;
          emulated.latest = end + 64;
        }
      }

      scanLogs = 0;
      provenTo.clear();
      interruptAfter = 3;
      await assert.rejects(
        runHistoryArchiveBuild({
          out: resumed,
          seeds,
          to: TO,
          deps: {
            registry,
            measurePrimaries: measure(FLOOR_BEFORE),
            sourceDeps: depsOf(true),
          },
        }),
        /interrupted|still refused after 5 retries/,
      );
      interruptAfter = Number.POSITIVE_INFINITY;
      continuedFrom.clear();
      try {
        const continued = await runHistoryArchiveBuild({
          out: resumed,
          seeds,
          to: TO,
          deps: {
            registry,
            measurePrimaries: measure(FLOOR_AFTER),
            sourceDeps: depsOf(false),
          },
        });
        if (continued !== 0) defects.push(`E: continued build exited ${continued}`);
        else {
          const continuedManifest = JSON.parse(
            readFileSync(path.join(resumed, "manifest.json"), "utf8"),
          ) as HistoryArchiveManifest;
          if (bytesOf(uninterrupted, manifest) !== bytesOf(resumed, continuedManifest)) {
            defects.push("E: continued build wrote different segment bytes");
          }
          for (const chain of registry) {
            const proven = provenTo.get(chain.chainId);
            const again = continuedFrom.get(chain.chainId);
            if (proven !== undefined && (again === undefined || again <= proven)) {
              defects.push(`E: chain ${chain.chainId} continued build read through ${proven} again`);
            }
          }
        }
      } catch (err) {
        defects.push(`E: continued build refused: ${err instanceof Error ? err.message : String(err)}`);
      }

      const publishOut = mkdtempSync(path.join(tmpdir(), "kargain-archive-publish-"));
      const exportPath = path.join(publishOut, "export.ndjson");
      try {
        const chunks: string[] = [];
        const writer = new DigestedNdjsonWriter((chunk) => chunks.push(chunk));
        writer.line({
          kind: "header",
          format: HISTORY_ARCHIVE_EXPORT_FORMAT,
          formatVersion: HISTORY_ARCHIVE_EXPORT_FORMAT_VERSION,
        });
        for (const chain of registry) {
          const emulated = chains.get(chain.chainId)!;
          writer.line({
            kind: "cache_log",
            log: {
              chainId: chain.chainId,
              blockNumber: emulated.logBlock,
              logIndex: 0,
              blockHash: hashOf(emulated.logBlock),
              transactionHash: `0x${"c".repeat(64)}`,
              address: emulated.logAddress,
              topics: [],
              data: "0x",
            },
          });
          writer.line({
            kind: "cache_block",
            block: { chainId: chain.chainId, number: emulated.logBlock, hash: hashOf(emulated.logBlock) },
          });
        }
        writer.finish();
        writeFileSync(exportPath, chunks.join(""));

        const checked = await runHistoryArchiveBuild({
          out: publishOut,
          seeds,
          to: TO,
          exportPath,
          deps: {
            registry,
            measurePrimaries: measure(FLOOR_BEFORE),
            sourceDeps: depsOf(false),
          },
        });
        if (checked !== 0) defects.push(`1: checked build exited ${checked}`);
        const checkedManifest = JSON.parse(readFileSync(path.join(publishOut, "manifest.json"), "utf8")) as HistoryArchiveManifest;
        const checkedBytes = new Map(
          [...checkedManifest.segments, ...checkedManifest.dumps].map((record) => [
            record.asset.name,
            readFileSync(path.join(publishOut, record.asset.name)),
          ]),
        );

        for (const chain of chains.values()) {
          chain.finalized += 40;
          chain.latest = chain.finalized + 64;
        }

        const published: HistoryArchivePublishRequest[] = [];
        let publishScans = 0;
        const publishFetch: typeof globalThis.fetch = (async (url, init) => {
          const parsed = JSON.parse(String(init?.body)) as { method: string };
          if (parsed.method === "eth_getLogs") publishScans += 1;
          return depsOf(false).fetch(url, init);
        }) as typeof globalThis.fetch;
        const publishDeps = {
          registry,
          measurePrimaries: measure(FLOOR_BEFORE),
          sourceDeps: { fetch: publishFetch, delay: async () => {} },
          publish: async (request: HistoryArchivePublishRequest) => {
            published.push(request);
          },
        };
        const publishOnce = async (label: string) => {
          const before = published.length;
          try {
            const code = await runHistoryArchiveBuild({
              out: publishOut,
              seeds,
              exportPath,
              publish: true,
              deps: publishDeps,
            });
            if (code !== 0) defects.push(`1: ${label} exited ${code}`);
          } catch (err) {
            defects.push(`1: ${label} refused: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (published.length !== before + 1) defects.push(`1: ${label} did not publish`);
          const request = published[before];
          if (!request) return;
          for (const asset of request.assets) {
            const held = checkedBytes.get(asset.name);
            if (!held || !held.equals(asset.bytes) || sha256Hex(held) !== sha256Hex(asset.bytes)) {
              defects.push(`1: ${label} published other bytes for ${asset.name}`);
            }
          }
        };
        await publishOnce("first publication");
        await publishOnce("repeated publication");
        if (publishScans !== 0) defects.push(`1: publication requested eth_getLogs ${publishScans} times`);

        const refusePublish = async (label: string, prepare: () => void, restore: () => void, nextRegistry = registry) => {
          prepare();
          const before = published.length;
          let refused = false;
          try {
            await runHistoryArchiveBuild({
              out: publishOut,
              seeds,
              exportPath,
              publish: true,
              deps: { ...publishDeps, registry: nextRegistry },
            });
          } catch {
            refused = true;
          }
          restore();
          if (!refused) defects.push(`1: ${label} was published`);
          if (published.length !== before) defects.push(`1: ${label} reached the publisher`);
        };

        const segmentName = checkedManifest.segments[0]!.asset.name;
        const segmentPath = path.join(publishOut, segmentName);
        const segmentBytes = readFileSync(segmentPath);
        await refusePublish(
          "changed segment bytes",
          () => {
            const flipped = Buffer.from(segmentBytes);
            flipped[flipped.length - 2] = flipped[flipped.length - 2]! ^ 1;
            writeFileSync(segmentPath, flipped);
          },
          () => writeFileSync(segmentPath, segmentBytes),
        );

        const dropped = registry.map((chain, i) =>
          i === 0 ? { ...chain, addresses: chain.addresses.slice(1) } : chain,
        );
        await refusePublish("registry mismatch", () => {}, () => {}, dropped);

        const manifestPath = path.join(publishOut, "manifest.json");
        const manifestText = readFileSync(manifestPath);
        const committedPublish = { ...publishDeps, manifest: checkedManifest };
        const beforeCommitted = published.length;
        let committedRefused = false;
        writeFileSync(
          manifestPath,
          `${JSON.stringify({ ...checkedManifest, segments: checkedManifest.segments.slice(1) }, null, 2)}\n`,
        );
        try {
          await runHistoryArchiveBuild({
            out: publishOut,
            seeds,
            exportPath,
            publish: true,
            deps: committedPublish,
          });
        } catch {
          committedRefused = true;
        }
        writeFileSync(manifestPath, manifestText);
        if (!committedRefused) defects.push("1: committed segment missing was published");
        if (published.length !== beforeCommitted) defects.push("1: committed segment missing reached the publisher");

        const writeCycleExport = (
          file: string,
          logs: { chainId: number; address: string; block: number }[],
        ) => {
          const chunks: string[] = [];
          const writer = new DigestedNdjsonWriter((chunk) => chunks.push(chunk));
          writer.line({
            kind: "header",
            format: HISTORY_ARCHIVE_EXPORT_FORMAT,
            formatVersion: HISTORY_ARCHIVE_EXPORT_FORMAT_VERSION,
          });
          for (const log of logs) {
            writer.line({
              kind: "cache_log",
              log: {
                chainId: log.chainId,
                blockNumber: log.block,
                logIndex: 0,
                blockHash: hashOf(log.block),
                transactionHash: `0x${"c".repeat(64)}`,
                address: log.address,
                topics: [],
                data: "0x",
              },
            });
            writer.line({
              kind: "cache_block",
              block: { chainId: log.chainId, number: log.block, hash: hashOf(log.block) },
            });
          }
          writer.finish();
          writeFileSync(file, chunks.join(""));
        };

        const sameRecord = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

        const publishedBytes = new Map<string, Buffer>();
        for (const record of [...checkedManifest.segments, ...checkedManifest.dumps]) {
          publishedBytes.set(record.asset.name, readFileSync(path.join(publishOut, record.asset.name)));
        }

        const publishCycle = async (
          label: string,
          committed: HistoryArchiveManifest,
          nextRegistry: typeof registry,
        ): Promise<HistoryArchiveManifest | null> => {
          const cycleOut = mkdtempSync(path.join(tmpdir(), "kargain-archive-cycle-"));
          const cycleExport = path.join(cycleOut, "export.ndjson");
          try {
            writeCycleExport(
              cycleExport,
              registry.map((chain) => {
                const emulated = chains.get(chain.chainId)!;
                return { chainId: chain.chainId, address: emulated.logAddress, block: emulated.logBlock };
              }),
            );
            const built = await runHistoryArchiveBuild({
              out: cycleOut,
              seeds,
              exportPath: cycleExport,
              deps: {
                registry: nextRegistry,
                manifest: committed,
                measurePrimaries: measure(FLOOR_BEFORE),
                sourceDeps: depsOf(false),
              },
            });
            if (built !== 0) {
              defects.push(`${label}: build exited ${built}`);
              return null;
            }
            const before = published.length;
            try {
              const code = await runHistoryArchiveBuild({
                out: cycleOut,
                seeds,
                exportPath: cycleExport,
                publish: true,
                deps: { ...publishDeps, registry: nextRegistry, manifest: committed },
              });
              if (code !== 0) defects.push(`${label}: publication exited ${code}`);
            } catch (err) {
              defects.push(`${label}: publication refused: ${err instanceof Error ? err.message : String(err)}`);
              return null;
            }
            if (published.length !== before + 1) {
              defects.push(`${label}: did not publish`);
              return null;
            }
            const request = published[before]!;
            const added = request.manifest.segments.filter(
              (segment) => !committed.segments.some((old) => old.sha256 === segment.sha256),
            );
            const expected = [...added.map((s) => s.asset.name), ...request.manifest.dumps.map((d) => d.asset.name)].sort();
            const uploaded = request.assets.map((asset) => asset.name).sort();
            if (uploaded.join("\n") !== expected.join("\n")) {
              defects.push(`${label}: uploaded ${uploaded.join(", ")}, expected ${expected.join(", ")}`);
            }
            for (const old of committed.segments) {
              if (!request.manifest.segments.some((segment) => sameRecord(segment, old))) {
                defects.push(`${label}: committed segment ${old.asset.name} changed`);
              }
            }
            for (const chain of registry) {
              const beforeCut = historyArchiveCut(committed, chain.chainId);
              const afterCut = historyArchiveCut(request.manifest, chain.chainId);
              if (!(afterCut > beforeCut)) {
                defects.push(`${label}: chain ${chain.chainId} cut ${afterCut} did not move past ${beforeCut}`);
              }
            }
            const tags = new Set(request.manifest.segments.map((segment) => segment.asset.tag));
            if (tags.size < 2) defects.push(`${label}: published manifest names ${tags.size} release tags`);
            for (const asset of request.assets) {
              publishedBytes.set(asset.name, Buffer.from(asset.bytes));
            }
            const cycleStore = mkdtempSync(path.join(tmpdir(), "kargain-archive-cycle-store-"));
            try {
              await restoreServedSet({
                store: cycleStore,
                manifest: request.manifest,
                fetchAsset: async (url) => {
                  for (const record of request.manifest.segments) {
                    if (historyArchiveAssetUrl(record.asset) !== url) continue;
                    const bytes = publishedBytes.get(record.asset.name);
                    if (!bytes) throw new Error(`download ${url} answered HTTP 404`);
                    return bytes;
                  }
                  throw new Error(`download ${url} answered HTTP 404`);
                },
              });
            } catch (err) {
              defects.push(`${label}: restore refused: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              rmSync(cycleStore, { recursive: true, force: true });
            }
            return request.manifest;
          } catch (err) {
            defects.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
            return null;
          } finally {
            rmSync(cycleOut, { recursive: true, force: true });
          }
        };

        const raiseHead = (by: number) => {
          for (const chain of chains.values()) {
            chain.finalized += by;
            chain.latest = chain.finalized + 64;
          }
        };

        raiseHead(40);
        for (const chain of chains.values()) chain.logBlock = chain.finalized - 20;
        await publishCycle("second publication", checkedManifest, registry);
        const newAddress = "0x00000000000000000000000000000000000000aa";
        const replacedRegistry = registry.map((chain) => ({
          ...chain,
          addresses: chain.addresses
            .map((entry, i) => (i === 0 ? { address: newAddress, startBlock: entry.startBlock } : entry))
            .sort((a, b) => (a.address < b.address ? -1 : 1)),
        }));
        for (const chain of chains.values()) {
          chain.logAddress = newAddress;
          chain.logBlock = commercialIndexFromBlock(chain.chainId) + 1;
        }
        raiseHead(40);
        const afterReplace = await publishCycle("replacement publication", checkedManifest, replacedRegistry);
        if (afterReplace) {
          raiseHead(40);
          for (const chain of chains.values()) chain.logBlock = chain.finalized - 20;
          await publishCycle("replacement second publication", afterReplace, replacedRegistry);
        }
      } finally {
        rmSync(publishOut, { recursive: true, force: true });
        for (const chain of registry) {
          const start = commercialIndexFromBlock(chain.chainId);
          const window = commercialErpcGetLogsMaxAllowedRange(chain.chainId);
          const end = Math.min(TO, start + window + 20);
          const emulated = chains.get(chain.chainId)!;
          emulated.finalized = end;
          emulated.latest = end + 64;
        }
      }

      const assets = new Map<string, Uint8Array>();
      for (const record of manifest.segments) {
        assets.set(historyArchiveAssetUrl(record.asset), readFileSync(path.join(uninterrupted, record.asset.name)));
      }
      await restoreServedSet({
        store,
        manifest,
        fetchAsset: async (url) => {
          const bytes = assets.get(url);
          if (!bytes) throw new Error(`download ${url} answered HTTP 404`);
          return bytes;
        },
      });
      const running = await startServer(store);
      child = running.child;
      for (const chain of registry) {
        const probe = await probeErpcEndToEnd(chain.chainId, {
          rpcUrl: () => `http://127.0.0.1:${running.port}/${chain.chainId}`,
        });
        if (!probe.ok) {
          defects.push(
            `B: chain ${chain.chainId} deploy probe ${probe.providers[0]?.verdict ?? "failed"} ${probe.providers[0]?.detail ?? ""}`.trim(),
          );
        }
      }
    } finally {
      if (child) await stopServer(child);
      rmSync(uninterrupted, { recursive: true, force: true });
      rmSync(resumed, { recursive: true, force: true });
      rmSync(store, { recursive: true, force: true });
    }

    assert.deepEqual(defects, []);
  });
});

function startServer(store: string): Promise<{ child: ChildProcess; port: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, "--store", store, "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout!.on("data", (d: Buffer) => {
      out += d.toString();
      const line = out.split("\n").find((l) => l.includes("listening"));
      if (line) {
        const listening = (JSON.parse(line) as { listening: string }).listening;
        resolve({ child, port: Number(listening.split(":").pop()) });
      }
    });
    child.stderr!.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}: ${err}`)));
  });
}

function stopServer(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    child.removeAllListeners("exit");
    child.on("exit", () => resolve());
    child.kill("SIGTERM");
  });
}
