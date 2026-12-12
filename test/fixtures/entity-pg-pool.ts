/**
 * pg-mem Postgres pool for passport entity UNION SQL tests (S7c-4).
 * Executes the same SQL strings as production — not a regex stub.
 * EVM columns match Ponder 0.16 snake_case physical names.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { newDb, type IMemoryDb, DataType } from "pg-mem";
import type pg from "pg";

import type { PassportChainFactsRow } from "../../src/lib/ponder-passport-entity.js";
import {
  ponderQualifiedTable,
  ponderWriterSchema,
  quotePgIdent,
} from "../../src/lib/ponder-writer-schema.js";
import { registerMetadataJoinFunctions } from "./pg-mem-metadata-functions.js";
import { ensureTestWriterSchema } from "./writer-schema.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function evmPassportDdl(): string {
  const schema = ponderWriterSchema();
  const passport = ponderQualifiedTable("passport");
  return `
CREATE SCHEMA IF NOT EXISTS ${quotePgIdent(schema)};
CREATE TABLE IF NOT EXISTS ${passport} (
  id TEXT PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  entity_origin TEXT NOT NULL CHECK (entity_origin IN ('minted', 'pre_mint')),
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
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
`;
}

function svmProjectionPassportDdl(): string {
  const sql = fs.readFileSync(
    path.join(ROOT, "svm-ingest/db/projection-schema.sql"),
    "utf8",
  );
  const match = sql.match(
    /CREATE SCHEMA IF NOT EXISTS kargain_svm_projection;[\s\S]*?CREATE TABLE IF NOT EXISTS kargain_svm_projection\.passport \([\s\S]*?\);/,
  );
  if (!match) {
    throw new Error("projection-schema.sql: passport table DDL not found");
  }
  return match[0];
}

function registerPgMemFunctions(db: IMemoryDb): void {
  registerMetadataJoinFunctions(db);
  db.public.registerFunction({
    name: "lower",
    args: [DataType.text],
    returns: DataType.text,
    implementation: (value: string | null) =>
      value == null ? null : value.toLowerCase(),
  });
}

function insertParams(row: PassportChainFactsRow): unknown[] {
  return [
    row.id,
    row.chainId,
    row.entityOrigin,
    row.owner,
    row.status,
    row.verifier,
    row.verifiedAt.toString(),
    row.tokenUri,
    row.lastDisputer,
    row.disputeReason,
    row.disputeWithdrawnAt.toString(),
    row.lastVerificationResetAt.toString(),
    row.lastMetadataChangeAt.toString(),
    row.verificationResetCount,
    row.hadDispute,
    row.lastDisputeResolvedAt.toString(),
    row.lastDisputeTerminal,
    row.disputeOpenedAt.toString(),
    row.disputeDeposit?.toString() ?? null,
    row.createdAt.toString(),
    row.updatedAt.toString(),
  ];
}

const ENTITY_INSERT_COLS = `id, chain_id, entity_origin, owner, status, verifier, verified_at, token_uri,
  last_disputer, dispute_reason, dispute_withdrawn_at, last_verification_reset_at,
  last_metadata_change_at, verification_reset_count, had_dispute, last_dispute_resolved_at,
  last_dispute_terminal, dispute_opened_at, dispute_deposit, created_at, updated_at`;

const ENTITY_INSERT_VALS = Array.from({ length: 21 }, (_, i) => `$${i + 1}`).join(",");

function evmInsertSql(): string {
  return `INSERT INTO ${ponderQualifiedTable("passport")} (
  ${ENTITY_INSERT_COLS}
) VALUES (
  ${ENTITY_INSERT_VALS}
)`;
}

const SVM_INSERT = `INSERT INTO kargain_svm_projection.passport (
  ${ENTITY_INSERT_COLS}
) VALUES (
  ${ENTITY_INSERT_VALS}
)`;

const FIXTURE_OWNER = "0xowner0000000000000000000000000000000001";

/** One passport chain-facts row with neutral defaults; minted unless overridden. */
export function entityRow(
  args: Partial<PassportChainFactsRow> & {
    id: string;
    chainId: number;
    status: string;
  },
): PassportChainFactsRow {
  return {
    entityOrigin: "minted",
    owner: FIXTURE_OWNER,
    verifier: "",
    verifiedAt: 0n,
    tokenUri: "",
    lastDisputer: "",
    disputeReason: "",
    disputeWithdrawnAt: 0n,
    lastVerificationResetAt: 0n,
    lastMetadataChangeAt: 0n,
    verificationResetCount: 0,
    hadDispute: false,
    lastDisputeResolvedAt: 0n,
    lastDisputeTerminal: "",
    disputeOpenedAt: 0n,
    disputeDeposit: null,
    createdAt: 1000n,
    updatedAt: 1000n,
    ...args,
  };
}

/** A stored passport document as the capture service writes it. */
export type PassportDocumentFixture = {
  namespace: number;
  uri: string;
  vin?: string | null;
  make?: string | null;
  model?: string | null;
  year?: number | null;
  coverPhotoUri?: string | null;
  locationLabel?: string | null;
  fields?: Record<string, unknown>;
};

/** Document-table columns the entity read touches (full DDL: lib/metadata-capture/schema.ts). */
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
`;

const DOCUMENT_INSERT = `INSERT INTO kargain_metadata.passport_document
  (namespace, uri, vin, make, model, year, fields, cover_photo_uri, location_label)
VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`;

export type EntityPgPoolFixture = {
  pool: pg.Pool;
  db: IMemoryDb;
};

export async function createEntityPgPoolForTests(state: {
  evmPassports: PassportChainFactsRow[];
  svmPassports: PassportChainFactsRow[];
  documents?: PassportDocumentFixture[];
}): Promise<EntityPgPoolFixture> {
  ensureTestWriterSchema();
  const db = newDb({ autoCreateForeignKeyIndices: true });
  registerPgMemFunctions(db);
  db.public.none(evmPassportDdl());
  db.public.none(svmProjectionPassportDdl());
  db.public.none(METADATA_DDL);

  const adapter = db.adapters.createPg();
  const pool = new adapter.Pool() as unknown as pg.Pool;
  const evmInsert = evmInsertSql();

  for (const row of state.evmPassports) {
    await pool.query(evmInsert, insertParams(row));
  }
  for (const row of state.svmPassports) {
    await pool.query(SVM_INSERT, insertParams(row));
  }
  for (const doc of state.documents ?? []) {
    await pool.query(DOCUMENT_INSERT, [
      doc.namespace,
      doc.uri,
      doc.vin ?? null,
      doc.make ?? null,
      doc.model ?? null,
      doc.year ?? null,
      JSON.stringify(doc.fields ?? {}),
      doc.coverPhotoUri ?? null,
      doc.locationLabel ?? null,
    ]);
  }

  return { pool, db };
}
