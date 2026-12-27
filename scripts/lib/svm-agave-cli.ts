/**
 * Sole owner: Agave / cargo CLI discovery for SVM build and upgrade.
 * PATH prepend matches svm/stand/run-stand.sh (Agave) and adds ~/.cargo/bin
 * because cargo-build-sbf starts cargo. Versions come from agave-pin.ts.
 */

import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  AGAVE_PLATFORM_TOOLS_VERSION,
  AGAVE_VERSION,
} from "../../lib/architecture/agave-pin.ts";

export const AGAVE_ACTIVE_BIN = join(
  homedir(),
  ".local/share/solana/install/active_release/bin",
);
export const CARGO_HOME_BIN = join(homedir(), ".cargo/bin");

export function prependAgaveCliPath(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const current = env.PATH ?? "";
  env.PATH = `${AGAVE_ACTIVE_BIN}:${CARGO_HOME_BIN}:${current}`;
  return env;
}

function runTool(
  command: string,
  args: string[],
): { status: number; stdout: string; stderr: string; error?: Error } {
  const r = spawnSync(command, args, {
    encoding: "utf8",
    env: process.env,
  });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    error: r.error,
  };
}

function refuseMissing(command: string, error: Error | undefined): never {
  const cause = error?.message ?? "not found on PATH";
  throw new Error(`svm-agave-cli: ${command} cannot start (${cause})`);
}

export function assertAgaveCliReady(opts?: {
  needBuild?: boolean;
}): void {
  prependAgaveCliPath();

  const solana = runTool("solana", ["--version"]);
  if (solana.error || solana.status !== 0) {
    refuseMissing("solana", solana.error);
  }
  const solanaText = `${solana.stdout}\n${solana.stderr}`;
  if (!solanaText.includes(AGAVE_VERSION)) {
    throw new Error(
      `svm-agave-cli: solana version is not ${AGAVE_VERSION} (${solanaText.trim() || "no output"})`,
    );
  }

  if (opts?.needBuild) {
    const cargo = runTool("cargo", ["--version"]);
    if (cargo.error || cargo.status !== 0) {
      refuseMissing("cargo", cargo.error);
    }
    const sbf = runTool("cargo-build-sbf", ["--version"]);
    if (sbf.error || sbf.status !== 0) {
      refuseMissing("cargo-build-sbf", sbf.error);
    }
    const sbfText = `${sbf.stdout}\n${sbf.stderr}`;
    if (!sbfText.includes(AGAVE_PLATFORM_TOOLS_VERSION)) {
      throw new Error(
        `svm-agave-cli: cargo-build-sbf platform-tools is not ${AGAVE_PLATFORM_TOOLS_VERSION} (${sbfText.trim() || "no output"})`,
      );
    }
  }
}
