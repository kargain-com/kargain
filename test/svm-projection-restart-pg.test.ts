/**
 * Restart / failed-write recovery and concurrent-reader controls for #118.
 * Requires Postgres — RAW_SENTINEL_DATABASE_URL (svm-ingest-local :55433).
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { projectionReplayDigestFromPool } from "../lib/svm/projection-replay-digest.ts";
import { ingestBlockFromFixture } from "../svm-ingest/ingest-loop.ts";
import {
  rebuildProjectionFromRaw,
  replayProjectionFromRaw,
} from "../svm-ingest/projection-rebuild.ts";
import { createProjectionProjector } from "../svm-ingest/projection-projector.ts";
import {
  applySvmProjectionSchema,
  createSvmProjectionWriter,
  dropSvmProjectionSchema,
  type SvmProjectionWriter,
} from "../svm-ingest/svm-projection-writer.ts";
import {
  applySvmRawSchema,
  createSvmRawWriter,
} from "../svm-ingest/svm-raw-writer.ts";
import {
  FIXTURE_BLOCK_PROVENANCE,
  FIXTURE_BLOCK_URI_V2,
  FIXTURE_FOLLOWED_PROGRAMS,
  FIXTURE_NAMESPACE,
  fixtureMetadataFetcher,
} from "./fixtures/svm-ingest/fixture-block.ts";

const DATABASE_URL =
  process.env.RAW_SENTINEL_DATABASE_URL?.trim() ||
  "postgresql://test:test@127.0.0.1:55433/kargain_test";

async function canConnect(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    try {
      await client.end();
    } catch {
      /* ignore */
    }
    return false;
  }
}

function failingEveryWriteWriter(): SvmProjectionWriter {
  const fail = async (): Promise<never> => {
    throw new Error("injected projection write failure");
  };
  return {
    insertPassportRecord: () => fail(),
    insertPassportUriHistory: () => fail(),
    insertCustodyDeterminingEvent: () => fail(),
    upsertPassportEntity: () => fail(),
    insertPassportRecords: () => fail(),
    insertPassportUriHistoryRows: () => fail(),
    insertCustodyDeterminingEvents: () => fail(),
    upsertPassportEntities: () => fail(),
  };
}

async function readProjectionSnapshot(pool: pg.Pool): Promise<{
  uriPrevious: string[];
  createdAt: string[];
  passportCount: number;
  uriCount: number;
  recordCount: number;
}> {
  const [uri, passports, records] = await Promise.all([
    pool.query<{ previous_uri: string }>(
      `SELECT previous_uri FROM kargain_svm_projection.passport_uri_history
       ORDER BY timestamp ASC, id ASC`,
    ),
    pool.query<{ created_at: string }>(
      `SELECT created_at::text AS created_at FROM kargain_svm_projection.passport
       ORDER BY id ASC`,
    ),
    pool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM kargain_svm_projection.passport_record`,
    ),
  ]);
  return {
    uriPrevious: uri.rows.map((r) => r.previous_uri),
    createdAt: passports.rows.map((r) => r.created_at),
    passportCount: passports.rows.length,
    uriCount: uri.rows.length,
    recordCount: Number(records.rows[0]?.c ?? 0),
  };
}

describe("svm projection restart recovery (real Postgres)", async () => {
  const reachable = await canConnect(DATABASE_URL);
  if (!reachable) {
    it("SKIP — no Postgres at RAW_SENTINEL_DATABASE_URL / 127.0.0.1:55433", () => {
      assert.fail(
        "restart recovery controls require a real Postgres engine (pnpm test:svm-ingest)",
      );
    });
    return;
  }

  let pool: pg.Pool;

  before(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
  });

  after(async () => {
    await pool.end();
  });

  async function resetSchemas(): Promise<void> {
    await pool.query(`DROP SCHEMA IF EXISTS kargain_svm_projection CASCADE`);
    await pool.query(`DROP SCHEMA IF EXISTS kargain_svm_raw CASCADE`);
    await applySvmRawSchema(pool);
    await applySvmProjectionSchema(pool);
  }

  it("failure at every projection write recovers via replay and matches rebuild", async () => {
    await resetSchemas();
    const rawWriter = createSvmRawWriter(pool);
    const failing = failingEveryWriteWriter();
    const projector = createProjectionProjector(pool, failing, {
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

    const afterFailure = await readProjectionSnapshot(pool);
    await rebuildProjectionFromRaw(pool, FIXTURE_NAMESPACE);
    const afterRebuild = await readProjectionSnapshot(pool);

    assert.deepEqual(afterFailure, afterRebuild);
    assert.equal(afterFailure.uriPrevious[1], "ar://svm-uri-v1");
    assert.ok(afterFailure.uriCount >= 2);
  });

  it("concurrent reader during replace never sees an empty projection", async () => {
    await resetSchemas();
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

    const seeded = await readProjectionSnapshot(pool);
    assert.ok(seeded.uriCount >= 2);
    assert.ok(seeded.passportCount + seeded.recordCount + seeded.uriCount > 0);

    const reader = await pool.connect();
    try {
      await reader.query("BEGIN");
      const before = await reader.query<{ c: string }>(
        `SELECT (
           (SELECT count(*) FROM kargain_svm_projection.passport) +
           (SELECT count(*) FROM kargain_svm_projection.passport_uri_history) +
           (SELECT count(*) FROM kargain_svm_projection.passport_record)
         )::text AS c`,
      );
      const beforeCount = Number(before.rows[0]?.c ?? 0);
      assert.ok(beforeCount > 0);

      const rebuildPromise = replayProjectionFromRaw(pool, FIXTURE_NAMESPACE);

      const mid = await reader.query<{ c: string }>(
        `SELECT (
           (SELECT count(*) FROM kargain_svm_projection.passport) +
           (SELECT count(*) FROM kargain_svm_projection.passport_uri_history) +
           (SELECT count(*) FROM kargain_svm_projection.passport_record)
         )::text AS c`,
      );
      const midCount = Number(mid.rows[0]?.c ?? 0);
      assert.equal(midCount, beforeCount);
      assert.ok(midCount > 0, "open reader snapshot must not see empty projection");

      await reader.query("COMMIT");
      await rebuildPromise;
    } finally {
      reader.release();
    }

    const after = await readProjectionSnapshot(pool);
    assert.ok(after.uriCount >= 2);
    assert.equal(after.uriPrevious[1], "ar://svm-uri-v1");

    const digest = await projectionReplayDigestFromPool(pool, FIXTURE_NAMESPACE);
    assert.equal(digest.digest.length, 64);
  });

  it("dropSvmProjectionSchema remains available for offline wipe", async () => {
    await resetSchemas();
    await dropSvmProjectionSchema(pool);
    const schemas = await pool.query<{ n: string }>(
      `SELECT nspname AS n FROM pg_namespace WHERE nspname = 'kargain_svm_projection'`,
    );
    assert.equal(schemas.rows.length, 0);
    await applySvmProjectionSchema(pool);
  });
});
