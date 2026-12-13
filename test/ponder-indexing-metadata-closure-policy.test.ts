/**
 * ADR 0020 §a: the Ponder indexing closure contains no metadata parser, no
 * storage gateway module, no capture-service module (except the schema-name
 * constant), and no network call except Ponder's RPC transport.
 *
 * External imports of the closure come from a closed allowlist that matches
 * today's closure. RPC clients are constructed only by Ponder's configuration
 * (not in any indexing-closure file). Each plant is the live graph plus one
 * planted file (overlaid via fileContents) and turns the live check red.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  collectPonderGraph,
  PONDER_INDEXING_FIXED_ENTRIES,
} from "../scripts/lib/ponder-executable-fingerprint.ts";
import { listPonderIndexingGlob } from "../scripts/lib/ponder-indexing-glob.ts";
import { extractStaticImportSpecifiers } from "../scripts/lib/static-import-specifiers.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Measured external imports of the live indexing closure on the ADR 0020
 * switch head. A new package in the closure is a design change, not a silent
 * addition.
 */
export const INDEXING_EXTERNAL_ALLOWLIST = new Set([
  "hono/factory",
  "node:crypto",
  "node:fs",
  "node:path",
  "pg",
  "ponder",
  "ponder:registry",
  "ponder:schema",
  "viem",
]);

/** Modules and paths that must stay outside the indexing identity. */
const FORBIDDEN_IMPORT_RE =
  /(?:from|import)\s+['"][^'"]*(?:read-metadata-document|ar-gateway|parse-metadata-json|index-passport-metadata|ponder-passport-metadata|ponder-kar-pro-metadata|capture-metadata-at-ingest|metadata-capture\/(?!schema-name(?:\.js)?['"]))[^'"]*['"]/;

/** Retired / capture-only owners must not even be files of the closure. */
const FORBIDDEN_CLOSURE_PATH_RE =
  /(?:read-metadata-document|ar-gateway|index-passport-metadata|ponder-passport-metadata|ponder-kar-pro-metadata|capture-metadata-at-ingest|metadata-capture\/(?!schema-name\.ts$)|ponder-metadata-status)/;

/**
 * Network APIs (call or by reference) are forbidden in every closure file.
 * Ponder's RPC transport is owned by configuration, not by the indexing graph.
 */
const FORBIDDEN_NETWORK_API_RE =
  /\b(?:fetch|WebSocket|EventSource|XMLHttpRequest)\b/;

/** RPC client construction anywhere in the closure (config owns transport). */
const FORBIDDEN_RPC_CLIENT_RE =
  /\b(?:createPublicClient|createWalletClient)\s*\(|\bhttp\s*\(/;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

function isLocalSpecifier(spec: string): boolean {
  return (
    spec.startsWith("@/") ||
    spec.startsWith("./") ||
    spec.startsWith("../") ||
    spec.startsWith("/")
  );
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
  for (const spec of extractStaticImportSpecifiers(source)) {
    if (isLocalSpecifier(spec)) continue;
    if (!INDEXING_EXTERNAL_ALLOWLIST.has(spec)) {
      return `indexing closure imports disallowed module ${JSON.stringify(spec)} (${rel})`;
    }
  }
  if (FORBIDDEN_NETWORK_API_RE.test(stripped)) {
    return `indexing closure network API (${rel})`;
  }
  if (FORBIDDEN_RPC_CLIENT_RE.test(stripped)) {
    return `indexing closure constructs RPC client outside Ponder configuration (${rel})`;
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

function liveIndexingFileContents(): Map<string, string> {
  const { indexing } = collectPonderGraph(ROOT);
  const map = new Map<string, string>();
  for (const rel of indexing) {
    map.set(rel, readFileSync(join(ROOT, rel), "utf8"));
  }
  return map;
}

/**
 * Live indexing graph plus one planted file. Replaces an existing path or adds
 * a new indexing-glob entry that no handler imports.
 */
function liveGraphPlusPlantedFile(
  plantedRel: string,
  plantedSource: string,
  opts?: { asIndexingEntry?: boolean },
): {
  indexing: string[];
  read: (rel: string) => string;
} {
  const fileContents = liveIndexingFileContents();
  fileContents.set(plantedRel, plantedSource);

  const globEntries = listPonderIndexingGlob(ROOT);
  const indexingEntries = [
    ...PONDER_INDEXING_FIXED_ENTRIES,
    ...globEntries,
    ...(opts?.asIndexingEntry &&
    !globEntries.includes(plantedRel) &&
    !(PONDER_INDEXING_FIXED_ENTRIES as readonly string[]).includes(plantedRel)
      ? [plantedRel]
      : []),
  ];

  const { indexing } = collectPonderGraph(ROOT, {
    indexingEntries,
    apiEntries: [],
    fileContents,
  });
  return {
    indexing,
    read: (rel: string) => {
      const source = fileContents.get(rel);
      if (source == null) {
        throw new Error(`planted graph missing source for ${rel}`);
      }
      return source;
    },
  };
}

/** Overlay one existing live file by appending a planted source fragment. */
function liveGraphPlusOverlay(
  targetRel: string,
  appendSource: string,
): ReturnType<typeof liveGraphPlusPlantedFile> {
  const live = liveIndexingFileContents();
  const base = live.get(targetRel);
  assert.ok(base != null, `overlay target must be in the live graph: ${targetRel}`);
  return liveGraphPlusPlantedFile(targetRel, `${base}\n${appendSource}\n`);
}

describe("ponder indexing metadata closure policy", () => {
  it("live: indexing closure has no metadata parser, gateway, capture service, or network call", () => {
    const { indexing } = collectPonderGraph(ROOT);
    assert.ok(indexing.length > 0, "indexing graph must be non-empty");
    const defects = defectsInIndexingGraph(indexing, (rel) =>
      readFileSync(join(ROOT, rel), "utf8"),
    );
    assert.deepEqual(defects, []);
    assert.equal(
      indexing.some((rel) => rel.includes("pending-uri")),
      false,
      "pending-uri modules must stay out of the indexing closure",
    );
    assert.equal(
      indexing.some((rel) => rel.includes("metadata-status")),
      false,
      "metadata-status reader must stay out of the indexing closure",
    );

    const externals = new Set<string>();
    for (const rel of indexing) {
      for (const spec of extractStaticImportSpecifiers(
        readFileSync(join(ROOT, rel), "utf8"),
      )) {
        if (!isLocalSpecifier(spec)) externals.add(spec);
      }
    }
    assert.deepEqual(
      [...externals].sort(),
      [...INDEXING_EXTERNAL_ALLOWLIST].sort(),
      "external allowlist must match today's live closure exactly",
    );
  });

  it("planted: disallowed module import in a live-graph file → live check red", () => {
    const planted = liveGraphPlusOverlay(
      "src/index.ts",
      `import "node:net";\n`,
    );
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some((d) => d.includes("disallowed module") && d.includes("node:net")),
      `expected disallowed-module defect, got ${JSON.stringify(defects)}`,
    );
  });

  it("planted: dynamic import of a disallowed module in the live graph → live check red", () => {
    const planted = liveGraphPlusOverlay(
      "src/index.ts",
      `export async function plantedDynamicNet() {\n  return import("node:dns");\n}\n`,
    );
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some((d) => d.includes("disallowed module") && d.includes("node:dns")),
      `expected dynamic-import defect, got ${JSON.stringify(defects)}`,
    );
  });

  it("planted: viem RPC client built in a handler path → live check red", () => {
    const planted = liveGraphPlusOverlay(
      "src/index.ts",
      `import { createPublicClient, http } from "viem";\n` +
        `export const plantedRpc = createPublicClient({ transport: http("http://127.0.0.1:1") });\n`,
    );
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some((d) => d.includes("RPC client")),
      `expected handler RPC client defect, got ${JSON.stringify(defects)}`,
    );
  });

  it("planted: viem RPC client built in a lib/ module a handler reaches → live check red", () => {
    const planted = liveGraphPlusOverlay(
      "lib/web3/kargain-namespace.ts",
      `import { createPublicClient, http } from "viem";\n` +
        `export const plantedLibRpc = createPublicClient({ transport: http("http://127.0.0.1:1") });\n`,
    );
    assert.ok(
      planted.indexing.includes("lib/web3/kargain-namespace.ts"),
      "lib plant target must remain in the walked indexing set",
    );
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some(
        (d) =>
          d.includes("RPC client") &&
          d.includes("lib/web3/kargain-namespace.ts"),
      ),
      `expected lib RPC client defect, got ${JSON.stringify(defects)}`,
    );
  });

  it("planted: global network API used by reference in a lib/ module a handler reaches → live check red", () => {
    const planted = liveGraphPlusOverlay(
      "lib/passport/vin-check.ts",
      `export const plantedFetchRef = fetch;\n` +
        `export const plantedWs = WebSocket;\n`,
    );
    assert.ok(
      planted.indexing.includes("lib/passport/vin-check.ts"),
      "lib plant target must remain in the walked indexing set",
    );
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some(
        (d) =>
          d.includes("network API") && d.includes("lib/passport/vin-check.ts"),
      ),
      `expected lib network-API-by-reference defect, got ${JSON.stringify(defects)}`,
    );
  });

  it("planted: new src/lib file that no handler imports → live check red", () => {
    const planted = liveGraphPlusPlantedFile(
      "src/lib/planted-orphan-network.ts",
      `import "ws";\nexport const planted = true;\n`,
      { asIndexingEntry: true },
    );
    assert.ok(
      planted.indexing.includes("src/lib/planted-orphan-network.ts"),
      "orphan indexing-glob file must appear in the walked indexing set",
    );
    const defects = defectsInIndexingGraph(planted.indexing, planted.read);
    assert.ok(
      defects.some((d) => d.includes("disallowed module") && d.includes("ws")),
      `expected orphan-file defect, got ${JSON.stringify(defects)}`,
    );
  });
});
