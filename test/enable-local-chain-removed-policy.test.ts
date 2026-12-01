/**
 * ADR 0018 Decision 3 — removed indexing env keys must not be read under
 * app / components / hooks / lib. Forbidden set comes from
 * {@link REMOVED_INDEXING_ENV_KEYS}.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { describe, it } from "node:test";

import {
  REMOVED_INDEXING_ENV_KEYS,
  scanProcessEnvReads,
  scanProcessEnvReadsInSources,
} from "../scripts/lib/ponder-indexing-env-census.ts";
import {
  POLICY_SCAN_ROOT,
  countProductScanTargets,
  walkProductTsFiles,
} from "./policy-scan-helpers.ts";

const FORBIDDEN = new Set<string>(REMOVED_INDEXING_ENV_KEYS);

describe("enable-local-chain-removed-policy", () => {
  it("live product tree has no reads of REMOVED_INDEXING_ENV_KEYS", () => {
    const expected = countProductScanTargets();
    assert.ok(
      expected > 0,
      "product scan must read at least one file under app|components|hooks|lib",
    );
    const entries = walkProductTsFiles(POLICY_SCAN_ROOT).map((abs) => {
      const file = relative(POLICY_SCAN_ROOT, abs).replace(/\\/g, "/");
      return { file, source: readFileSync(abs, "utf8") };
    });
    assert.equal(
      entries.length,
      expected,
      `scan read ${entries.length} files; expected ${expected}`,
    );
    const hits = scanProcessEnvReadsInSources(entries)
      .filter((r) => r.kind === "key" && FORBIDDEN.has(r.key))
      .map((r) => `${r.file}:${r.line}:${r.key}`);
    assert.deepEqual(hits, []);
  });

  it("constructed: a planted lib read of a removed key is red", () => {
    const key = REMOVED_INDEXING_ENV_KEYS[0];
    assert.ok(key, "REMOVED_INDEXING_ENV_KEYS must be non-empty");
    const planted = scanProcessEnvReads(
      "lib/planted-local-chain.ts",
      `export const on = process.env.${key} === "1";\n`,
    ).filter((r) => r.kind === "key" && FORBIDDEN.has(r.key));
    assert.deepEqual(
      planted.map((r) => `${r.file}:${r.line}:${r.key}`),
      [`lib/planted-local-chain.ts:1:${key}`],
    );
  });
});
