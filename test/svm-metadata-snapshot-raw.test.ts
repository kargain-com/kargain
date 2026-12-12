/**
 * Raw metadata_snapshot append-only + unavailable observation semantics (ADR 0005, raw-sentinel).
 * Table and writer stay; ingest no longer captures into it (ADR 0020 §e).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { newDb } from "pg-mem";

import {
  metadataSnapshotRowId,
  requireCapturedContentDigest,
  sha256Hex,
  type MetadataSnapshotDraft,
} from "../lib/svm/metadata-snapshot.js";
import { createSvmRawWriter } from "../svm-ingest/svm-raw-writer.js";
import { FIXTURE_NAMESPACE } from "./fixtures/svm-ingest/fixture-block.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Mirror of production DDL shape for writer smoke (CHECK/partial unique proven on real PG). */
const METADATA_SNAPSHOT_DDL = `
CREATE SCHEMA IF NOT EXISTS kargain_svm_raw;
CREATE TABLE IF NOT EXISTS kargain_svm_raw.metadata_snapshot (
  id TEXT PRIMARY KEY,
  namespace INTEGER NOT NULL,
  uri TEXT NOT NULL,
  content_sha256 TEXT,
  parsed_json JSONB,
  source_payload_id TEXT NOT NULL,
  slot BIGINT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('captured', 'unavailable')),
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

describe("svm metadata snapshot raw semantics", () => {
  it("append-only: same URI with new document hash creates a new row", async () => {
    const db = newDb();
    db.public.none(METADATA_SNAPSHOT_DDL);
    const adapter = db.adapters.createPg();
    const pool = new adapter.Pool();
    const writer = createSvmRawWriter(pool);

    const uri = "ar://fixture-v1";
    const digestA = sha256Hex('{"vin":"A"}');
    const digestB = sha256Hex('{"vin":"B"}');
    const v1: MetadataSnapshotDraft = {
      id: metadataSnapshotRowId({
        status: "captured",
        namespace: FIXTURE_NAMESPACE,
        uri,
        contentSha256: digestA,
      }),
      namespace: FIXTURE_NAMESPACE,
      uri,
      contentSha256: digestA,
      parsedJson: { vin: "A" },
      sourcePayloadId: "payload-v1",
      slot: 100,
      status: "captured",
    };
    const v2: MetadataSnapshotDraft = {
      ...v1,
      id: metadataSnapshotRowId({
        status: "captured",
        namespace: FIXTURE_NAMESPACE,
        uri,
        contentSha256: digestB,
      }),
      contentSha256: digestB,
      parsedJson: { vin: "B" },
      sourcePayloadId: "payload-v2",
      slot: 200,
    };

    assert.equal(await writer.insertMetadataSnapshot(v1), true);
    assert.equal(await writer.insertMetadataSnapshot(v2), true);

    const rows = (await pool.query(
      `SELECT id, content_sha256 FROM kargain_svm_raw.metadata_snapshot WHERE uri = $1 ORDER BY slot`,
      [uri],
    )) as { rows: { id: string; content_sha256: string }[] };
    assert.equal(rows.rows.length, 2);
    assert.notEqual(rows.rows[0]!.content_sha256, rows.rows[1]!.content_sha256);
  });

  it("append-only: duplicate id is a no-op (never overwrites)", async () => {
    const db = newDb();
    db.public.none(METADATA_SNAPSHOT_DDL);
    const adapter = db.adapters.createPg();
    const pool = new adapter.Pool();
    const writer = createSvmRawWriter(pool);

    const digest = sha256Hex('{"vin":"A"}');
    const row: MetadataSnapshotDraft = {
      id: metadataSnapshotRowId({
        status: "captured",
        namespace: FIXTURE_NAMESPACE,
        uri: "ar://same",
        contentSha256: digest,
      }),
      namespace: FIXTURE_NAMESPACE,
      uri: "ar://same",
      contentSha256: digest,
      parsedJson: { vin: "A" },
      sourcePayloadId: "payload-1",
      slot: 100,
      status: "captured",
    };

    assert.equal(await writer.insertMetadataSnapshot(row), true);
    await writer.insertMetadataSnapshot(row);

    const count = (await pool.query(
      `SELECT COUNT(*)::int AS n FROM kargain_svm_raw.metadata_snapshot`,
    )) as { rows: { n: number }[] };
    assert.equal(count.rows[0]?.n, 1);
  });

  it("unavailable row: null digest + observation-keyed id (not silent absence)", async () => {
    const uri = "ar://unavailable-fixture";
    const draft: MetadataSnapshotDraft = {
      id: metadataSnapshotRowId({
        status: "unavailable",
        namespace: FIXTURE_NAMESPACE,
        uri,
        sourcePayloadId: "payload-unavail",
        slot: 100,
      }),
      namespace: FIXTURE_NAMESPACE,
      uri,
      contentSha256: null,
      parsedJson: null,
      sourcePayloadId: "payload-unavail",
      slot: 100,
      status: "unavailable",
    };
    assert.ok(!draft.id.includes(":unavailable:"));

    const db = newDb();
    db.public.none(METADATA_SNAPSHOT_DDL);
    const adapter = db.adapters.createPg();
    const pool = new adapter.Pool();
    const writer = createSvmRawWriter(pool);
    assert.equal(await writer.insertMetadataSnapshot(draft), true);

    const row = (await pool.query(
      `SELECT status, parsed_json, content_sha256 FROM kargain_svm_raw.metadata_snapshot WHERE id = $1`,
      [draft.id],
    )) as {
      rows: { status: string; parsed_json: unknown; content_sha256: string | null }[];
    };
    assert.equal(row.rows[0]?.status, "unavailable");
    assert.equal(row.rows[0]?.parsed_json, null);
    assert.equal(row.rows[0]?.content_sha256, null);
  });

  it("same URI failing at two slots → two observation ids; replay of one stays one", async () => {
    const uri = "ar://unavailable-fixture";
    const unavailable = (sourcePayloadId: string, slot: number): MetadataSnapshotDraft => ({
      id: metadataSnapshotRowId({
        status: "unavailable",
        namespace: FIXTURE_NAMESPACE,
        uri,
        sourcePayloadId,
        slot,
      }),
      namespace: FIXTURE_NAMESPACE,
      uri,
      contentSha256: null,
      parsedJson: null,
      sourcePayloadId,
      slot,
      status: "unavailable",
    });
    const a = unavailable("payload-a", 100);
    const b = unavailable("payload-b", 200);
    const aReplay = unavailable("payload-a", 100);

    assert.notEqual(a.id, b.id);
    assert.equal(a.id, aReplay.id);

    const db = newDb();
    db.public.none(METADATA_SNAPSHOT_DDL);
    const adapter = db.adapters.createPg();
    const pool = new adapter.Pool();
    const writer = createSvmRawWriter(pool);
    assert.equal(await writer.insertMetadataSnapshot(a), true);
    assert.equal(await writer.insertMetadataSnapshot(b), true);
    await writer.insertMetadataSnapshot(aReplay);

    const count = (await pool.query(
      `SELECT COUNT(*)::int AS n FROM kargain_svm_raw.metadata_snapshot WHERE status = 'unavailable'`,
    )) as { rows: { n: number }[] };
    assert.equal(count.rows[0]?.n, 2);
  });

  it("requireCapturedContentDigest refuses the retired sentinel", () => {
    assert.throws(() => requireCapturedContentDigest("unavailable"));
    assert.throws(() => requireCapturedContentDigest("not-hex"));
    const ok = sha256Hex("body");
    assert.equal(requireCapturedContentDigest(ok), ok);
  });

  it("ingest_refusal kinds unchanged — metadata failure is not a fifth refusal kind", () => {
    const sql = fs.readFileSync(
      path.join(ROOT, "svm-ingest/db/schema.sql"),
      "utf8",
    );
    const match = sql.match(/refusal_kind IN \(([\s\S]*?)\)/);
    assert.ok(match);
    assert.match(match![1]!, /log_truncated/);
    assert.match(match![1]!, /sequence_gap/);
    assert.doesNotMatch(match![1]!, /metadata_unavailable/);
  });
});
