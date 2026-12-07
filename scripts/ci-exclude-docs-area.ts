/**
 * Drop the docs area from a CI toolchain checkout.
 *
 * Patterns come only from `docsAreaSparseCheckoutPatterns()` (AREA_GATE_MAP.docs.paths).
 * Uses non-cone sparse-checkout so `git status --porcelain` stays empty.
 * Refuses a dirty tree before touching anything; never force-checkouts.
 *
 * Usage (after Install, before the first gate):
 *   node --import tsx scripts/ci-exclude-docs-area.ts
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

import {
  AREA_GATE_MAP,
  docsAreaSparseCheckoutPatterns,
  pathMatchesAnyGlob,
} from "../lib/architecture/ci-verify-partition.ts";
import { dirtyWorkingTreePaths } from "./lib/run-gates.ts";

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

/** Tracked paths that belong to the docs area (index), derived from AREA_GATE_MAP.docs.paths. */
export function trackedDocsAreaPaths(cwd = process.cwd()): string[] {
  const listed = git(["ls-files", "-z"], cwd);
  const out: string[] = [];
  for (const raw of listed.split("\0")) {
    if (raw === "") continue;
    const file = raw.replace(/\\/g, "/");
    if (pathMatchesAnyGlob(file, AREA_GATE_MAP.docs.paths)) out.push(file);
  }
  return out;
}

export function excludeDocsAreaFromCheckout(cwd = process.cwd()): void {
  const dirty = dirtyWorkingTreePaths({
    porcelainStdout: git(["status", "--porcelain"], cwd),
  });
  if (dirty.length > 0) {
    throw new Error(
      `docs-area exclude refuses a dirty tree:\n${dirty.join("\n")}`,
    );
  }

  const docsTracked = trackedDocsAreaPaths(cwd);
  if (docsTracked.length === 0) {
    throw new Error(
      "docs-area exclude: no tracked docs-area paths in the index (empty measurement)",
    );
  }

  const patterns = docsAreaSparseCheckoutPatterns();
  git(["sparse-checkout", "init", "--no-cone"], cwd);
  // `set` updates the working tree; never `checkout -f`.
  git(["sparse-checkout", "set", "--no-cone", ...patterns], cwd);

  const porcelain = git(["status", "--porcelain"], cwd);
  if (porcelain.trim() !== "") {
    throw new Error(
      `docs-area exclude left a dirty tree:\n${porcelain}`,
    );
  }

  const stillOnDisk = docsTracked.filter((p) => existsSync(`${cwd}/${p}`));
  if (stillOnDisk.length > 0) {
    throw new Error(
      `docs-area exclude left tracked docs paths on disk:\n${stillOnDisk.join("\n")}`,
    );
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
