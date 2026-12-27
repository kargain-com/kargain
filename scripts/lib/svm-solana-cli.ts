/**
 * Async Solana CLI runner for upgrade and other materialized-deployer callers
 * that must stay interruptible. Every call still passes -u and --keypair when
 * the caller supplies them.
 */

import { spawn, type ChildProcess } from "node:child_process";

const children = new Set<ChildProcess>();

export function killTrackedSolanaCli(): void {
  for (const child of children) {
    child.kill("SIGTERM");
  }
}

export function runSolanaCli(
  args: string[],
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("solana", args, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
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
      resolve({ status: status ?? 1, stdout, stderr });
    });
  });
}
