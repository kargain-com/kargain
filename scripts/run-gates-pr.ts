/**
 * Derived `pnpm gates:pr` — runs the gates CI will run for this change set.
 * Change set = commits on HEAD against merge-base with origin/master
 * (`git diff --name-status base...HEAD`), same shape CI's affected-areas uses.
 * Gate list owner: lib/architecture/ci-verify-partition `computePrGatePlan`.
 * A missing host toolchain fails the named gate; nothing is skipped.
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  computePrGatePlan,
  findMissingGateToolchains,
  type FullGateScript,
} from "../lib/architecture/ci-verify-partition.ts";
import { collectChangedFilesFromGit } from "./ci-affected-areas.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Local Rust/Agave installs often live outside a non-login PATH. */
function gateEnv(): NodeJS.ProcessEnv {
  const extras = [
    join(homedir(), ".cargo", "bin"),
    join(homedir(), ".local", "share", "solana", "install", "active_release", "bin"),
  ];
  const path = [extras.join(":"), process.env.PATH ?? ""].filter(Boolean).join(":");
  return { ...process.env, PATH: path };
}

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

function mergeBaseWithOriginMaster(): string {
  return gitStdout(["merge-base", "HEAD", "origin/master"]);
}

function isCommandPresent(command: string): boolean {
  if (!/^[A-Za-z0-9_:-]+$/.test(command)) {
    throw new Error(`gates:pr: refused host-command probe for ${command}`);
  }
  const result = spawnSync("sh", ["-c", `command -v ${command}`], {
    cwd: ROOT,
    encoding: "utf8",
    env: gateEnv(),
    shell: false,
  });
  return result.status === 0;
}

function runGate(gate: FullGateScript): number {
  console.log(`gates:pr: running pnpm ${gate}`);
  const result = spawnSync("pnpm", [gate], {
    cwd: ROOT,
    stdio: "inherit",
    env: gateEnv(),
    shell: false,
  });
  if (result.error) {
    console.error(result.error);
    return 1;
  }
  return result.status === null ? 1 : result.status;
}

function main(): void {
  const base = mergeBaseWithOriginMaster();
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

  const missing = findMissingGateToolchains(plan.gates, isCommandPresent);
  if (missing.length > 0) {
    for (const m of missing) {
      console.error(
        `gates:pr: gate ${m.gate} requires host command '${m.command}' — not found`,
      );
    }
    process.exit(1);
  }

  for (const gate of plan.gates) {
    const status = runGate(gate);
    if (status !== 0) process.exit(status);
  }
}

main();
