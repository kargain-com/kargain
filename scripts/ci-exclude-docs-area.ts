/**
 * Drop the docs area from a CI toolchain checkout.
 *
 * Patterns come only from `docsAreaSparseCheckoutPatterns()` (AREA_GATE_MAP.docs.paths).
 * Uses non-cone sparse-checkout so `git status --porcelain` stays empty.
 *
 * Usage (after actions/checkout, before Install / first gate):
 *   node --import tsx scripts/ci-exclude-docs-area.ts
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

import { docsAreaSparseCheckoutPatterns } from "../lib/architecture/ci-verify-partition.ts";

function git(args: string[], cwd = process.cwd()): string {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    cwd,
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr || result.stdout || `exit ${result.status}`}`,
    );
  }
  return result.stdout ?? "";
}

/** Sentinel paths that must be absent after exclusion (any one proves the area is gone). */
const DOCS_ABSENCE_SENTINELS = ["docs", "AGENTS.md", "README.md"] as const;

export function excludeDocsAreaFromCheckout(cwd = process.cwd()): void {
  const patterns = docsAreaSparseCheckoutPatterns();
  git(["sparse-checkout", "init", "--no-cone"], cwd);
  git(["sparse-checkout", "set", "--no-cone", ...patterns], cwd);
  // Re-materialize the working tree against the new patterns.
  git(["checkout", "-f", "HEAD"], cwd);

  const porcelain = git(["status", "--porcelain"], cwd);
  if (porcelain.trim() !== "") {
    throw new Error(
      `docs-area exclude left a dirty tree:\n${porcelain}`,
    );
  }

  for (const p of DOCS_ABSENCE_SENTINELS) {
    if (existsSync(`${cwd}/${p}`)) {
      throw new Error(`docs-area exclude left ${p} on disk`);
    }
  }
}

function main(): void {
  excludeDocsAreaFromCheckout();
  process.stdout.write("docs area excluded from checkout\n");
}

const isMain =
  process.argv[1] != null &&
  (process.argv[1].endsWith("ci-exclude-docs-area.ts") ||
    process.argv[1].endsWith("ci-exclude-docs-area.js"));
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
