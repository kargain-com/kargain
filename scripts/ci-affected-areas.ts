/**
 * CI affected-areas: run the PR (or force-all) diff, decide toolchain jobs,
 * write `$GITHUB_OUTPUT`. Decision owner: lib/architecture/ci-verify-partition.
 *
 * Usage:
 *   node --import tsx scripts/ci-affected-areas.ts --force-all
 *   node --import tsx scripts/ci-affected-areas.ts --event pull_request --base <sha> --head <sha>
 *
 * With no files and no --force-all the script exits non-zero (no stdin fallback).
 */
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

import {
  CI_JOBS,
  computeAffectedAreas,
  type AffectedAreasResult,
} from "../lib/architecture/ci-verify-partition.ts";

export function parseNameStatusLines(stdout: string): string[] {
  const files: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    const cols = line.split("\t");
    const status = cols[0] ?? "";
    if (/^R/.test(status)) {
      // rename: status\told\tnew
      if (cols[1]) files.push(cols[1]);
      if (cols[2]) files.push(cols[2]);
      continue;
    }
    if (cols[1]) files.push(cols[1]);
  }
  return files;
}

export function collectChangedFilesFromGit(args: {
  base: string;
  head: string;
  cwd?: string;
}): string[] {
  const result = spawnSync(
    "git",
    ["diff", "--name-status", "--find-renames", `${args.base}...${args.head}`],
    {
      encoding: "utf8",
      cwd: args.cwd,
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `git diff failed: ${result.stderr || result.stdout || `exit ${result.status}`}`,
    );
  }
  return parseNameStatusLines(result.stdout ?? "");
}

export function githubOutputLines(result: AffectedAreasResult): string[] {
  const jobs = result.toolchainJobs;
  const lines = [
    `affected=${result.affected.join(",")}`,
    `unmatched=${result.unmatched ? "true" : "false"}`,
    `run_all_toolchain=${result.runAllToolchain ? "true" : "false"}`,
    `toolchain_jobs=${jobs.join(",")}`,
  ];
  for (const job of CI_JOBS) {
    if (job.runFlag == null) continue;
    lines.push(
      `${job.runFlag}=${jobs.includes(job.id) ? "true" : "false"}`,
    );
  }
  return lines;
}

function writeGithubOutput(lines: string[]): void {
  const path = process.env.GITHUB_OUTPUT;
  if (path == null || path === "") {
    for (const line of lines) process.stdout.write(line + "\n");
    return;
  }
  appendFileSync(path, lines.map((l) => l + "\n").join(""), "utf8");
}

function parseArgs(argv: string[]): {
  forceAll: boolean;
  event: string | null;
  base: string | null;
  head: string | null;
} {
  let forceAll = false;
  let event: string | null = null;
  let base: string | null = null;
  let head: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--force-all") {
      forceAll = true;
      continue;
    }
    if (a === "--event") {
      event = argv[++i] ?? null;
      continue;
    }
    if (a === "--base") {
      const v = argv[++i] ?? "";
      base = v === "" ? null : v;
      continue;
    }
    if (a === "--head") {
      const v = argv[++i] ?? "";
      head = v === "" ? null : v;
      continue;
    }
    throw new Error(`unknown argument: ${a}`);
  }
  return { forceAll, event, base, head };
}

function main(): void {
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv);
  const eventName =
    parsed.event ?? process.env.EVENT_NAME ?? process.env.GITHUB_EVENT_NAME ?? "";

  let result: AffectedAreasResult;
  if (parsed.forceAll || (eventName !== "" && eventName !== "pull_request")) {
    result = computeAffectedAreas({ changedFiles: [], forceAll: true });
  } else {
    const base =
      parsed.base ?? process.env.PR_BASE_SHA ?? "";
    const head =
      parsed.head ?? process.env.PR_HEAD_SHA ?? "";
    if (!base || !head) {
      throw new Error(
        "pull_request affected-areas requires --base/--head or PR_BASE_SHA/PR_HEAD_SHA",
      );
    }
    const changedFiles = collectChangedFilesFromGit({ base, head });
    if (changedFiles.length === 0) {
      console.error(
        "ci-affected-areas: zero changed files without --force-all",
      );
      process.exit(1);
    }
    result = computeAffectedAreas({ changedFiles });
  }

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  writeGithubOutput(githubOutputLines(result));
}

const isMain =
  process.argv[1] != null &&
  (process.argv[1].endsWith("ci-affected-areas.ts") ||
    process.argv[1].endsWith("ci-affected-areas.js"));
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
