/**
 * ADR 0020 §a: the Ponder indexing closure contains no metadata parser, no
 * storage gateway module, and no network call except Ponder's RPC transport.
 * A planted fetch/import in a handler turns this policy red.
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
  /(?:from|import)\s+['"][^'"]*(?:read-metadata-document|ar-gateway|parse-metadata-json|index-passport-metadata|ponder-passport-metadata|ponder-kar-pro-metadata|capture-metadata-at-ingest)[^'"]*['"]/;

/** Retired / capture-only owners must not even be files of the closure. */
const FORBIDDEN_CLOSURE_PATH_RE =
  /(?:read-metadata-document|ar-gateway|index-passport-metadata|ponder-passport-metadata|ponder-kar-pro-metadata|capture-metadata-at-ingest)/;

const FORBIDDEN_FETCH_IN_SRC =
  /\bfetch\s*\(/;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

export function metadataClosureDefect(
  rel: string,
  source: string,
): string | null {
  if (FORBIDDEN_CLOSURE_PATH_RE.test(rel)) {
    return `indexing closure contains metadata/gateway module (${rel})`;
  }
  const stripped = stripComments(source);
  if (FORBIDDEN_IMPORT_RE.test(stripped)) {
    return `indexing closure imports metadata/gateway module (${rel})`;
  }
  // Handlers under src/ must not call fetch (RPC is via viem/ponder transport).
  if (rel.startsWith("src/") && FORBIDDEN_FETCH_IN_SRC.test(stripped)) {
    return `indexing handler fetch (${rel})`;
  }
  return null;
}

function liveIndexingSources(): { rel: string; source: string }[] {
  const { indexing } = collectPonderGraph(ROOT);
  return indexing.map((rel) => ({
    rel,
    source: readFileSync(join(ROOT, rel), "utf8"),
  }));
}

describe("ponder indexing metadata closure policy", () => {
  it("live: indexing closure has no metadata parser, gateway, or handler fetch", () => {
    const files = liveIndexingSources();
    assert.ok(files.length > 0, "indexing graph must be non-empty");
    const defects = files
      .map(({ rel, source }) => metadataClosureDefect(rel, source))
      .filter((d): d is string => d != null);
    assert.deepEqual(defects, []);
  });

  it("planted: import of read-metadata-document in a handler is red", () => {
    const planted = `
import { readMetadataDocument } from "../../lib/storage/read-metadata-document";
export async function index() {
  await readMetadataDocument("ar://x", 84532);
}
`;
    assert.equal(
      metadataClosureDefect("src/lib/planted-handler.ts", planted),
      "indexing closure imports metadata/gateway module (src/lib/planted-handler.ts)",
    );
  });

  it("planted: fetch inside a handler file is red", () => {
    const planted = `
export async function index(uri: string) {
  const res = await fetch(uri);
  return res.text();
}
`;
    assert.equal(
      metadataClosureDefect("src/index.ts", planted),
      "indexing handler fetch (src/index.ts)",
    );
  });

  it("planted: a metadata owner file inside the closure is red", () => {
    assert.equal(
      metadataClosureDefect("src/lib/ponder-passport-metadata.ts", "export {};\n"),
      "indexing closure contains metadata/gateway module (src/lib/ponder-passport-metadata.ts)",
    );
  });
});
