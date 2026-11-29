/**
 * Diff-to-file-list parsing for scripts/ci-affected-areas.ts (renames included).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  githubOutputLines,
  parseNameStatusLines,
} from "../scripts/ci-affected-areas.ts";
import { computeAffectedAreas } from "../lib/architecture/ci-verify-partition.ts";

describe("ci-affected-areas diff parsing", () => {
  it("parses added, modified, deleted, and both rename sides", () => {
    const stdout = [
      "A\tlib/web3/new.ts",
      "M\tlib/web3/commercial-active.ts",
      "D\told/gone.ts",
      "R100\told/name.ts\tnew/name.ts",
      "R089\ta/b.ts\tc/d.ts",
    ].join("\n");
    assert.deepEqual(parseNameStatusLines(stdout), [
      "lib/web3/new.ts",
      "lib/web3/commercial-active.ts",
      "old/gone.ts",
      "old/name.ts",
      "new/name.ts",
      "a/b.ts",
      "c/d.ts",
    ]);
  });

  it("githubOutputLines encode toolchain run flags", () => {
    const result = computeAffectedAreas({
      changedFiles: ["lib/web3/commercial-active.ts"],
    });
    const lines = githubOutputLines(result);
    assert.ok(lines.some((l) => l.startsWith("toolchain_jobs=")));
    assert.ok(lines.includes("run_e2e=true"));
    assert.ok(lines.includes("run_svm=true"));
    assert.ok(lines.includes("run_svm_ingest=true"));
  });

  it("force-all output runs every toolchain job", () => {
    const result = computeAffectedAreas({ changedFiles: [], forceAll: true });
    const lines = githubOutputLines(result);
    assert.ok(lines.includes("run_all_toolchain=true"));
    assert.ok(lines.includes("run_e2e=true"));
    assert.ok(lines.includes("run_svm=true"));
    assert.ok(lines.includes("run_svm_ingest=true"));
  });
});
