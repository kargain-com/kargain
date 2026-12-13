/**
 * Read-path readiness route: prove required projection relations exist and the
 * same UNION read forms as product routes are executable.
 *
 * Relation-absence cases stay on pg-mem. The green path executes the served
 * LATERAL browse FROM on real Postgres — pg-mem cannot correlate outer columns
 * into LATERAL union arms, and readiness must not paper over that with a
 * different SQL shape.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Hono } from "hono";
import { DataType, newDb } from "pg-mem";
import pg from "pg";

import { POSTGRES_IMAGE } from "../lib/architecture/postgres-pin.ts";
import { buildBrowseFromClause } from "../src/lib/passport-entity-browse-sql.js";
import {
  assertReadPathServedFacts,
  READ_PATH_PROBE_NAMES,
  readPathRequiredRelations,
  resolveReadPathReadiness,
} from "../src/lib/ponder-read-path-ready.js";
import {
  ponderQualifiedTable,
  quotePgIdent,
} from "../src/lib/ponder-writer-schema.js";
import { registerMetadataJoinFunctions } from "./fixtures/pg-mem-metadata-functions.ts";
import { ensureTestWriterSchema } from "./fixtures/writer-schema.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const READY_PG_NAME = "kargain-read-path-ready-pg";
const READY_PG_PORT = 55449;

function evmDdl(): string {
  ensureTestWriterSchema();
  const schema = quotePgIdent(process.env.DATABASE_SCHEMA!);
  const t = (name: string) => ponderQualifiedTable(name);
  return `
CREATE SCHEMA IF NOT EXISTS ${schema};
CREATE TABLE IF NOT EXISTS ${t("passport")} (
  id TEXT PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  entity_origin TEXT NOT NULL DEFAULT 'minted',
  owner TEXT NOT NULL,
  status TEXT NOT NULL,
  verifier TEXT NOT NULL DEFAULT '',
  verified_at BIGINT NOT NULL DEFAULT 0,
  token_uri TEXT NOT NULL DEFAULT '',
  last_disputer TEXT NOT NULL DEFAULT '',
  dispute_reason TEXT NOT NULL DEFAULT '',
  dispute_withdrawn_at BIGINT NOT NULL DEFAULT 0,
  last_verification_reset_at BIGINT NOT NULL DEFAULT 0,
  last_metadata_change_at BIGINT NOT NULL DEFAULT 0,
  verification_reset_count INTEGER NOT NULL DEFAULT 0,
  had_dispute BOOLEAN NOT NULL DEFAULT false,
  last_dispute_resolved_at BIGINT NOT NULL DEFAULT 0,
  last_dispute_terminal TEXT NOT NULL DEFAULT '',
  dispute_opened_at BIGINT NOT NULL DEFAULT 0,
  dispute_deposit BIGINT,
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ${t("verifier")} (
  id TEXT PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  category INTEGER NOT NULL DEFAULT 5,
  name TEXT NOT NULL DEFAULT '',
  metadata_uri TEXT NOT NULL DEFAULT '',
  stake_asset TEXT NOT NULL DEFAULT '',
  stake_amount TEXT NOT NULL DEFAULT '0',
  verification_fee BIGINT NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT false,
  joined_at BIGINT NOT NULL DEFAULT 0,
  left_at BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ${t("passport_record")} (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  author TEXT NOT NULL,
  record_type TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  evidence_cid TEXT NOT NULL DEFAULT '',
  timestamp BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ${t("passport_uri_history")} (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  previous_uri TEXT NOT NULL DEFAULT '',
  new_uri TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  verification_reset BOOLEAN NOT NULL DEFAULT false,
  timestamp BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ${t("bridge_crossing")} (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  observing_chain_id INTEGER NOT NULL,
  peer_namespace INTEGER,
  peer_namespace_refusal TEXT,
  block_number INTEGER NOT NULL DEFAULT 0,
  log_index INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ${t("custody_determining_event")} (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  block_number INTEGER NOT NULL DEFAULT 0,
  log_index INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ${t("consignment")} (
  id TEXT PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  mode TEXT NOT NULL,
  mode_contract TEXT NOT NULL,
  token_id TEXT NOT NULL,
  sale_ordinal INTEGER NOT NULL DEFAULT 1,
  seller TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  asset TEXT NOT NULL DEFAULT '',
  denomination_kind INTEGER NOT NULL DEFAULT 0,
  currency_code TEXT NOT NULL DEFAULT '',
  floor BIGINT NOT NULL DEFAULT 0,
  compensation_form INTEGER NOT NULL DEFAULT 0,
  commission_bps INTEGER NOT NULL DEFAULT 0,
  price BIGINT NOT NULL DEFAULT 0,
  platform_fee_bps INTEGER NOT NULL DEFAULT 0,
  phase TEXT NOT NULL DEFAULT 'offered',
  close_reason INTEGER,
  opened_at BIGINT NOT NULL DEFAULT 0,
  closed_at BIGINT,
  recall_requested_at BIGINT,
  buyer TEXT NOT NULL DEFAULT '',
  settlement_note_set_at BIGINT,
  settlement_note_setter TEXT NOT NULL DEFAULT '',
  open_tx_hash TEXT NOT NULL DEFAULT '',
  open_log_index INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0
);
`;
}

const METADATA_DDL = `
CREATE SCHEMA IF NOT EXISTS kargain_metadata;
CREATE TABLE IF NOT EXISTS kargain_metadata.passport_document (
  namespace BIGINT NOT NULL,
  uri TEXT NOT NULL,
  vin TEXT,
  make TEXT,
  model TEXT,
  year INTEGER,
  fields JSONB,
  cover_photo_uri TEXT,
  location_label TEXT,
  PRIMARY KEY (namespace, uri)
);
CREATE TABLE IF NOT EXISTS kargain_metadata.kar_pro_document (
  namespace BIGINT NOT NULL,
  uri TEXT NOT NULL,
  slug TEXT,
  fields JSONB,
  PRIMARY KEY (namespace, uri)
);
CREATE TABLE IF NOT EXISTS kargain_metadata.capture_pass (
  id INTEGER PRIMARY KEY,
  completed_at TIMESTAMP NOT NULL
);
`;

function projectionDdl(): string {
  return fs.readFileSync(
    path.join(ROOT, "svm-ingest/db/projection-schema.sql"),
    "utf8",
  );
}

function normalizeRegclass(value: string): string {
  return value.replaceAll('"', "");
}

async function createReadinessPool(args: {
  withProjection: boolean;
  withMetadata?: boolean;
}): Promise<pg.Pool> {
  ensureTestWriterSchema();
  const withMetadata = args.withMetadata ?? true;
  const db = newDb({ autoCreateForeignKeyIndices: true });
  const existingRelations = new Set(
    readPathRequiredRelations()
      .filter(
        (rel) =>
          !rel.startsWith("kargain_svm_") &&
          (withMetadata || !rel.startsWith("kargain_metadata.")),
      )
      .map(normalizeRegclass),
  );
  registerMetadataJoinFunctions(db);
  db.public.none(evmDdl());
  if (withMetadata) db.public.none(METADATA_DDL);
  if (args.withProjection) {
    db.public.none(projectionDdl());
    existingRelations.add("kargain_svm_projection.passport");
    existingRelations.add("kargain_svm_projection.passport_record");
    existingRelations.add("kargain_svm_projection.passport_uri_history");
    existingRelations.add("kargain_svm_projection.custody_determining_event");
  }
  db.public.registerFunction({
    name: "to_regclass",
    args: [DataType.text],
    returns: DataType.text,
    implementation: (value: string | null) => {
      if (value == null) return null;
      return existingRelations.has(normalizeRegclass(value)) ? value : null;
    },
  });
  const adapter = db.adapters.createPg();
  return new adapter.Pool() as unknown as pg.Pool;
}

function stopReadyPostgres(): void {
  spawnSync("docker", ["rm", "-f", "-v", READY_PG_NAME], { encoding: "utf8" });
}

/**
 * Empty projection + metadata schema on a real engine so the served LATERAL
 * browse probe can execute. Owns container `kargain-read-path-ready-pg`.
 */
async function createRealPostgresReadinessPool(): Promise<{
  pool: pg.Pool;
  stop: () => Promise<void>;
}> {
  ensureTestWriterSchema();
  stopReadyPostgres();
  const run = spawnSync(
    "docker",
    [
      "run",
      "-d",
      "--name",
      READY_PG_NAME,
      "-e",
      "POSTGRES_USER=ponder",
      "-e",
      "POSTGRES_PASSWORD=ready_local",
      "-e",
      "POSTGRES_DB=kargain_ponder",
      "-p",
      `127.0.0.1:${READY_PG_PORT}:5432`,
      POSTGRES_IMAGE,
    ],
    { encoding: "utf8" },
  );
  if (run.status !== 0) {
    throw new Error(
      `failed to start ${READY_PG_NAME}: ${run.stderr || run.stdout}`,
    );
  }
  let ready = false;
  for (let i = 0; i < 90; i++) {
    const probe = spawnSync(
      "docker",
      [
        "exec",
        READY_PG_NAME,
        "psql",
        "-h",
        "127.0.0.1",
        "-U",
        "ponder",
        "-d",
        "kargain_ponder",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "SELECT 1",
      ],
      { encoding: "utf8" },
    );
    if (probe.status === 0) {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!ready) {
    stopReadyPostgres();
    throw new Error(`${READY_PG_NAME} did not become ready`);
  }

  const pool = new pg.Pool({
    connectionString: `postgresql://ponder:ready_local@127.0.0.1:${READY_PG_PORT}/kargain_ponder`,
  });
  await pool.query(evmDdl());
  await pool.query(METADATA_DDL);
  await pool.query(projectionDdl());

  return {
    pool,
    stop: async () => {
      await pool.end().catch(() => undefined);
      stopReadyPostgres();
    },
  };
}

function strictSqlPool(pool: pg.Pool): pg.Pool {
  return {
    ...pool,
    query: (async (text: string, values?: readonly unknown[]) => {
      const matches = [...text.matchAll(/\$(\d+)/g)];
      const highestParam = matches.reduce((max, match) => {
        const value = Number.parseInt(match[1] ?? "0", 10);
        return Number.isFinite(value) && value > max ? value : max;
      }, 0);
      const paramCount = values?.length ?? 0;
      if (highestParam > 0 && paramCount < highestParam) {
        throw new Error(
          `missing SQL parameters: expected ${highestParam}, received ${paramCount}`,
        );
      }
      if (highestParam === 0 && paramCount > 0) {
        throw new Error(
          `unexpected SQL parameters: expected 0, received ${paramCount}`,
        );
      }
      return pool.query(text, values as unknown[]);
    }) as pg.Pool["query"],
  } as pg.Pool;
}

function readinessApp(pool: pg.Pool): Hono {
  const app = new Hono();
  const strictPool = strictSqlPool(pool);
  app.get("/ready", (c) => c.text(""));
  app.get("/read-path-ready", async (c) => {
    const readiness = await resolveReadPathReadiness(strictPool);
    const body = readiness.ready
      ? {
          status: "ready" as const,
          checkedRelations: readiness.checkedRelations,
          probeQueries: readiness.probeQueries,
        }
      : {
          status: "not_ready" as const,
          checkedRelations: readiness.checkedRelations,
          missingRelations: readiness.missingRelations,
        };
    assertReadPathServedFacts(body, readiness.ready);
    return c.json(body, readiness.ready ? 200 : 503);
  });
  app.get("/consignments", async (c) => {
    const params: unknown[] = [];
    const from = buildBrowseFromClause({
      namespaces: [84532, 11155111],
      includeSvmProjection: true,
      params,
    });
    await strictPool.query(`SELECT c.id FROM ${from} LIMIT 0`, params);
    return c.json({
      consignments: [],
      total: 0,
      statusCounts: { UNVERIFIED: 0, VERIFIED: 0, DISPUTED: 0 },
    });
  });
  return app;
}

describe("ponder read-path readiness", () => {
  it("names missing projection relations while /ready can stay green", async () => {
    const pool = await createReadinessPool({ withProjection: false });
    const app = readinessApp(pool);

    const reservedReady = await app.request("/ready");
    assert.equal(reservedReady.status, 200);

    const readReady = await app.request("/read-path-ready");
    assert.equal(readReady.status, 503);
    const body = await readReady.json();
    assert.equal(body.status, "not_ready");
    assert.deepEqual(body.checkedRelations, [...readPathRequiredRelations()]);
    assert.ok(body.missingRelations.includes("kargain_svm_projection.passport"));
    assert.ok(body.missingRelations.includes("kargain_svm_projection.passport_record"));
    assert.ok(body.missingRelations.includes("kargain_svm_projection.passport_uri_history"));
    assert.ok(body.missingRelations.includes("kargain_svm_projection.custody_determining_event"));
  });

  it("goes green with an empty projection arm and consignment browse still answers 200", async () => {
    const { pool, stop } = await createRealPostgresReadinessPool();
    try {
      const app = readinessApp(pool);

      const readReady = await app.request("/read-path-ready");
      assert.equal(readReady.status, 200);
      const readyBody = await readReady.json();
      assert.equal(readyBody.status, "ready");
      assert.deepEqual(readyBody.probeQueries, [
        "passport_entity_union",
        "consignment_browse_from_clause",
        "passport_record_union",
        "passport_uri_history_union",
        "passport_custody_sources",
        "verifier_document_join",
      ]);

      const consignments = await app.request("/consignments");
      assert.equal(consignments.status, 200);
      assert.deepEqual(await consignments.json(), {
        consignments: [],
        total: 0,
        statusCounts: { UNVERIFIED: 0, VERIFIED: 0, DISPUTED: 0 },
      });
    } finally {
      await stop();
    }
  });

  it("names missing metadata relations as not ready", async () => {
    const pool = await createReadinessPool({
      withProjection: true,
      withMetadata: false,
    });
    const readReady = await readinessApp(pool).request("/read-path-ready");
    assert.equal(readReady.status, 503);
    const body = await readReady.json();
    assert.deepEqual(
      body.missingRelations.filter((rel: string) =>
        rel.startsWith("kargain_metadata."),
      ),
      [
        "kargain_metadata.capture_pass",
        "kargain_metadata.kar_pro_document",
        "kargain_metadata.passport_document",
      ],
    );
  });

  it("requires the capture store relations", () => {
    const required = readPathRequiredRelations();
    for (const rel of ["passport_document", "kar_pro_document", "capture_pass"]) {
      assert.ok(required.includes(`kargain_metadata.${rel}`), rel);
    }
  });

  it("constructed violation: dropping the SVM arm changes the browse FROM clause", () => {
    const liveParams: unknown[] = [];
    const dirtyParams: unknown[] = [];
    const live = buildBrowseFromClause({
      namespaces: [84532, 11155111],
      includeSvmProjection: true,
      params: liveParams,
    });
    const dirty = buildBrowseFromClause({
      namespaces: [84532, 11155111],
      includeSvmProjection: false,
      params: dirtyParams,
    });

    assert.match(live, /LATERAL/);
    assert.match(live, /UNION ALL/);
    assert.match(live, /kargain_svm_projection\.passport/);
    assert.match(dirty, /LATERAL/);
    assert.doesNotMatch(dirty, /UNION ALL/);
    assert.doesNotMatch(dirty, /kargain_svm_projection\.passport/);
  });

  it("browse probe name matches the served FROM clause owner", () => {
    assert.equal(
      READ_PATH_PROBE_NAMES[1],
      "consignment_browse_from_clause",
    );
    const params: unknown[] = [];
    const from = buildBrowseFromClause({
      namespaces: [84532, 11155111],
      includeSvmProjection: true,
      params,
    });
    assert.match(from, /LATERAL/);
    assert.match(from, /c\.token_id/);
    assert.doesNotMatch(from, /\bLIMIT\s+1\b/i);
  });

  it("declared fact missing from served payload turns red", () => {
    assert.throws(
      () =>
        assertReadPathServedFacts(
          { status: "ready", checkedRelations: [] },
          true,
        ),
      /read_path_ready_declared_fact_missing: probeQueries/,
    );
  });

  it("undeclared fact served turns red", () => {
    assert.throws(
      () =>
        assertReadPathServedFacts(
          {
            status: "ready",
            checkedRelations: [],
            probeQueries: [],
            extraFact: true,
          },
          true,
        ),
      /read_path_ready_undeclared_fact_served: extraFact/,
    );
  });
});
