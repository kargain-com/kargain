/**
 * Thin CLI: compute affected toolchain areas for a PR diff.
 * Owner of the decision: lib/architecture/ci-verify-partition.ts.
 *
 * Usage:
 *   node --import tsx scripts/ci-affected-areas.ts [--force-all] [file...]
 *   CHANGED_FILES sep by newline on stdin when no file args.
 *
 * Prints JSON AffectedAreasResult to stdout.
 */
import { readFileSync } from "node:fs";

import {
  computeAffectedAreas,
  type AffectedAreasResult,
} from "../lib/architecture/ci-verify-partition.ts";

function readChangedFiles(argv: string[]): string[] {
  const files = argv.filter((a) => a !== "--force-all");
  if (files.length > 0) return files;
  const stdin = readFileSync(0, "utf8");
  return stdin
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function main(): void {
  const argv = process.argv.slice(2);
  const forceAll = argv.includes("--force-all");
  const changedFiles = forceAll ? [] : readChangedFiles(argv);
  const result: AffectedAreasResult = computeAffectedAreas({
    changedFiles,
    forceAll,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

main();
