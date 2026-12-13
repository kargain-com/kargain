/**
 * metadata-capture service — sole runtime writer to kargain_metadata (ADR 0020).
 * Separate process from svm-ingest (same image, own command).
 */

import { createRequire } from "node:module";

import pg from "pg";

import { createHttpCaptureWorld } from "../lib/metadata-capture/http-gateway.js";
import {
  createMetadataCaptureHttpServer,
  METADATA_CAPTURE_PORT,
} from "../lib/metadata-capture/http-server.js";
import { readLastPassCompletedAt } from "../lib/metadata-capture/pass-status.js";
import {
  countPendingUris,
  listPendingUris,
} from "../lib/metadata-capture/pending-uris.js";
import { rederiveStoredFields } from "../lib/metadata-capture/rederive-fields.js";
import { productMetadataCapture } from "../lib/metadata-capture/run-pass.js";
import { applyMetadataCaptureSchema } from "../lib/metadata-capture/schema.js";
import { METADATA_CAPTURE_PASS_INTERVAL_MS } from "../lib/metadata-capture/pass-timing.js";

const require = createRequire(import.meta.url);
try {
  require("dotenv").config({ path: ".env.local" });
} catch {
  /* optional */
}

function databaseUrl(): string {
  const fromEnv =
    process.env.DATABASE_URL?.trim() ||
    process.env.SVM_INGEST_DATABASE_URL?.trim();
  if (fromEnv == null || fromEnv === "") {
    throw new Error("metadata_capture_missing_database_url");
  }
  return fromEnv;
}

async function main(): Promise<void> {
  const pool = new pg.Pool({ connectionString: databaseUrl() });
  await applyMetadataCaptureSchema(pool);
  await rederiveStoredFields(pool);

  let schemaApplied = true;
  let shuttingDown = false;

  const health = createMetadataCaptureHttpServer({
    port: METADATA_CAPTURE_PORT,
    getSnapshot: async () => {
      const lastPassCompletedAt = await readLastPassCompletedAt(pool);
      const pendingUriCount = await countPendingUris(pool);
      return {
        ready: schemaApplied && !shuttingDown,
        schemaApplied,
        lastPassCompletedAt,
        pendingUriCount,
      };
    },
  });
  await health.whenListening;

  const followAbort = new AbortController();

  const runLoop = async () => {
    while (!followAbort.signal.aborted) {
      try {
        const pending = await listPendingUris(pool);
        // Gateways are resolved per URI from the storage row (ADR §c) — no union.
        const world = createHttpCaptureWorld();
        // Always complete a pass (marks capture_pass) even with an empty list.
        await productMetadataCapture.runPass(pool, world, pending);
      } catch (err) {
        console.error("metadata-capture pass error:", err);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, METADATA_CAPTURE_PASS_INTERVAL_MS);
        followAbort.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
    }
  };

  const loopDone = runLoop();

  const shutdown = async () => {
    shuttingDown = true;
    followAbort.abort();
    await loopDone;
    await health.close();
    await pool.end();
  };

  process.on("SIGTERM", () => {
    void shutdown().then(() => process.exit(0));
  });
  process.on("SIGINT", () => {
    void shutdown().then(() => process.exit(0));
  });
}

main().catch((err) => {
  console.error("metadata-capture failed:", err);
  process.exit(1);
});
