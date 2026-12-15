/**
 * Shared helpers for the process-level metadata-capture replay suite.
 */

import { createHash, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, createWriteStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export type ReplayIds = {
  passportId: string;
  passportUri: string;
  karProId: string;
  karProUri: string;
  make: string;
  vin: string;
  slug: string;
};

export type ReplayAnswers = {
  passport: {
    id: string;
    make: string;
    vin: string;
    model: string;
    tokenUri: string;
  };
  verifier: {
    address: string;
    slug: string;
    locationLabel: string;
    metadataURI: string;
  };
};

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
/** Default dedicated port — never 42069 (developer / e2e Ponder). */
const DEFAULT_REPLAY_PONDER_PORT = 42135;
const FETCH_BUDGET_MS = 2_000;

function replayPonderPort(): number {
  const raw = process.env.KARGAIN_METADATA_REPLAY_PONDER_PORT;
  if (raw == null || raw.trim() === "") return DEFAULT_REPLAY_PONDER_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n === 42069) {
    throw new Error(
      `KARGAIN_METADATA_REPLAY_PONDER_PORT must be a positive port ≠ 42069; got ${JSON.stringify(raw)}`,
    );
  }
  return n;
}

export function requireReplayEnv(): {
  ponderUrl: string;
  ponderPort: number;
  databaseUrl: string;
  ids: ReplayIds;
  root: string;
  workdir: string;
  gatewayBase: string;
} {
  if (process.env.KARGAIN_METADATA_REPLAY !== "1") {
    throw new Error("KARGAIN_METADATA_REPLAY=1 required (run via harness script)");
  }
  const idsPath = process.env.KARGAIN_METADATA_REPLAY_IDS_PATH;
  const workdir = process.env.KARGAIN_METADATA_REPLAY_WORKDIR;
  const databaseUrl = process.env.DATABASE_URL;
  const gatewayBase =
    process.env.KARGAIN_METADATA_REPLAY_FIXTURE_GATEWAY?.replace(/\/$/, "");
  if (!idsPath || !workdir || !databaseUrl || !gatewayBase) {
    throw new Error(
      "replay harness env incomplete (need KARGAIN_METADATA_REPLAY_FIXTURE_GATEWAY)",
    );
  }
  const ponderPort = replayPonderPort();
  const ids = JSON.parse(readFileSync(idsPath, "utf8")) as ReplayIds;
  return {
    ponderUrl:
      process.env.PONDER_SQL_API_URL ?? `http://127.0.0.1:${ponderPort}`,
    ponderPort,
    databaseUrl,
    ids,
    root: ROOT,
    workdir,
    gatewayBase,
  };
}

export function randomWriterSchema(): string {
  return `k_${randomBytes(20).toString("hex")}`;
}

export async function waitReady(
  ponderUrl: string,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${ponderUrl}/ready`, {
        signal: AbortSignal.timeout(FETCH_BUDGET_MS),
      });
      if (res.ok) return;
    } catch {
      // not up / aborted
    }
    await delay(500);
  }
  throw new Error(`${ponderUrl}/ready not 200 within ${timeoutMs}ms`);
}

export async function pollJson(
  url: string,
  predicate: (body: Record<string, unknown>) => boolean,
  timeoutMs = 90_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(FETCH_BUDGET_MS),
      });
      lastStatus = res.status;
      if (res.ok) {
        const body = (await res.json()) as Record<string, unknown>;
        if (predicate(body)) return body;
      }
    } catch {
      // retry
    }
    await delay(1000);
  }
  throw new Error(`poll ${url} timed out (last status ${lastStatus})`);
}

export type PonderHandle = {
  child: ChildProcess;
  schema: string;
  logPath: string;
  port: number;
  stop: () => Promise<void>;
};

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid == null) return;
  try {
    // Negative PID: signal the process group started with detached: true.
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

async function waitPortFree(port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/ready`, {
        signal: AbortSignal.timeout(500),
      });
      // Any HTTP answer means something still owns the port.
    } catch (err) {
      const name =
        err instanceof Error ? err.name : typeof err === "string" ? err : "";
      // Timeout / abort: peer may still be bound. Connection refused: free.
      if (name === "TimeoutError" || name === "AbortError") {
        await delay(200);
        continue;
      }
      return;
    }
    await delay(200);
  }
  throw new Error(`port ${port} still occupied after ${timeoutMs}ms`);
}

function recordOwnedPonderPid(workdir: string, pid: number): void {
  appendFileSync(join(workdir, "ponder.pids"), `${pid}\n`, "utf8");
}

export async function startPonder(args: {
  root: string;
  schema: string;
  databaseUrl: string;
  logPath: string;
  cwd?: string;
  workdir: string;
  port?: number;
  /** Fixture gateway base URL kept across live/blocked identities. */
  arweaveGateway?: string;
}): Promise<PonderHandle> {
  const port = args.port ?? replayPonderPort();
  if (port === 42069) {
    throw new Error("replay Ponder must not bind 42069 (developer / e2e default)");
  }
  await waitPortFree(port);

  const log = createWriteStream(args.logPath, { flags: "w" });
  const child = spawn(
    "pnpm",
    ["ponder:start", "--schema", args.schema, "-p", String(port)],
    {
      cwd: args.cwd ?? args.root,
      detached: true,
      env: {
        ...process.env,
        DATABASE_URL: args.databaseUrl,
        DATABASE_SCHEMA: args.schema,
        PONDER_ENABLE_LOCAL: "1",
        PONDER_LOCAL_ONLY: "1",
        PONDER_RPC_URL_31337: "http://127.0.0.1:8545",
        PONDER_START_BLOCK_31337: "0",
        PONDER_SQL_API_URL: `http://127.0.0.1:${port}`,
        KARGAIN_METADATA_REPLAY_PONDER_PORT: String(port),
        ...(args.arweaveGateway
          ? {
              KARGAIN_METADATA_REPLAY_FIXTURE_GATEWAY: args.arweaveGateway,
            }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (child.pid != null) {
    recordOwnedPonderPid(args.workdir, child.pid);
  }
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);

  return {
    child,
    schema: args.schema,
    logPath: args.logPath,
    port,
    stop: async () => {
      if (child.exitCode != null) {
        log.end();
        await waitPortFree(port).catch(() => undefined);
        return;
      }
      killProcessTree(child, "SIGTERM");
      const deadline = Date.now() + 15_000;
      while (child.exitCode == null && Date.now() < deadline) {
        await delay(200);
      }
      if (child.exitCode == null) killProcessTree(child, "SIGKILL");
      await delay(500);
      log.end();
      await waitPortFree(port).catch(() => undefined);
    },
  };
}

export function answersFingerprint(a: ReplayAnswers): string {
  return createHash("sha256")
    .update(JSON.stringify(a))
    .digest("hex")
    .slice(0, 16);
}

export function answersEqual(a: ReplayAnswers, b: ReplayAnswers): boolean {
  return (
    a.passport.make === b.passport.make &&
    a.passport.vin === b.passport.vin &&
    a.passport.model === b.passport.model &&
    a.verifier.slug === b.verifier.slug &&
    a.verifier.locationLabel === b.verifier.locationLabel
  );
}
