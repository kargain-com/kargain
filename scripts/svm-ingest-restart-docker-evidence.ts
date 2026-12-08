/**
 * Docker Evidence for #118: seed raw fixtures, replay (start), digest,
 * replay again (restart), digest — must match. No RPC.
 *
 * Invoked inside the svm-ingest image against a local Postgres.
 */
import pg from "pg";

import { projectionReplayDigestFromPool } from "../lib/svm/projection-replay-digest.js";
import { ingestBlockFromFixture } from "../svm-ingest/ingest-loop.js";
import { replayProjectionFromRaw } from "../svm-ingest/projection-rebuild.js";
import { createProjectionProjector } from "../svm-ingest/projection-projector.js";
import {
  applySvmProjectionSchema,
  createSvmProjectionWriter,
} from "../svm-ingest/svm-projection-writer.js";
import {
  applySvmRawSchema,
  createSvmRawWriter,
} from "../svm-ingest/svm-raw-writer.js";
import {
  FIXTURE_BLOCK_PROVENANCE,
  FIXTURE_BLOCK_URI_V2,
  FIXTURE_FOLLOWED_PROGRAMS,
  FIXTURE_NAMESPACE,
  fixtureMetadataFetcher,
} from "../test/fixtures/svm-ingest/fixture-block.js";

async function main(): Promise<void> {
  if (process.env.SVM_INGEST_RPC_URL?.trim()) {
    throw new Error("SVM_INGEST_RPC_URL must be unset for restart evidence");
  }

  const databaseUrl =
    process.env.SVM_INGEST_DATABASE_URL?.trim() ??
    process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("SVM_INGEST_DATABASE_URL or DATABASE_URL required");
  }

  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    await pool.query(`DROP SCHEMA IF EXISTS kargain_svm_projection CASCADE`);
    await pool.query(`DROP SCHEMA IF EXISTS kargain_svm_raw CASCADE`);
    await applySvmRawSchema(pool);
    await applySvmProjectionSchema(pool);

    const rawWriter = createSvmRawWriter(pool);
    const projectionWriter = createSvmProjectionWriter(pool);
    const projector = createProjectionProjector(pool, projectionWriter, {
      namespace: FIXTURE_NAMESPACE,
    });

    let lastSlot = FIXTURE_BLOCK_PROVENANCE.slot - 1;
    for (const block of [FIXTURE_BLOCK_PROVENANCE, FIXTURE_BLOCK_URI_V2]) {
      await ingestBlockFromFixture({
        namespace: FIXTURE_NAMESPACE,
        block,
        followedPrograms: FIXTURE_FOLLOWED_PROGRAMS,
        writer: rawWriter,
        projector,
        lastContiguousSlot: lastSlot,
        metadataFetcher: fixtureMetadataFetcher(),
      });
      lastSlot = block.slot;
    }

    // First start: rebuild from raw (same owner as main.ts before catch-up).
    await replayProjectionFromRaw(pool, FIXTURE_NAMESPACE);
    const first = await projectionReplayDigestFromPool(pool, FIXTURE_NAMESPACE);
    console.log(
      JSON.stringify({ phase: "after_first_start", digest: first.digest, countsByKind: first.countsByKind }),
    );

    // Stop/start: discard in-memory process; rebuild from raw again.
    await replayProjectionFromRaw(pool, FIXTURE_NAMESPACE);
    const second = await projectionReplayDigestFromPool(pool, FIXTURE_NAMESPACE);
    console.log(
      JSON.stringify({ phase: "after_second_start", digest: second.digest, countsByKind: second.countsByKind }),
    );

    if (first.digest !== second.digest) {
      throw new Error(
        `restart digest mismatch: ${first.digest} !== ${second.digest}`,
      );
    }
    console.log(
      JSON.stringify({
        ok: true,
        digest: first.digest,
        uriPreviousSecond: (
          await pool.query<{ previous_uri: string }>(
            `SELECT previous_uri FROM kargain_svm_projection.passport_uri_history
             ORDER BY timestamp ASC, id ASC`,
          )
        ).rows.map((r) => r.previous_uri),
      }),
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
