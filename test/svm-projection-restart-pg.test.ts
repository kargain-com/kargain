/**
 * Acceptance for #118 / PR #120: real Postgres, real replay path, lifecycle fixtures.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { fetchStructuredPayloadsOrdered } from "../lib/svm/raw-replay-digest.ts";
import { projectStructuredPayloadsOrderedWithState } from "../lib/svm/project-raw-to-projection.ts";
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
  replaceProjectionRowsForNamespace,
  type SvmProjectionWriter,
} from "../svm-ingest/svm-projection-writer.ts";
import {
  applySvmRawSchema,
  createSvmRawWriter,
  type SvmRawWriter,
} from "../svm-ingest/svm-raw-writer.ts";
import {
  FIXTURE_BLOCK_LIFECYCLE,
  FIXTURE_BLOCK_LIFECYCLE_URI,
  FIXTURE_BLOCK_NAMESPACE_B_MINT,
  FIXTURE_FOLLOWED_PROGRAMS,
  FIXTURE_NAMESPACE,
  FIXTURE_NAMESPACE_B,
  FIXTURE_TOKEN_ID,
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

async function passportField(
  pool: pg.Pool,
  field: string,
  tokenId = FIXTURE_TOKEN_ID.toString(),
): Promise<string | null> {
  const res = await pool.query<{ v: string | null }>(
    `SELECT ${field}::text AS v FROM kargain_svm_projection.passport WHERE id = $1`,
    [tokenId],
  );
  return res.rows[0]?.v ?? null;
}

function failingProjectionWriter(times: { left: number }): SvmProjectionWriter {
  const fail = async (): Promise<never> => {
    times.left -= 1;
    throw new Error("injected projection write failure");
  };
  return {
    insertPassportRecord: () => fail(),
    insertPassportUriHistory: () => fail(),
    insertCustodyDeterminingEvent: () => fail(),
    upsertPassportEntity: () => fail(),
    insertPassportRecords: async (rows) => {
      if (rows.length === 0) return 0;
      return fail();
    },
    insertPassportUriHistoryRows: async (rows) => {
      if (rows.length === 0) return 0;
      return fail();
    },
    insertCustodyDeterminingEvents: async (rows) => {
      if (rows.length === 0) return 0;
      return fail();
    },
    upsertPassportEntities: async (rows) => {
      if (rows.length === 0) return 0;
      return fail();
    },
  };
}

function countingRawWriter(
  inner: SvmRawWriter,
  budget: { remaining: number },
): SvmRawWriter {
  const tick = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (budget.remaining <= 0) {
      throw new Error("injected stop after database write");
    }
    budget.remaining -= 1;
    return fn();
  };
  return {
    insertStructuredPayload: (row) => tick(() => inner.insertStructuredPayload(row)),
    insertStructuredPayloads: async (rows) => {
      if (rows.length === 0) return 0;
      return tick(() => inner.insertStructuredPayloads(rows));
    },
    insertMetadataSnapshot: (row) => tick(() => inner.insertMetadataSnapshot(row)),
    insertMetadataSnapshots: async (rows) => {
      if (rows.length === 0) return 0;
      return tick(() => inner.insertMetadataSnapshots(rows));
    },
    insertIngestRefusal: (row) => tick(() => inner.insertIngestRefusal(row)),
    insertIngestRefusals: async (rows) => {
      if (rows.length === 0) return 0;
      return tick(() => inner.insertIngestRefusals(rows));
    },
    getCursor: (ns) => inner.getCursor(ns),
    upsertCursor: (args) => tick(() => inner.upsertCursor(args)),
  };
}

function countingProjectionWriter(
  inner: SvmProjectionWriter,
  budget: { remaining: number },
): SvmProjectionWriter {
  const tick = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (budget.remaining <= 0) {
      throw new Error("injected stop after database write");
    }
    budget.remaining -= 1;
    return fn();
  };
  return {
    insertPassportRecord: (row) => tick(() => inner.insertPassportRecord(row)),
    insertPassportUriHistory: (row) =>
      tick(() => inner.insertPassportUriHistory(row)),
    insertCustodyDeterminingEvent: (row) =>
      tick(() => inner.insertCustodyDeterminingEvent(row)),
    upsertPassportEntity: (row) => tick(() => inner.upsertPassportEntity(row)),
    insertPassportRecords: async (rows) => {
      if (rows.length === 0) return 0;
      return tick(() => inner.insertPassportRecords(rows));
    },
    insertPassportUriHistoryRows: async (rows) => {
      if (rows.length === 0) return 0;
      return tick(() => inner.insertPassportUriHistoryRows(rows));
    },
    insertCustodyDeterminingEvents: async (rows) => {
      if (rows.length === 0) return 0;
      return tick(() => inner.insertCustodyDeterminingEvents(rows));
    },
    upsertPassportEntities: async (rows) => {
      if (rows.length === 0) return 0;
      return tick(() => inner.upsertPassportEntities(rows));
    },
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

  async function ingestLifecycle(
    rawWriter: SvmRawWriter,
    projector: ReturnType<typeof createProjectionProjector> | undefined,
    fromSlotExclusive: number,
  ): Promise<number> {
    let last = fromSlotExclusive;
    for (const block of [FIXTURE_BLOCK_LIFECYCLE, FIXTURE_BLOCK_LIFECYCLE_URI]) {
      if (block.slot <= last) continue;
      await ingestBlockFromFixture({
        namespace: FIXTURE_NAMESPACE,
        block,
        followedPrograms: FIXTURE_FOLLOWED_PROGRAMS,
        writer: rawWriter,
        projector,
        lastContiguousSlot: last,
        metadataFetcher: fixtureMetadataFetcher(),
      });
      last = block.slot;
    }
    return last;
  }

  it("stop once at each write then resume to end matches rebuild with metadata", async () => {
    await resetSchemas();
    const controlRaw = createSvmRawWriter(pool);
    const controlProj = createSvmProjectionWriter(pool);
    const controlProjector = createProjectionProjector(pool, controlProj, {
      namespace: FIXTURE_NAMESPACE,
      initialState: null,
    });
    await ingestLifecycle(
      controlRaw,
      controlProjector,
      FIXTURE_BLOCK_LIFECYCLE.slot - 1,
    );
    await rebuildProjectionFromRaw(pool, FIXTURE_NAMESPACE);
    const controlDigest = await projectionReplayDigestFromPool(
      pool,
      FIXTURE_NAMESPACE,
    );
    assert.equal(await passportField(pool, "verification_reset_count"), "1");
    assert.equal(await passportField(pool, "vin"), "SVMFIXTUREVIN001");
    assert.equal(await passportField(pool, "make"), "Fixture");
    assert.equal(await passportField(pool, "model"), "SVM");

    let sawStop = false;
    for (let W = 1; W <= 500; W++) {
      await resetSchemas();
      const remaining = { remaining: W };
      const rawInner = createSvmRawWriter(pool);
      const projInner = createSvmProjectionWriter(pool);
      const rawWriter = countingRawWriter(rawInner, remaining);
      const projWriter = countingProjectionWriter(projInner, remaining);
      const projector = createProjectionProjector(pool, projWriter, {
        namespace: FIXTURE_NAMESPACE,
        initialState: null,
      });

      let stopped = false;
      try {
        await ingestLifecycle(
          rawWriter,
          projector,
          FIXTURE_BLOCK_LIFECYCLE.slot - 1,
        );
      } catch (err) {
        assert.match(
          err instanceof Error ? err.message : String(err),
          /injected stop after database write/,
        );
        stopped = true;
        sawStop = true;
      }

      // One unlimited resume from stored cursor (startup replay path).
      const cursor = await rawInner.getCursor(FIXTURE_NAMESPACE);
      const fromSlot =
        cursor?.lastContiguousSlot ?? FIXTURE_BLOCK_LIFECYCLE.slot - 1;
      const resumeRaw = createSvmRawWriter(pool);
      const resumeProj = createSvmProjectionWriter(pool);
      const replayed = await replayProjectionFromRaw(pool, FIXTURE_NAMESPACE);
      const resumeProjector = createProjectionProjector(pool, resumeProj, {
        namespace: FIXTURE_NAMESPACE,
        initialState: {
          replay: replayed.replay,
          entity: replayed.entity,
          lastFoldedPayloadId: replayed.lastFoldedPayloadId,
        },
      });
      await ingestLifecycle(resumeRaw, resumeProjector, fromSlot);

      const digest = await projectionReplayDigestFromPool(
        pool,
        FIXTURE_NAMESPACE,
      );
      assert.equal(
        digest.digest,
        controlDigest.digest,
        `digest mismatch after stop at write ${W}`,
      );
      assert.equal(await passportField(pool, "vin"), "SVMFIXTUREVIN001");
      assert.equal(await passportField(pool, "make"), "Fixture");
      assert.equal(await passportField(pool, "model"), "SVM");
      assert.equal(await passportField(pool, "verification_reset_count"), "1");
      assert.equal(await passportField(pool, "had_dispute"), "true");

      if (!stopped) break;
    }
    assert.ok(sawStop, "expected at least one injected stop across write indexes");
  });

  it("projection write fails and recovery fails once; next tick matches rebuild", async () => {
    await resetSchemas();
    const rawWriter = createSvmRawWriter(pool);
    const seedProj = createSvmProjectionWriter(pool);
    const seedProjector = createProjectionProjector(pool, seedProj, {
      namespace: FIXTURE_NAMESPACE,
      initialState: null,
    });
    await ingestLifecycle(
      rawWriter,
      seedProjector,
      FIXTURE_BLOCK_LIFECYCLE.slot - 1,
    );

    // Live fold write fails → projector clears state and rethrows.
    const failWrites = { left: 1 };
    const afterSeed = await replayProjectionFromRaw(pool, FIXTURE_NAMESPACE);
    const failingProjector = createProjectionProjector(
      pool,
      failingProjectionWriter(failWrites),
      {
        namespace: FIXTURE_NAMESPACE,
        initialState: {
          replay: afterSeed.replay,
          entity: afterSeed.entity,
          lastFoldedPayloadId: null,
        },
      },
    );
    const rawRows = await fetchStructuredPayloadsOrdered(pool, FIXTURE_NAMESPACE);
    const onePayload = rawRows.slice(0, 1).map((row) => ({
      id: row.id,
      namespace: row.namespace,
      slot: row.slot,
      txIndexInBlock: row.tx_index_in_block,
      logIndex: row.log_index,
      txSignature: "sig",
      emittingProgram: FIXTURE_FOLLOWED_PROGRAMS[0]!.programId,
      discriminator: Buffer.alloc(8),
      eventName: row.event_name,
      contractName: row.contract_name,
      payloadBytes: row.payload_bytes,
    }));
    await assert.rejects(
      () => failingProjector.projectPayloads(onePayload),
      /injected projection write failure/,
    );

    // Recovery replay fails once: relation missing makes scoped DELETE fail at the server.
    await pool.query(
      `DROP TABLE kargain_svm_projection.passport_record`,
    );
    await assert.rejects(
      () => failingProjector.projectPayloads(onePayload),
      /passport_record|does not exist|relation/i,
    );
    await applySvmProjectionSchema(pool);

    // Next tick: null state → successful replay; watermark skips re-fold.
    await failingProjector.projectPayloads(onePayload);

    const live = await projectionReplayDigestFromPool(pool, FIXTURE_NAMESPACE);
    await rebuildProjectionFromRaw(pool, FIXTURE_NAMESPACE);
    const rebuilt = await projectionReplayDigestFromPool(pool, FIXTURE_NAMESPACE);
    assert.equal(live.digest, rebuilt.digest);
    assert.equal(await passportField(pool, "verification_reset_count"), "1");
  });

  it("unfinished slot after projection does not double-fold reset on restart", async () => {
    await resetSchemas();
    const rawWriter = createSvmRawWriter(pool);
    const projWriter = createSvmProjectionWriter(pool);
    const projector = createProjectionProjector(pool, projWriter, {
      namespace: FIXTURE_NAMESPACE,
      initialState: null,
    });
    await ingestLifecycle(rawWriter, projector, FIXTURE_BLOCK_LIFECYCLE.slot - 1);
    assert.equal(await passportField(pool, "verification_reset_count"), "1");

    await rawWriter.upsertCursor({
      namespace: FIXTURE_NAMESPACE,
      lastContiguousSlot: FIXTURE_BLOCK_LIFECYCLE.slot,
      bootstrapState: null,
      catchupIncident: null,
    });

    const replayed = await replayProjectionFromRaw(pool, FIXTURE_NAMESPACE);
    const restarted = createProjectionProjector(pool, projWriter, {
      namespace: FIXTURE_NAMESPACE,
      initialState: {
        replay: replayed.replay,
        entity: replayed.entity,
        lastFoldedPayloadId: replayed.lastFoldedPayloadId,
      },
    });
    await ingestBlockFromFixture({
      namespace: FIXTURE_NAMESPACE,
      block: FIXTURE_BLOCK_LIFECYCLE_URI,
      followedPrograms: FIXTURE_FOLLOWED_PROGRAMS,
      writer: rawWriter,
      projector: restarted,
      lastContiguousSlot: FIXTURE_BLOCK_LIFECYCLE.slot,
      metadataFetcher: fixtureMetadataFetcher(),
    });

    assert.equal(await passportField(pool, "verification_reset_count"), "1");
  });

  it("namespace-scoped replay leaves the other namespace's rows", async () => {
    await resetSchemas();
    const rawWriter = createSvmRawWriter(pool);
    const projWriter = createSvmProjectionWriter(pool);
    const projectorA = createProjectionProjector(pool, projWriter, {
      namespace: FIXTURE_NAMESPACE,
      initialState: null,
    });
    await ingestLifecycle(rawWriter, projectorA, FIXTURE_BLOCK_LIFECYCLE.slot - 1);

    const projectorB = createProjectionProjector(pool, projWriter, {
      namespace: FIXTURE_NAMESPACE_B,
      initialState: null,
    });
    await ingestBlockFromFixture({
      namespace: FIXTURE_NAMESPACE_B,
      block: FIXTURE_BLOCK_NAMESPACE_B_MINT,
      followedPrograms: FIXTURE_FOLLOWED_PROGRAMS,
      writer: rawWriter,
      projector: projectorB,
      lastContiguousSlot: FIXTURE_BLOCK_NAMESPACE_B_MINT.slot - 1,
      metadataFetcher: fixtureMetadataFetcher(),
    });

    const beforeB = await pool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM kargain_svm_projection.passport WHERE chain_id = $1`,
      [FIXTURE_NAMESPACE_B],
    );
    assert.equal(beforeB.rows[0]?.c, "1");

    await replayProjectionFromRaw(pool, FIXTURE_NAMESPACE);

    const afterB = await pool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM kargain_svm_projection.passport WHERE chain_id = $1`,
      [FIXTURE_NAMESPACE_B],
    );
    assert.equal(afterB.rows[0]?.c, "1");
    assert.equal(await passportField(pool, "verification_reset_count"), "1");
  });

  it("REPEATABLE READ snapshot and new readers never see empty during replace", async () => {
    await resetSchemas();
    const rawWriter = createSvmRawWriter(pool);
    const projWriter = createSvmProjectionWriter(pool);
    const projector = createProjectionProjector(pool, projWriter, {
      namespace: FIXTURE_NAMESPACE,
      initialState: null,
    });
    await ingestLifecycle(rawWriter, projector, FIXTURE_BLOCK_LIFECYCLE.slot - 1);

    const reader = await pool.connect();
    try {
      await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const before = await reader.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM kargain_svm_projection.passport WHERE chain_id = $1`,
        [FIXTURE_NAMESPACE],
      );
      const beforeCount = Number(before.rows[0]?.c ?? 0);
      assert.ok(beforeCount > 0);

      const t0 = process.hrtime.bigint();
      const replacePromise = replayProjectionFromRaw(pool, FIXTURE_NAMESPACE);

      const mid = await pool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM kargain_svm_projection.passport WHERE chain_id = $1`,
        [FIXTURE_NAMESPACE],
      );
      const midWaitMs = Number(process.hrtime.bigint() - t0) / 1e6;
      assert.ok(Number(mid.rows[0]?.c ?? 0) > 0, "new reader saw empty projection");
      assert.ok(midWaitMs < 2000, `new reader blocked too long: ${midWaitMs}ms`);

      const snap = await reader.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM kargain_svm_projection.passport WHERE chain_id = $1`,
        [FIXTURE_NAMESPACE],
      );
      assert.equal(Number(snap.rows[0]?.c ?? 0), beforeCount);

      await replacePromise;
      await reader.query("COMMIT");
    } finally {
      reader.release();
    }

    const rawRows = await fetchStructuredPayloadsOrdered(pool, FIXTURE_NAMESPACE);
    const { batch } = projectStructuredPayloadsOrderedWithState(
      rawRows.map((row) => ({
        id: row.id,
        namespace: row.namespace,
        slot: row.slot,
        txIndexInBlock: row.tx_index_in_block,
        logIndex: row.log_index,
        contractName: row.contract_name,
        eventName: row.event_name,
        payloadBytes: row.payload_bytes,
      })),
    );

    const rr = await pool.connect();
    try {
      await rr.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const c0 = await rr.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM kargain_svm_projection.passport WHERE chain_id = $1`,
        [FIXTURE_NAMESPACE],
      );
      assert.ok(Number(c0.rows[0]?.c ?? 0) > 0);
      await replaceProjectionRowsForNamespace(pool, FIXTURE_NAMESPACE, batch);
      const c1 = await rr.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM kargain_svm_projection.passport WHERE chain_id = $1`,
        [FIXTURE_NAMESPACE],
      );
      assert.equal(c1.rows[0]?.c, c0.rows[0]?.c);
      assert.ok(Number(c1.rows[0]?.c ?? 0) > 0);
      await rr.query("COMMIT");
    } finally {
      rr.release();
    }
  });
});
