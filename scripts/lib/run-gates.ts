/**
 * Sole owner: run an ordered gate list with shared PATH, host-command
 * preflight, and named failure. Used by `gates:<area>` and `gates:pr`.
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  findMissingGateToolchains,
  type FullGateScript,
} from "../../lib/architecture/ci-verify-partition.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** Local Rust/Agave installs often live outside a non-login PATH. */
export function gateEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const extras = [
    join(homedir(), ".cargo", "bin"),
    join(
      homedir(),
      ".local",
      "share",
      "solana",
      "install",
      "active_release",
      "bin",
    ),
  ];
  const path = [extras.join(":"), env.PATH ?? ""].filter(Boolean).join(":");
  return { ...env, PATH: path };
}

export function isGateHostCommandPresent(
  command: string,
  env: NodeJS.ProcessEnv = gateEnv(),
): boolean {
  if (!/^[A-Za-z0-9_:-]+$/.test(command)) {
    throw new Error(`run-gates: refused host-command probe for ${command}`);
  }
  const result = spawnSync("sh", ["-c", `command -v ${command}`], {
    cwd: ROOT,
    encoding: "utf8",
    env,
    shell: false,
  });
  return result.status === 0;
}

/**
 * Parse `git status --porcelain` into path names (ignored files are absent).
 * Paths may appear twice for rename (old + new); callers dedupe as needed.
 */
export function pathsFromGitPorcelain(porcelain: string): string[] {
  const paths: string[] = [];
  for (const raw of porcelain.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.length === 0) continue;
    // XY PATH or XY ORIG -> NEW (rename)
    const body = line.slice(3);
    if (body.includes(" -> ")) {
      const [from, to] = body.split(" -> ");
      if (from) paths.push(from.trim());
      if (to) paths.push(to.trim());
      continue;
    }
    paths.push(body.trim());
  }
  return paths;
}

export function dirtyWorkingTreePaths(args: {
  porcelainStdout: string;
}): string[] {
  return [...new Set(pathsFromGitPorcelain(args.porcelainStdout))];
}

export function readGitPorcelain(cwd: string = ROOT): string {
  const result = spawnSync("git", ["status", "--porcelain"], {
    cwd,
    encoding: "utf8",
    shell: false,
  });
  if (result.status !== 0) {
    throw new Error(
      `git status --porcelain failed: ${result.stderr || result.stdout || `exit ${result.status}`}`,
    );
  }
  return result.stdout ?? "";
}

export type RunGatesResult = {
  ok: boolean;
  /** Set when a gate failed; also printed as the last line of output. */
  failedGate?: FullGateScript;
  exitCode: number;
};

/**
 * Preflight host commands, then run each gate via `pnpm <gate>`.
 * On failure the last stderr/stdout line names the gate.
 */
export function runGatesInOrder(args: {
  label: string;
  gates: readonly FullGateScript[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isCommandPresent?: (command: string) => boolean;
}): RunGatesResult {
  const cwd = args.cwd ?? ROOT;
  const env = args.env ?? gateEnv();
  const isPresent =
    args.isCommandPresent ??
    ((command: string) => isGateHostCommandPresent(command, env));

  const missing = findMissingGateToolchains(args.gates, isPresent);
  if (missing.length > 0) {
    for (const m of missing) {
      console.error(
        `gates:${args.label}: gate ${m.gate} requires host command '${m.command}' — not found`,
      );
    }
    const failedGate = missing[0]!.gate;
    console.error(
      `gates:${args.label}: gate ${failedGate} failed (missing host command)`,
    );
    return { ok: false, failedGate, exitCode: 1 };
  }

  for (const gate of args.gates) {
    console.log(`gates:${args.label}: running pnpm ${gate}`);
    const result = spawnSync("pnpm", [gate], {
      cwd,
      stdio: "inherit",
      env,
      shell: false,
    });
    if (result.error) {
      console.error(result.error);
      console.error(
        `gates:${args.label}: gate ${gate} failed (exit 1)`,
      );
      return { ok: false, failedGate: gate, exitCode: 1 };
    }
    const status = result.status === null ? 1 : result.status;
    if (status !== 0) {
      console.error(
        `gates:${args.label}: gate ${gate} failed (exit ${status})`,
      );
      return { ok: false, failedGate: gate, exitCode: status };
    }
  }
  return { ok: true, exitCode: 0 };
}
