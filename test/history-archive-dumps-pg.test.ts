/**
 * History archive export, dumps and dump restore on a real Postgres
 * (ADR 0023 §g, §h, §l; corrections 2026-12-22). Each case runs in its own
 * database created and dropped by the test.
 * Requires Postgres — RAW_SENTINEL_DATABASE_URL (pnpm test:svm-ingest) or :55432.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import pg from "pg";

import type {
  HistoryArchiveDumpRecord,
  HistoryArchiveDumpStore,
  HistoryArchiveManifest,
} from "../lib/history-archive/manifest.ts";
import { applyMetadataCaptureSchema } from "../lib/metadata-capture/schema.ts";
import { replayDigestFromPool } from "../lib/svm/raw-replay-digest.ts";
import {
  buildDump,
  DumpRefusedError,
  HISTORY_ARCHIVE_DUMP_FORMAT_VERSION,
  HISTORY_ARCHIVE_DUMP_STORES,
  parseExport,
} from "../scripts/history-archive/dump-format.ts";
import { restoreDumps } from "../scripts/history-archive/dump-restore.ts";
import { exportHistory } from "../scripts/history-archive/export-snapshot.ts";
import { sha256Hex } from "../scripts/history-archive/segment-format.ts";
import { createIngestLoop } from "../svm-ingest/ingest-loop.ts";
import type { SvmRpcClient } from "../svm-ingest/rpc-client.ts";
import { applySvmRawSchema, createSvmRawWriter } from "../svm-ingest/svm-raw-writer.ts";
import {
  FIXTURE_NAMESPACE,
  FIXTURE_PASSPORT_PROGRAM,
} from "./fixtures/svm-ingest/fixture-block.ts";

const ADMIN_URL =
  process.env.RAW_SENTINEL_DATABASE_URL?.trim() ||
  "postgresql://test:test@127.0.0.1:55432/kargain_test";
const CURSOR_SLOT = 500_123;

async function canConnect(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => undefined);
    return false;
  }
}

const created: { name: string; pool: pg.Pool }[] = [];

async function freshDatabase(name: string): Promise<pg.Pool> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  created.push({ name, pool });
  return pool;
}

async function createRpcCache(pool: pg.Pool, withRows: boolean): Promise<void> {
  await pool.query(`CREATE SCHEMA IF NOT EXISTS ponder_rpc_cache_1`);
  await pool.query(
    `CREATE TABLE IF NOT EXISTS ponder_rpc_cache_1.blocks (chain_id bigint, number numeric(78,0), hash text)`,
  );
  await pool.query(`CREATE TABLE IF NOT EXISTS ponder_rpc_cache_1.logs (
    chain_id bigint, block_number numeric(78,0), log_index integer, block_hash text,
    transaction_hash text, address text, topic0 text, topic1 text, topic2 text, topic3 text, data text)`);
  if (!withRows) return;
  await pool.query(
    `INSERT INTO ponder_rpc_cache_1.blocks VALUES (84532, 46119704, '0x${"a".repeat(64)}')`,
  );
  await pool.query(`INSERT INTO ponder_rpc_cache_1.logs VALUES
    (84532, 46119704, 0, '0x${"a".repeat(64)}', '0x${"c".repeat(64)}',
     '0x003f379c8592aab993b43770414c9033fcd7004c', '0x${"b".repeat(64)}', NULL, NULL, NULL, '0x')`);
}

async function seedRawStore(pool: pg.Pool): Promise<void> {
  await applySvmRawSchema(pool);
  const writer = createSvmRawWriter(pool);
  const disc = Buffer.from("0102030405060708", "hex");
  for (const logIndex of [0, 1]) {
    await writer.insertStructuredPayload({
      id: `${FIXTURE_NAMESPACE}:${CURSOR_SLOT}:0:${logIndex}`,
      namespace: FIXTURE_NAMESPACE,
      slot: CURSOR_SLOT,
      txIndexInBlock: 0,
      logIndex,
      txSignature: "archiveDumpSig11111111111111111111111111111111111111111",
      emittingProgram: FIXTURE_PASSPORT_PROGRAM,
      discriminator: disc,
      eventName: "PassportMinted",
      contractName: "KarPassport",
      payloadBytes: Buffer.concat([disc, Buffer.from([logIndex, 7, 9])]),
    });
  }
  await writer.insertIngestRefusal({
    id: `${FIXTURE_NAMESPACE}:refusal:1`,
    namespace: FIXTURE_NAMESPACE,
    refusalKind: "unknown_discriminator",
    slot: CURSOR_SLOT,
    txIndexInBlock: 0,
    logIndex: 2,
    txSignature: "archiveDumpSig11111111111111111111111111111111111111111",
    emittingProgram: FIXTURE_PASSPORT_PROGRAM,
    discriminator: disc,
    detail: { reason: "no decoder for discriminator" },
  });
  await writer.upsertCursor({
    namespace: FIXTURE_NAMESPACE,
    lastContiguousSlot: CURSOR_SLOT,
    bootstrapState: null,
    catchupIncident: null,
  });
}

async function seedMetadataStore(pool: pg.Pool): Promise<void> {
  await applyMetadataCaptureSchema(pool);
  await pool.query(
    `INSERT INTO kargain_metadata.passport_document
       (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year,
        fields, cover_photo_uri, location_label)
     VALUES (84532, 'ar://doc-1', '\\x7b7d', 'sig', 'owner', 'target', 'anchor', '[]'::jsonb,
             'VIN1', 'Make', 'Model', 2001, '{"a":1}'::jsonb, NULL, 'Lyon')`,
  );
  await pool.query(
    `INSERT INTO kargain_metadata.capture_pass (id, completed_at) VALUES (1, '2026-12-22T10:00:00Z')`,
  );
}

async function seededSource(name: string): Promise<pg.Pool> {
  const pool = await freshDatabase(name);
  await seedRawStore(pool);
  await seedMetadataStore(pool);
  await createRpcCache(pool, true);
  return pool;
}

async function exportBytes(pool: pg.Pool, warnings: string[] = []): Promise<Buffer> {
  const client = await pool.connect();
  const chunks: string[] = [];
  try {
    await exportHistory(client, (c) => chunks.push(c), (line) => warnings.push(line));
  } finally {
    client.release();
  }
  return Buffer.from(chunks.join(""), "utf8");
}

function dumpsOf(exported: Buffer): Map<HistoryArchiveDumpStore, Buffer> {
  const contents = parseExport(exported);
  return new Map(HISTORY_ARCHIVE_DUMP_STORES.map((s) => [s, buildDump(contents, s)]));
}

function manifestFor(dumps: Map<HistoryArchiveDumpStore, Buffer>): HistoryArchiveManifest {
  const records: HistoryArchiveDumpRecord[] = [...dumps].map(([store, bytes]) => ({
    store,
    formatVersion: HISTORY_ARCHIVE_DUMP_FORMAT_VERSION,
    byteSize: bytes.length,
    sha256: sha256Hex(bytes),
    asset: { tag: "history-archive-test", name: `dump-${store}.ndjson` },
  }));
  return { chains: [], segments: [], dumps: records };
}

function readerOf(dumps: Map<HistoryArchiveDumpStore, Buffer>) {
  return async (record: HistoryArchiveDumpRecord) => dumps.get(record.store)!;
}

async function relationExists(pool: pg.Pool, name: string): Promise<boolean> {
  const res = await pool.query<{ ok: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS ok`, [name]);
  return res.rows[0]!.ok;
}

async function storeSnapshot(pool: pg.Pool, schema: string): Promise<string> {
  const tables = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`,
    [schema],
  );
  const out: Record<string, string[]> = {};
  for (const { table_name } of tables.rows) {
    const rows = await pool.query<{ r: string }>(
      `SELECT t::text AS r FROM ${schema}.${table_name} t ORDER BY 1`,
    );
    out[table_name] = rows.rows.map((x) => x.r);
  }
  return JSON.stringify(out);
}

const throwingRpc = new Proxy({} as SvmRpcClient, {
  get(_t, prop) {
    if (prop === "callCounts") {
      return { getBlock: 0, getSignaturesForAddress: 0, getSlot: 0, getFirstAvailableBlock: 0 };
    }
    return () => {
      throw new Error("chain access removed");
    };
  },
});

describe("history archive dumps (real Postgres)", async () => {
  if (!(await canConnect(ADMIN_URL))) {
    it("SKIP — no Postgres at RAW_SENTINEL_DATABASE_URL / 127.0.0.1:55432", () => {
      assert.fail("history archive dump controls require a real Postgres engine");
    });
    return;
  }

  after(async () => {
    for (const { pool } of created) await pool.end();
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
      for (const { name } of created) await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    } finally {
      await admin.end();
    }
  });

  it("the retired metadata_snapshot is skipped by name: the stream is byte-identical with and without it", async () => {
    const pool = await seededSource("k174_retired");
    const quiet: string[] = [];
    const without = await exportBytes(pool, quiet);
    assert.deepEqual(quiet, []);
    await pool.query(`CREATE TABLE kargain_svm_raw.metadata_snapshot (id text PRIMARY KEY, body text)`);
    await pool.query(`INSERT INTO kargain_svm_raw.metadata_snapshot VALUES ('r1', 'retired row')`);
    const warnings: string[] = [];
    const withTable = await exportBytes(pool, warnings);
    assert.ok(without.equals(withTable), "export stream changed with the retired table present");
    assert.ok(!withTable.toString("utf8").includes("metadata_snapshot"));
    assert.ok(!withTable.toString("utf8").includes("retired row"));
    assert.deepEqual(warnings, [
      "skipped retired table kargain_svm_raw.metadata_snapshot (ADR 0020): not read, not published",
    ]);
  });

  it("an unlisted table fails the export and names it", async () => {
    const pool = await seededSource("k174_unlisted_table");
    await pool.query(`CREATE TABLE kargain_svm_raw.side_table (x integer)`);
    await assert.rejects(exportBytes(pool), /unlisted table kargain_svm_raw\.side_table/);
  });

  it("an unlisted column in a listed table fails the export and names it", async () => {
    const pool = await seededSource("k174_unlisted_column");
    await pool.query(`ALTER TABLE kargain_metadata.capture_pass ADD COLUMN note text`);
    await assert.rejects(exportBytes(pool), /unlisted column kargain_metadata\.capture_pass\.note/);
  });

  it("a URL in an ingest_refusal detail fails the export", async () => {
    const pool = await seededSource("k174_url_detail");
    await createSvmRawWriter(pool).insertIngestRefusal({
      id: `${FIXTURE_NAMESPACE}:refusal:url`,
      namespace: FIXTURE_NAMESPACE,
      refusalKind: "unknown_discriminator",
      slot: CURSOR_SLOT,
      txIndexInBlock: 0,
      logIndex: 3,
      txSignature: null,
      emittingProgram: null,
      discriminator: null,
      detail: { endpoint: "https://rpc.example.invalid/key" },
    });
    await assert.rejects(exportBytes(pool), /detail contains a URL/);
  });

  it("round trip into an empty database: same replay digest, same dumps, cursor adopted, retired table not created", async () => {
    const source = await seededSource("k174_rt_source");
    await source.query(`CREATE TABLE kargain_svm_raw.metadata_snapshot (id text PRIMARY KEY, body text)`);
    await source.query(`INSERT INTO kargain_svm_raw.metadata_snapshot VALUES ('r1', 'retired row')`);
    const dumps = dumpsOf(await exportBytes(source));
    const target = await freshDatabase("k174_rt_target");

    const outcomes = await restoreDumps({ pool: target, manifest: manifestFor(dumps), readAsset: readerOf(dumps) });
    assert.deepEqual(
      outcomes.map((o) => [o.store, o.outcome]),
      [
        ["kargain_svm_raw", "restored"],
        ["kargain_metadata", "restored"],
      ],
    );

    const a = await replayDigestFromPool(source);
    const b = await replayDigestFromPool(target);
    assert.equal(a.rowCount, 2);
    assert.deepEqual(b, a);
    assert.equal(await relationExists(target, "kargain_svm_raw.metadata_snapshot"), false);

    await createRpcCache(target, false);
    const again = dumpsOf(await exportBytes(target));
    for (const store of HISTORY_ARCHIVE_DUMP_STORES) {
      assert.ok(again.get(store)!.equals(dumps.get(store)!), `${store} dump differs after the round trip`);
    }

    const loop = createIngestLoop({
      namespace: FIXTURE_NAMESPACE,
      startSlot: 1,
      maxLagSlots: 10,
      followedPrograms: [],
      writer: createSvmRawWriter(target),
      rpc: throwingRpc,
    });
    await loop.initCursor();
    assert.equal(loop.getState().lastContiguousSlot, CURSOR_SLOT);
  });

  it("a store that holds rows is kept byte for byte; the empty store is restored", async () => {
    const source = await seededSource("k174_kept_source");
    const dumps = dumpsOf(await exportBytes(source));
    const target = await freshDatabase("k174_kept_target");
    await applySvmRawSchema(target);
    await createSvmRawWriter(target).upsertCursor({
      namespace: FIXTURE_NAMESPACE,
      lastContiguousSlot: 42,
      bootstrapState: "historical_backfill",
      catchupIncident: null,
    });
    const before = await storeSnapshot(target, "kargain_svm_raw");

    const outcomes = await restoreDumps({ pool: target, manifest: manifestFor(dumps), readAsset: readerOf(dumps) });
    assert.deepEqual(
      outcomes.map((o) => [o.store, o.outcome]),
      [
        ["kargain_svm_raw", "kept"],
        ["kargain_metadata", "restored"],
      ],
    );
    assert.equal(await storeSnapshot(target, "kargain_svm_raw"), before);
    assert.equal(
      await storeSnapshot(target, "kargain_metadata"),
      await storeSnapshot(source, "kargain_metadata"),
    );
  });

  it("a truncated export or dump is refused before any write", async () => {
    const source = await seededSource("k174_trunc_source");
    const exported = await exportBytes(source);
    assert.throws(() => parseExport(exported.subarray(0, exported.length - 20)), DumpRefusedError);

    const dumps = dumpsOf(exported);
    const target = await freshDatabase("k174_trunc_target");
    const raw = dumps.get("kargain_svm_raw")!;
    const truncated = new Map(dumps);
    truncated.set("kargain_svm_raw", raw.subarray(0, raw.length - 20));

    await assert.rejects(
      restoreDumps({ pool: target, manifest: manifestFor(dumps), readAsset: readerOf(truncated) }),
      /kargain_svm_raw dump is \d+ bytes, manifest records \d+/,
    );
    await assert.rejects(
      restoreDumps({ pool: target, manifest: manifestFor(truncated), readAsset: readerOf(truncated) }),
      DumpRefusedError,
    );
    assert.equal(await relationExists(target, "kargain_svm_raw.structured_payload"), false);
    assert.equal(await relationExists(target, "kargain_metadata.passport_document"), false);
  });
});
