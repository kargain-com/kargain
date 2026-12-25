/**
 * Export for a history archive publication (ADR 0023 §g, §l). Read-only.
 * Runs in the `ponder-deploy` tooling service and writes one digest-trailed
 * stream on standard output:
 *
 *   docker compose --profile deploy run --rm -T ponder-deploy \
 *     node --import tsx scripts/history-archive/export.ts > export.ndjson
 */
import pg from "pg";

import { resolvePonderConnectionString } from "../lib/ponder-env.ts";
import { exportHistory } from "./export-snapshot.ts";

async function main(): Promise<void> {
  const connectionString = resolvePonderConnectionString();
  if (!connectionString) throw new Error("DATABASE_URL is required");
  const pool = new pg.Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  try {
    const result = await exportHistory(
      client,
      (chunk) => process.stdout.write(chunk),
      (line) => process.stderr.write(`${line}\n`),
    );
    process.stderr.write(`${JSON.stringify({ exported: result })}\n`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
