/**
 * Closing build test (PR #176 review A, B, E): the real build, emulated
 * sources, and the real registry view of both commercial EVM chains. The
 * output then starts the real server, and the deploy probe reads it.
 * No network.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { PRODUCTION_ERPC_UPSTREAM_TABLE } from "../lib/architecture/erpc-upstream-config.ts";
import { commercialErpcGetLogsMaxAllowedRange } from "../lib/architecture/erpc-writer-transport.ts";
import type { HistoryArchiveManifest } from "../lib/history-archive/manifest.ts";
import { commercialIndexFromBlock } from "../scripts/lib/ponder-env.ts";
import { probeErpcEndToEnd } from "../scripts/lib/ponder-rpc-probe.ts";
import { productionRowScanRange } from "../scripts/history-archive/chain-source.ts";
import type { SourceDeps } from "../scripts/history-archive/chain-source.ts";
import { runHistoryArchiveBuild } from "../scripts/history-archive/build.ts";
import type { MeasuredPrimaries } from "../scripts/history-archive/build.ts";
import { historyArchiveRegistry } from "../scripts/history-archive/registry.ts";
import { parseQuantity } from "../scripts/history-archive/segment-format.ts";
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
  it("reads each chain range once, starts at the chain start, resumes after a moved floor, and answers the deploy probe", async () => {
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

      const bytesOf = (dir: string, written: HistoryArchiveManifest) =>
        written.segments
          .map((s) => `${s.chainId}:${readFileSync(path.join(dir, s.asset.name)).toString("hex")}`)
          .sort()
          .join("\n");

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
