/**
 * ADR 0020 §a: the Ponder indexing closure contains no metadata parser, no
 * storage gateway module, no capture-service module (except the schema-name
 * constant), and no network call except Ponder's RPC transport.
 *
 * Each plant is a file inside a walked graph (via collectPonderGraph
 * fileContents) and turns the live check red.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { collectPonderGraph } from "../scripts/lib/ponder-executable-fingerprint.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Modules and paths that must stay outside the indexing identity. */
const FORBIDDEN_IMPORT_RE =
  /(?:from|import)\s+['"][^'"]*(?:read-metadata-document|ar-gateway|parse-metadata-json|index-passport-metadata|ponder-passport-metadata|ponder-kar-pro-metadata|capture-metadata-at-ingest|metadata-capture\/(?!schema-name(?:\.js)?['"]))[^'"]*['"]/;

/** Retired / capture-only owners must not even be files of the closure. */
const FORBIDDEN_CLOSURE_PATH_RE =
  /(?:read-metadata-document|ar-gateway|index-passport-metadata|ponder-passport-metadata|ponder-kar-pro-metadata|capture-metadata-at-ingest|metadata-capture\/(?!schema-name\.ts$)|ponder-metadata-status)/;

/** Network packages that are not Ponder's RPC transport. */
const FORBIDDEN_NETWORK_PACKAGE_RE =
  /(?:from|import)\s+['"](?:node-fetch|undici|axios|got|superagent|node:http|node:https|http|https)['"]/;

const FORBIDDEN_FETCH = /\bfetch\s*\(/;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

/**
 * Live check: null when the file is clean, defect string when ADR 0020 §a is
 * violated. Applied to every file of the indexing closure.
 */
export function metadataClosureDefect(
  rel: string,
  source: string,
): string | null {
  if (FORBIDDEN_CLOSURE_PATH_RE.test(rel)) {
    return `indexing closure contains metadata/gateway/capture module (${rel})`;
  }
  const stripped = stripComments(source);
  if (FORBIDDEN_IMPORT_RE.test(stripped)) {
    return `indexing closure imports metadata/gateway/capture module (${rel})`;
  }
  if (FORBIDDEN_NETWORK_PACKAGE_RE.test(stripped)) {
    return `indexing closure imports network package (${rel})`;
  }
  if (FORBIDDEN_FETCH.test(stripped)) {
    return `indexing closure network fetch (${rel})`;
  }
  return null;
}

/** Same property check the live graph and every plant share. */
export function defectsInIndexingGraph(
  indexing: readonly string[],
  readSource: (rel: string) => string,
): string[] {
  return indexing
    .map((rel) => metadataClosureDefect(rel, readSource(rel)))
    .filter((d): d is string => d != null);
}

function liveIndexingSources(): { rel: string; source: string }[] {
  const { indexing } = collectPonderGraph(ROOT);
  return indexing.map((rel) => ({
    rel,
    source: readFileSync(join(ROOT, rel), "utf8"),
  }));
}

/** Minimal planted graph: entry + one local module (both in fileContents). */
function plantedGraph(files: Record<string, string>): {
  indexing: string[];
  read: (rel: string) => string;
} {
  const map = new Map(Object.entries(files));
  const { indexing } = collectPonderGraph(ROOT, {
    indexingEntries: ["src/index.ts"],
    apiEntries: [],
    fileContents: map,
  });
  return {
    indexing,
    read: (rel: string) => {
      const source = map.get(rel);
      if (source == null) {
        throw new Error(`planted graph missing source for ${rel}`);
      }
      return source;
    },
  };
}

describe("ponder indexing metadata closure policy", () => {
  it("live: indexing closure has no metadata parser, gateway, capture service, or network call", () => {
    const files = liveIndexingSources();
    assert.ok(files.length > 0, "indexing graph must be non-empty");
    const byRel = new Map(files.map((f) => [f.rel, f.source]));
    const defects = defectsInIndexingGraph(files.map((f) => f.rel), (rel) => {
      const s = byRel.get(rel);
      assert.ok(s != null, rel);
      return s;
    });
    assert.deepEqual(defects, []);
    // schema-name alone may appear; pending-uris / status must not.
    assert.equal(
      files.some((f) => f.rel.includes("pending-uri")),
      false,
      "pending-uri modules must stay out of the indexing closure",
    );
    assert.equal(
      files.some((f) => f.rel.includes("metadata-status")),
      false,
      "metadata-status reader must stay out of the indexing closure",
    );
  });

  it("planted: handler imports read-metadata-document → live check red", () => {
    const files: Record<string, string> = {
      "src/index.ts": `
import { readMetadataDocument } from "../lib/storage/read-metadata-document.js";
export async function index() {
  await readMetadataDocument("ar://x", 84532);
}
`,
      "lib/storage/read-metadata-document.ts": `export async function readMetadataDocument() { return null; }\n`,
    };
    const planted = plantedGraph(files);
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some((d) => d.includes("metadata/gateway")),
      `expected metadata import defect, got ${JSON.stringify(defects)}`,
    );
  });

  it("planted: fetch inside a lib module reachable from a handler → live check red", () => {
    const files: Record<string, string> = {
      "src/index.ts": `
import { loadRemote } from "../lib/planted-remote.js";
export async function index(uri: string) {
  return loadRemote(uri);
}
`,
      "lib/planted-remote.ts": `
export async function loadRemote(uri: string) {
  const res = await fetch(uri);
  return res.text();
}
`,
    };
    const planted = plantedGraph(files);
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some((d) => d.includes("network fetch")),
      `expected fetch defect, got ${JSON.stringify(defects)}`,
    );
  });

  it("planted: bare network-package import in the closure → live check red", () => {
    const files: Record<string, string> = {
      "src/index.ts": `
import http from "node:http";
export const server = http;
`,
    };
    const planted = plantedGraph(files);
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some((d) => d.includes("network package")),
      `expected network package defect, got ${JSON.stringify(defects)}`,
    );
  });

  it("planted: capture-service import (pending-uris) in the closure → live check red", () => {
    const files: Record<string, string> = {
      "src/index.ts": `
import { countPendingUris } from "../lib/metadata-capture/pending-uris.js";
export async function index(pool: unknown) {
  return countPendingUris(pool as never);
}
`,
      "lib/metadata-capture/pending-uris.ts": `export async function countPendingUris() { return 0; }\n`,
    };
    const planted = plantedGraph(files);
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some((d) => d.includes("metadata/gateway/capture")),
      `expected capture import defect, got ${JSON.stringify(defects)}`,
    );
  });
});
