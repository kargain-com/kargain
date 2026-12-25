/**
 * Policy (#174): the history archive manifest and code stay outside the Ponder
 * closures, so a publication never changes the Ponder identities. The
 * manifest module imports nothing. The archive server and restore run under
 * plain `node` (the eRPC harness runs them in a bare Node container): their
 * closure imports only `node:` built-ins and local `.ts` files.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { collectPonderGraph } from "../scripts/lib/ponder-executable-fingerprint.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARCHIVE_PREFIXES = ["lib/history-archive/", "scripts/history-archive/"];
const PLAIN_NODE_ENTRIES = ["scripts/history-archive/server.ts", "scripts/history-archive/restore.ts"];

const IMPORT_RE = /^\s*(?:import|export)\s[^;]*?\bfrom\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gms;

function importSpecifiers(source: string): string[] {
  return [...source.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2]!);
}

function archiveFilesIn(closure: readonly string[]): string[] {
  return closure.filter((f) => ARCHIVE_PREFIXES.some((p) => f.startsWith(p)));
}

function plainNodeDefects(files: ReadonlyMap<string, string>): string[] {
  const defects: string[] = [];
  for (const [file, source] of files) {
    for (const spec of importSpecifiers(source)) {
      const local = spec.startsWith("./") || spec.startsWith("../");
      if (local ? !spec.endsWith(".ts") : !spec.startsWith("node:")) {
        defects.push(`${file}: ${spec}`);
      }
    }
  }
  return defects;
}

function plainNodeClosure(): Map<string, string> {
  const files = collectPonderGraph(ROOT, { indexingEntries: PLAIN_NODE_ENTRIES, apiEntries: [] }).executable;
  return new Map(files.map((f) => [f, readFileSync(path.join(ROOT, f), "utf8")]));
}

describe("history archive closure policy", () => {
  it("no archive file is in the Ponder indexing or executable closure", () => {
    const graph = collectPonderGraph(ROOT);
    assert.deepEqual(archiveFilesIn(graph.indexing), []);
    assert.deepEqual(archiveFilesIn(graph.executable), []);
  });

  it("planted: an indexing file importing the manifest is caught", () => {
    const graph = collectPonderGraph(ROOT, {
      indexingEntries: ["src/planted.ts"],
      apiEntries: [],
      fileContents: new Map([
        ["src/planted.ts", `import { HISTORY_ARCHIVE_MANIFEST } from "../lib/history-archive/manifest";\n`],
        ["lib/history-archive/manifest.ts", "export const HISTORY_ARCHIVE_MANIFEST = {};\n"],
      ]),
    });
    assert.deepEqual(archiveFilesIn(graph.indexing), ["lib/history-archive/manifest.ts"]);
  });

  it("the manifest module imports nothing", () => {
    const source = readFileSync(path.join(ROOT, "lib/history-archive/manifest.ts"), "utf8");
    assert.deepEqual(importSpecifiers(source), []);
  });

  it("the server and restore closure uses node built-ins and local .ts files only", () => {
    const closure = plainNodeClosure();
    for (const entry of PLAIN_NODE_ENTRIES) assert.ok(closure.has(entry));
    assert.ok(closure.has("scripts/history-archive/segment-format.ts"));
    assert.deepEqual(plainNodeDefects(closure), []);
  });

  it("planted: a package import or an extensionless local import is red", () => {
    const planted = new Map([
      ["scripts/history-archive/server.ts", `import pg from "pg";\nimport { x } from "./served-set";\n`],
    ]);
    assert.deepEqual(plainNodeDefects(planted), [
      "scripts/history-archive/server.ts: pg",
      "scripts/history-archive/server.ts: ./served-set",
    ]);
  });
});
