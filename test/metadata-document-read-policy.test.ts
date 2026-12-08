/**
 * Policy: metadata documents are read only through
 * lib/storage/read-metadata-document.ts (ar:// via the storage gateway).
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertCleanProductScan,
  scanProductSources,
} from "./policy-scan-helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = "lib/storage/read-metadata-document.ts";

/** Second document reader: resolve ar:// then fetch the body in the same file. */
function secondReaderDefect(rel: string, source: string): string | false {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  if (!/\barUriToHttp\b/.test(stripped)) return false;
  if (!/\bfetch\s*\(/.test(stripped)) return false;
  return `metadata document second reader (${rel})`;
}

function scanIndexerSources(): {
  filesRead: number;
  violations: { path: string; reason: string }[];
} {
  const violations: { path: string; reason: string }[] = [];
  let filesRead = 0;
  const stack = [path.join(ROOT, "src")];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
      const rel = path.relative(ROOT, full).split(path.sep).join("/");
      const text = readFileSync(full, "utf8");
      filesRead += 1;
      const reason = secondReaderDefect(rel, text);
      if (reason) violations.push({ path: rel, reason });
    }
  }
  return { filesRead, violations };
}

describe("metadata document read policy", () => {
  it("allows arUriToHttp+fetch only in the metadata document owner", () => {
    const product = scanProductSources(secondReaderDefect, { owners: [OWNER] });
    assertCleanProductScan(product, { owners: [OWNER] });

    const indexer = scanIndexerSources();
    assert.ok(indexer.filesRead > 0, "indexer scan must read sources");
    assert.deepEqual(indexer.violations, []);
  });

  it("catches a planted second reader (red→green)", () => {
    const planted = `
import { arUriToHttp } from "@/lib/storage/ar-gateway";
export async function read(uri: string, namespace: number) {
  const url = arUriToHttp(uri, namespace);
  if (!url) return null;
  const res = await fetch(url);
  return res.text();
}
`;
    assert.equal(
      secondReaderDefect("lib/planted-metadata-reader.ts", planted),
      "metadata document second reader (lib/planted-metadata-reader.ts)",
    );

    const ownerText = readFileSync(path.join(ROOT, OWNER), "utf8");
    assert.match(ownerText, /\barUriToHttp\b/);
    assert.match(ownerText, /\bfetch\s*\(/);
  });
});
