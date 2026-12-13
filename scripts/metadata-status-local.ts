/**
 * Local Docker run of GET /metadata-status against planted pending URIs.
 * Owns Compose project `kargain-metadata-status` (Postgres only; no image
 * build). Trap removes that project's containers and volumes.
 *
 * Usage (from repo root):
 *   node --import tsx scripts/metadata-status-local.ts
 *
 * Prints the JSON body. Writes it to
 * test/fixtures/providers/ponder-metadata-status-local.json when that path is
 * tracked for Evidence.
 */

import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import pg from "pg";

import { POSTGRES_IMAGE } from "../lib/architecture/postgres-pin.ts";
import {
  METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS,
} from "../lib/metadata-capture/pass-timing.ts";
import { applyMetadataCaptureSchema } from "../lib/metadata-capture/schema.ts";
import { STORAGE_EPHEMERAL_RETENTION_MS } from "../lib/storage/storage-service-rows.ts";
import { loadMetadataStatus } from "../src/api/lib/ponder-metadata-status.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);

const PROJECT = "kargain-metadata-status";
const PG_PORT = 55451;
const HTTP_PORT = 42111;
const PG_USER = "ponder";
const PG_PASSWORD = "status_local";
const PG_DB = "kargain_ponder";
const DATABASE_URL = `postgresql://${PG_USER}:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/${PG_DB}`;
const FIXTURE = join(
  ROOT,
  "test/fixtures/providers/ponder-metadata-status-local.json",
);

process.env.DATABASE_SCHEMA = "kargain";
process.env.DATABASE_URL = DATABASE_URL;

const workdir = join(tmpdir(), `${PROJECT}-${process.pid}`);
mkdirSync(workdir, { recursive: true });
const composeFile = join(workdir, "compose.yml");

writeFileSync(
  composeFile,
  `services:
  postgres:
    image: ${POSTGRES_IMAGE}
    environment:
      POSTGRES_USER: ${PG_USER}
      POSTGRES_PASSWORD: ${PG_PASSWORD}
      POSTGRES_DB: ${PG_DB}
    ports:
      - "127.0.0.1:${PG_PORT}:5432"
`,
);

function compose(args: string[]): void {
  const r = spawnSync(
    "docker",
    ["compose", "-p", PROJECT, "-f", composeFile, ...args],
    { encoding: "utf8" },
  );
  if (r.status !== 0) {
    throw new Error(
      `docker compose ${args.join(" ")}\n${r.stderr || r.stdout}`,
    );
  }
}

let cleaned = false;
function cleanup(): void {
  if (cleaned) return;
  cleaned = true;
  spawnSync(
    "docker",
    ["compose", "-p", PROJECT, "-f", composeFile, "down", "-v", "--remove-orphans"],
    { encoding: "utf8" },
  );
}

process.on("exit", cleanup);
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(143);
});

function arUri(ch: string): string {
  return `ar://${ch.repeat(43)}`;
}

async function waitForPostgres(): Promise<void> {
  for (let i = 0; i < 90; i++) {
    const r = spawnSync(
      "docker",
      [
        "compose",
        "-p",
        PROJECT,
        "-f",
        composeFile,
        "exec",
        "-T",
        "postgres",
        "psql",
        "-h",
        "127.0.0.1",
        "-U",
        PG_USER,
        "-d",
        PG_DB,
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "SELECT 1",
      ],
      { encoding: "utf8", env: { ...process.env, PGPASSWORD: PG_PASSWORD } },
    );
    if (r.status === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Postgres did not become ready (kargain-metadata-status)");
}

async function plant(pool: pg.Pool, nowMs: number): Promise<void> {
  await pool.query(`CREATE SCHEMA IF NOT EXISTS kargain`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS kargain.passport (
      id TEXT PRIMARY KEY,
      chain_id INTEGER NOT NULL,
      token_uri TEXT NOT NULL DEFAULT '',
      last_metadata_change_at BIGINT NOT NULL DEFAULT 0
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS kargain.verifier (
      id TEXT PRIMARY KEY,
      chain_id INTEGER NOT NULL,
      metadata_uri TEXT NOT NULL DEFAULT '',
      joined_at BIGINT NOT NULL DEFAULT 0
    )
  `);
  await applyMetadataCaptureSchema(pool);
  await pool.query(
    `INSERT INTO kargain_metadata.capture_pass (id, completed_at)
     VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET completed_at = EXCLUDED.completed_at`,
    [new Date(nowMs - 60_000).toISOString()],
  );

  const freshSec = Math.floor((nowMs - 60_000) / 1000);
  const pastBoundSec = Math.floor(
    (nowMs - METADATA_CAPTURE_RECOVERABLE_PENDING_BOUND_MS - 60_000) / 1000,
  );
  const pastRetentionSec = Math.floor(
    (nowMs - STORAGE_EPHEMERAL_RETENTION_MS - 60_000) / 1000,
  );
  const joinSec = Math.floor(
    (nowMs - STORAGE_EPHEMERAL_RETENTION_MS - 60_000) / 1000,
  );

  await pool.query(
    `INSERT INTO kargain.passport (id, chain_id, token_uri, last_metadata_change_at) VALUES
      ('fresh', 84532, $1, $2),
      ('past-bound', 84532, $3, $4),
      ('past-retention', 84532, $5, $6)`,
    [
      arUri("A"),
      freshSec,
      arUri("B"),
      pastBoundSec,
      arUri("C"),
      pastRetentionSec,
    ],
  );
  await pool.query(
    `INSERT INTO kargain.verifier (id, chain_id, metadata_uri, joined_at)
     VALUES ('verifier-no-time', 84532, $1, $2)`,
    [arUri("D"), joinSec],
  );
}

async function main(): Promise<void> {
  compose(["down", "-v", "--remove-orphans"]);
  compose(["up", "-d"]);
  await waitForPostgres();

  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  const nowMs = Date.now();
  await plant(pool, nowMs);

  const server = createServer((req, res) => {
    void (async () => {
      const url = req.url?.split("?")[0] ?? "";
      if (url !== "/metadata-status") {
        res.writeHead(404);
        res.end();
        return;
      }
      const body = await loadMetadataStatus(pool);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(HTTP_PORT, "127.0.0.1", () => resolve());
  });

  const res = await fetch(`http://127.0.0.1:${HTTP_PORT}/metadata-status`);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GET /metadata-status HTTP ${res.status}: ${text}`);
  }
  const parsed = JSON.parse(text) as Record<string, unknown>;
  writeFileSync(FIXTURE, `${JSON.stringify(parsed, null, 2)}\n`);
  process.stdout.write(`GET http://127.0.0.1:${HTTP_PORT}/metadata-status\n`);
  process.stdout.write(`${JSON.stringify(parsed, null, 2)}\n`);

  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  await pool.end();
}

main().catch((err: unknown) => {
  process.stderr.write(
    `${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  cleanup();
  process.exit(1);
});
