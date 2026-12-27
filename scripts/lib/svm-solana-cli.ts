/**
 * Async Solana CLI runner for upgrade and other materialized-deployer callers
 * that must stay interruptible. Every call still passes -u and --keypair when
 * the caller supplies them. The CLI child runs in its own process group and
 * dies with the command, including when the command is killed.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const CHILD = fileURLToPath(new URL("./svm-solana-cli-child.mjs", import.meta.url));
const children = new Set<ChildProcess>();

function killChildGroup(child: ChildProcess): void {
  if (child.pid == null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

export function killTrackedSolanaCli(): void {
  for (const child of children) {
    killChildGroup(child);
  }
}

export function runSolanaCli(
  args: string[],
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, "solana", ...args], {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      children.delete(child);
      reject(new Error(`solana cannot start (${err.message})`));
    });
    child.on("close", (status) => {
      children.delete(child);
      child.stdin?.end();
      resolve({ status: status ?? 1, stdout, stderr });
    });
  });
}
