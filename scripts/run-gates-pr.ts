/**
 * Derived `pnpm gates:pr` — runs the gates CI will run for this change set.
 * Change set = commits on HEAD against merge-base with origin/master.
 * Exit 0 means the content of HEAD passed: dirty working trees are refused.
 * Gate list owner: lib/architecture/ci-verify-partition `computePrGatePlan`.
 * Execution: scripts/lib/run-gates (shared with gates:<area>).
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { computePrGatePlan } from "../lib/architecture/ci-verify-partition.ts";
import { collectChangedFilesFromGit } from "./ci-affected-areas.ts";
import {
  dirtyWorkingTreePaths,
  readGitPorcelain,
  runGatesInOrder,
} from "./lib/run-gates.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function gitStdout(args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    shell: false,
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr || result.stdout || `exit ${result.status}`}`,
    );
  }
  return (result.stdout ?? "").trim();
}

function main(): void {
  const dirty = dirtyWorkingTreePaths({
    porcelainStdout: readGitPorcelain(ROOT),
  });
  if (dirty.length > 0) {
    console.error(
      "gates:pr: refusing a dirty working tree — commit or remove these paths so a green run describes HEAD:",
    );
    for (const p of dirty) console.error(`  ${p}`);
    process.exit(1);
  }

  const base = gitStdout(["merge-base", "HEAD", "origin/master"]);
  const head = gitStdout(["rev-parse", "HEAD"]);
  const changedFiles = collectChangedFilesFromGit({ base, head, cwd: ROOT });
  if (changedFiles.length === 0) {
    console.error(
      "gates:pr: zero changed files against origin/master merge-base — refusing (commit the change set first)",
    );
    process.exit(1);
  }

  const plan = computePrGatePlan({ changedFiles });
  console.log(
    `gates:pr: base=${base.slice(0, 12)} files=${changedFiles.length} ` +
      `affected=[${plan.affected.join(",")}] unmatched=${plan.unmatched} ` +
      `toolchain=[${plan.toolchainJobs.join(",")}] gates=${plan.gates.length}`,
  );

  const result = runGatesInOrder({
    label: "pr",
    gates: plan.gates,
    cwd: ROOT,
  });
  if (!result.ok) process.exit(result.exitCode);
}

main();
