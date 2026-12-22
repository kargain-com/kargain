/**
 * `pnpm history-archive:restore-dumps`: restore the `kargain_svm_raw` and
 * `kargain_metadata` dumps the manifest records into empty stores, before
 * `svm-ingest` and `metadata-capture` start (ADR 0023 §h, correction
 * 2026-12-22). Database: `DATABASE_URL`.
 *
 * Assets come from their public release URLs. `--manifest <file>` and
 * `--assets-dir <dir>` restore a candidate publication from the build output
 * before it is published (restore drill); the checks are the same.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import pg from "pg";

import { HISTORY_ARCHIVE_MANIFEST } from "../../lib/history-archive/manifest.ts";
import type { HistoryArchiveManifest } from "../../lib/history-archive/manifest.ts";
import { resolvePonderConnectionString } from "../lib/ponder-env.ts";
import { restoreDumps } from "./dump-restore.ts";
import { fetchPublicAsset, historyArchiveAssetUrl } from "./served-set.ts";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      manifest: { type: "string" },
      "assets-dir": { type: "string" },
    },
    strict: true,
  });
  const manifest: HistoryArchiveManifest = values.manifest
    ? (JSON.parse(readFileSync(values.manifest, "utf8")) as HistoryArchiveManifest)
    : HISTORY_ARCHIVE_MANIFEST;
  const assetsDir = values["assets-dir"];
  const connectionString = resolvePonderConnectionString();
  if (!connectionString) throw new Error("DATABASE_URL is required");
  const pool = new pg.Pool({ connectionString, max: 2 });
  try {
    const outcomes = await restoreDumps({
      pool,
      manifest,
      readAsset: async (record) =>
        assetsDir
          ? readFileSync(join(assetsDir, record.asset.name))
          : fetchPublicAsset(historyArchiveAssetUrl(record.asset)),
    });
    for (const o of outcomes) process.stdout.write(`${JSON.stringify(o)}\n`);
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
