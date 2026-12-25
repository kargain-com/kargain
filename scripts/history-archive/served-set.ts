/**
 * Sole owner of the served set of the history archive (ADR 0023 §c and §h,
 * corrections 2026-12-22): the manifest copy and the segments that restore
 * last verified, switched as one step. The server reads only this set; it
 * never reads the manifest from the checkout.
 *
 * Store layout under one directory:
 *   segments/<sha256>.json        content-addressed segment bytes
 *   sets/<manifest digest>/manifest.json
 *   current -> sets/<manifest digest>   symlink, replaced by rename(2)
 *
 * Runs under plain `node` (type stripping): erasable TypeScript only, Node
 * built-ins only, explicit `.ts` specifiers, `import type` for types.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

import {
  historyArchiveChainIds,
  historyArchiveCut,
} from "../../lib/history-archive/manifest.ts";
import type {
  HistoryArchiveAsset,
  HistoryArchiveManifest,
} from "../../lib/history-archive/manifest.ts";
import { KARGAIN_REPOSITORY_HTTPS_URL } from "../../lib/site/kargain-repository.ts";
import { loadSegment, sha256Hex } from "./segment-format.ts";
import type { LoadedSegment } from "./segment-format.ts";

export type ServedSet = {
  manifest: HistoryArchiveManifest;
  digest: string;
  segments: LoadedSegment[];
  cuts: ReadonlyMap<number, number>;
};

export class RestoreRefusedError extends Error {
  constructor(detail: string) {
    super(`history archive restore refused: ${detail}`);
    this.name = "RestoreRefusedError";
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) out[key] = sortKeys(obj[key]);
    return out;
  }
  return value;
}

/** Canonical bytes of a manifest: sorted keys, no whitespace, one newline. */
export function manifestCanonicalBytes(manifest: HistoryArchiveManifest): Buffer {
  return Buffer.from(`${JSON.stringify(sortKeys(manifest))}\n`, "utf8");
}

/** Digest the served set is named by; preflight compares it with the committed manifest. */
export function historyArchiveManifestDigest(manifest: HistoryArchiveManifest): string {
  return sha256Hex(manifestCanonicalBytes(manifest));
}

/** Public download URL of a release asset of this repository. */
export function historyArchiveAssetUrl(asset: HistoryArchiveAsset): string {
  return `${KARGAIN_REPOSITORY_HTTPS_URL}/releases/download/${encodeURIComponent(asset.tag)}/${encodeURIComponent(asset.name)}`;
}

function segmentPath(store: string, sha256: string): string {
  return join(store, "segments", `${sha256}.json`);
}

function setDir(store: string, digest: string): string {
  return join(store, "sets", digest);
}

function currentLink(store: string): string {
  return join(store, "current");
}

function fsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Write every byte durably under a temporary name, then rename into place. A short write fails. */
function writeDurable(path: string, dir: string, bytes: Uint8Array): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) {
        throw new RestoreRefusedError(`write of ${path} stopped at ${offset} of ${bytes.length} bytes`);
      }
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(dir);
}

function loadSet(
  store: string,
  manifest: HistoryArchiveManifest,
  digest: string,
): ServedSet {
  if (manifest.segments.length === 0) {
    throw new RestoreRefusedError("the manifest names no segment");
  }
  const segments: LoadedSegment[] = [];
  for (const record of manifest.segments) {
    const path = segmentPath(store, record.sha256);
    if (!existsSync(path)) {
      throw new RestoreRefusedError(`segment ${record.asset.name} is missing from the store`);
    }
    segments.push(loadSegment(readFileSync(path), record));
  }
  const cuts = new Map<number, number>();
  for (const chainId of historyArchiveChainIds(manifest)) {
    cuts.set(chainId, historyArchiveCut(manifest, chainId));
  }
  for (const chainId of cuts.keys()) {
    const seen = new Map<number, string>();
    for (const segment of segments) {
      if (segment.record.chainId !== chainId) continue;
      for (const [n, block] of segment.blocks) {
        const prior = seen.get(n);
        if (prior != null && prior !== block.hash.toLowerCase()) {
          throw new RestoreRefusedError(`chain ${chainId} block ${n} has two hashes`);
        }
        seen.set(n, block.hash.toLowerCase());
      }
    }
  }
  return { manifest, digest, segments, cuts };
}

/**
 * Read the served set through the one loader. Throws when there is none or
 * when any check fails; the server then does not listen.
 */
export function readServedSet(store: string): ServedSet {
  const link = currentLink(store);
  if (!existsSync(link)) {
    throw new RestoreRefusedError(`no verified set in ${store}`);
  }
  const target = readlinkSync(link);
  const bytes = readFileSync(join(store, target, "manifest.json"));
  const manifest = JSON.parse(bytes.toString("utf8")) as HistoryArchiveManifest;
  const digest = historyArchiveManifestDigest(manifest);
  if (!bytes.equals(manifestCanonicalBytes(manifest))) {
    throw new RestoreRefusedError(`served manifest in ${target} is not canonical`);
  }
  if (join("sets", digest) !== target) {
    throw new RestoreRefusedError(`served manifest digest ${digest} does not name its set ${target}`);
  }
  return loadSet(store, manifest, digest);
}

export type FetchAsset = (url: string) => Promise<Uint8Array>;

export async function fetchPublicAsset(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new RestoreRefusedError(`download ${url} answered HTTP ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export type RestoreResult = {
  digest: string;
  downloaded: string[];
  switched: boolean;
  cuts: ReadonlyMap<number, number>;
};

/**
 * Restore `manifest` into `store`: download what the store lacks from the
 * public asset URLs, check every segment with the loader, then switch the
 * served set in one step. Safe to run again. Any failure, or an interruption
 * at any point, leaves the previous set in service.
 */
export async function restoreServedSet(opts: {
  store: string;
  manifest: HistoryArchiveManifest;
  fetchAsset?: FetchAsset;
}): Promise<RestoreResult> {
  const { store, manifest } = opts;
  const fetchAsset = opts.fetchAsset ?? fetchPublicAsset;
  if (manifest.segments.length === 0) {
    throw new RestoreRefusedError("the manifest names no segment");
  }
  const segmentsDir = join(store, "segments");
  mkdirSync(segmentsDir, { recursive: true });
  mkdirSync(join(store, "sets"), { recursive: true });

  const downloaded: string[] = [];
  for (const record of manifest.segments) {
    const path = segmentPath(store, record.sha256);
    if (existsSync(path)) {
      try {
        loadSegment(readFileSync(path), record);
        continue;
      } catch {
        // A stored file that fails the loader counts as lacking: download, check, replace.
      }
    }
    const url = historyArchiveAssetUrl(record.asset);
    let bytes: Uint8Array;
    try {
      bytes = await fetchAsset(url);
    } catch (err) {
      throw new RestoreRefusedError(
        `segment ${record.asset.name} could not be downloaded: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    loadSegment(bytes, record);
    writeDurable(path, segmentsDir, bytes);
    downloaded.push(record.asset.name);
  }

  const digest = historyArchiveManifestDigest(manifest);
  const verified = loadSet(store, manifest, digest);

  const dir = setDir(store, digest);
  const manifestBytes = manifestCanonicalBytes(manifest);
  if (!existsSync(join(dir, "manifest.json"))) {
    const staging = `${dir}.${process.pid}.tmp`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging);
    writeDurable(join(staging, "manifest.json"), staging, manifestBytes);
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
    fsyncDir(join(store, "sets"));
  } else if (!readFileSync(join(dir, "manifest.json")).equals(manifestBytes)) {
    throw new RestoreRefusedError(`set ${digest} holds a different manifest`);
  }

  const link = currentLink(store);
  const target = join("sets", digest);
  if (existsSync(link) && readlinkSync(link) === target) {
    return { digest, downloaded, switched: false, cuts: verified.cuts };
  }
  const tmpLink = `${link}.${process.pid}.tmp`;
  rmSync(tmpLink, { force: true });
  symlinkSync(target, tmpLink);
  renameSync(tmpLink, link);
  fsyncDir(store);
  return { digest, downloaded, switched: true, cuts: verified.cuts };
}
