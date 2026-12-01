/**
 * ADR 0018 Decision 3 — NEXT_PUBLIC_ENABLE_LOCAL_CHAIN is removed from the
 * product surface. Any process.env read of that key under app / components /
 * hooks / lib is red.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { describe, it } from "node:test";

import {
  REMOVED_INDEXING_ENV_KEYS,
  scanProcessEnvReadsInSources,
} from "../scripts/lib/ponder-indexing-env-census.ts";
import {
  POLICY_SCAN_ROOT,
  walkProductTsFiles,
} from "./policy-scan-helpers.ts";

const FORBIDDEN_KEY = "NEXT_PUBLIC_ENABLE_LOCAL_CHAIN";

function productEnableLocalChainReads(
  entries: ReadonlyArray<{ file: string; source: string }>,
): string[] {
  return scanProcessEnvReadsInSources(entries)
    .filter((r) => r.kind === "key" && r.key === FORBIDDEN_KEY)
    .map((r) => `${r.file}:${r.line}`);
}

describe("enable-local-chain-removed-policy", () => {
  it("REMOVED_INDEXING_ENV_KEYS lists the retired flag", () => {
    assert.ok(
      (REMOVED_INDEXING_ENV_KEYS as readonly string[]).includes(FORBIDDEN_KEY),
    );
  });

  it("live product tree has no NEXT_PUBLIC_ENABLE_LOCAL_CHAIN reads", () => {
    const entries = walkProductTsFiles(POLICY_SCAN_ROOT).map((abs) => {
      const file = relative(POLICY_SCAN_ROOT, abs).replace(/\\/g, "/");
      return { file, source: readFileSync(abs, "utf8") };
    });
    assert.deepEqual(
      productEnableLocalChainReads(entries),
      [],
      "product roots must not read NEXT_PUBLIC_ENABLE_LOCAL_CHAIN",
    );
  });

  it("constructed: a planted lib read is red", () => {
    const planted = productEnableLocalChainReads([
      {
        file: "lib/planted-local-chain.ts",
        source: `export const on = process.env.${FORBIDDEN_KEY} === "1";\n`,
      },
    ]);
    assert.ok(
      planted.some((p) => p.startsWith("lib/planted-local-chain.ts:")),
      `expected planted read, got: ${planted.join(", ")}`,
    );
  });
});
