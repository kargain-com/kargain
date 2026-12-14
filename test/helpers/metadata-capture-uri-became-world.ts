/**
 * Postgres worlds for ADR 0021 reader checks (real SQL, recorded DDL fixtures).
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type pg from "pg";

import { applyMetadataCaptureSchema } from "@/lib/metadata-capture/schema";

import {
  NEW_SCHEMA,
  NEW_SCHEMA_B,
  NS,
  OLD_SCHEMA,
  URI_A,
  URI_B,
  URI_BAD,
  URI_PASSPORT,
} from "./metadata-capture-uri-became-port.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DDL_DIR = path.join(HERE, "../fixtures/ponder-writer-ddl");

function loadDdl(file: string, schema: string): string {
  const raw = readFileSync(path.join(DDL_DIR, file), "utf8");
  return raw.replaceAll("__SCHEMA__", schema);
}

async function dropOwnedSchemas(client: pg.Pool | pg.PoolClient): Promise<void> {
  await client.query(`DROP SCHEMA IF EXISTS ${OLD_SCHEMA} CASCADE`);
  await client.query(`DROP SCHEMA IF EXISTS ${NEW_SCHEMA} CASCADE`);
  await client.query(`DROP SCHEMA IF EXISTS ${NEW_SCHEMA_B} CASCADE`);
  await client.query(`DROP SCHEMA IF EXISTS kargain_svm_projection CASCADE`);
  await client.query(`DROP SCHEMA IF EXISTS kargain_metadata CASCADE`);
}

export async function applyWriterDdl(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  shape: "pre" | "post",
): Promise<void> {
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  const file =
    shape === "pre"
      ? "pre-0021-passport-verifier.sql"
      : "post-0021-passport-verifier.sql";
  await client.query(loadDdl(file, schema));
}

export async function applySvmProjection(
  client: pg.Pool | pg.PoolClient,
): Promise<void> {
  const sql = readFileSync(
    path.join(HERE, "../../svm-ingest/db/projection-schema.sql"),
    "utf8",
  );
  await client.query(sql);
}

export async function ensureMetadataStore(
  client: pg.Pool | pg.PoolClient,
): Promise<void> {
  await applyMetadataCaptureSchema(client);
}

export type WorldKind =
  | "old_only"
  | "new_only"
  | "both"
  | "both_with_svm";

export async function wipeAndBuildWorld(
  client: pg.Pool | pg.PoolClient,
  kind: WorldKind,
): Promise<void> {
  await dropOwnedSchemas(client);
  await ensureMetadataStore(client);

  if (kind === "old_only" || kind === "both" || kind === "both_with_svm") {
    await applyWriterDdl(client, OLD_SCHEMA, "pre");
  }
  if (kind === "new_only" || kind === "both" || kind === "both_with_svm") {
    await applyWriterDdl(client, NEW_SCHEMA, "post");
  }
  if (kind === "both_with_svm") {
    await applySvmProjection(client);
  }
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export async function insertVerifier(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  opts: {
    id: string;
    uri: string;
    lastMetadataChangeAt?: bigint | null;
  },
): Promise<void> {
  const hasCol = await schemaHasColumn(
    client,
    schema,
    "verifier",
    "last_metadata_change_at",
  );
  if (hasCol && opts.lastMetadataChangeAt != null) {
    await client.query(
      `INSERT INTO ${quoteIdent(schema)}.verifier
        (id, chain_id, address, metadata_uri, last_metadata_change_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        opts.id,
        NS,
        "0x1111111111111111111111111111111111111111",
        opts.uri,
        opts.lastMetadataChangeAt.toString(),
      ],
    );
    return;
  }
  await client.query(
    `INSERT INTO ${quoteIdent(schema)}.verifier
      (id, chain_id, address, metadata_uri)
     VALUES ($1, $2, $3, $4)`,
    [
      opts.id,
      NS,
      "0x1111111111111111111111111111111111111111",
      opts.uri,
    ],
  );
}

export async function insertPassport(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  opts: {
    id: string;
    uri: string;
    lastMetadataChangeAt: bigint;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO ${quoteIdent(schema)}.passport
      (id, chain_id, entity_origin, owner, status, token_uri, last_metadata_change_at, created_at, updated_at)
     VALUES ($1, $2, 'minted', $3, 'UNVERIFIED', $4, $5, $5, $5)`,
    [
      opts.id,
      NS,
      "0x2222222222222222222222222222222222222222",
      opts.uri,
      opts.lastMetadataChangeAt.toString(),
    ],
  );
}

export async function insertSvmPassport(
  client: pg.Pool | pg.PoolClient,
  opts: {
    id: string;
    uri: string;
    lastMetadataChangeAt: bigint;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO kargain_svm_projection.passport
      (id, chain_id, entity_origin, owner, status, token_uri, last_metadata_change_at, created_at, updated_at)
     VALUES ($1, $2, 'minted', $3, 'UNVERIFIED', $4, $5, $5, $5)`,
    [
      opts.id,
      NS,
      "0x2222222222222222222222222222222222222222",
      opts.uri,
      opts.lastMetadataChangeAt.toString(),
    ],
  );
}

async function schemaHasColumn(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  table: string,
  column: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
     LIMIT 1`,
    [schema, table, column],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Seed the cross-schema duplicate / time worlds used by named checks. */
export async function seedMergeWorld(
  client: pg.Pool | pg.PoolClient,
): Promise<void> {
  await wipeAndBuildWorld(client, "both_with_svm");
  // Extra post-0021 schema so a known time can sort after a missing time.
  await applyWriterDdl(client, NEW_SCHEMA_B, "post");

  // Same kar_pro URI: NEW_SCHEMA (first) has no time; NEW_SCHEMA_B has 200;
  // old shape also carries the URI with no column.
  await insertVerifier(client, NEW_SCHEMA, {
    id: `${NS}-new-a`,
    uri: URI_A,
    lastMetadataChangeAt: 0n,
  });
  await insertVerifier(client, NEW_SCHEMA_B, {
    id: `${NS}-new-b`,
    uri: URI_A,
    lastMetadataChangeAt: 200n,
  });
  await insertVerifier(client, OLD_SCHEMA, {
    id: `${NS}-old`,
    uri: URI_A,
  });
  // Second verifier URI only on new shape with time 0 (unaged).
  await insertVerifier(client, NEW_SCHEMA, {
    id: `${NS}-zero`,
    uri: URI_B,
    lastMetadataChangeAt: 0n,
  });
  // Passport duplicates: later time in NEW_SCHEMA (first-wins), earlier in SVM.
  await insertPassport(client, NEW_SCHEMA, {
    id: "p1",
    uri: URI_PASSPORT,
    lastMetadataChangeAt: 300n,
  });
  await insertSvmPassport(client, {
    id: "p1",
    uri: URI_PASSPORT,
    lastMetadataChangeAt: 100n,
  });
  // Non-ar URI must be filtered out.
  await insertPassport(client, OLD_SCHEMA, {
    id: "p-bad",
    uri: URI_BAD,
    lastMetadataChangeAt: 50n,
  });
}

export async function seedOldOnlyVerifier(
  client: pg.Pool | pg.PoolClient,
): Promise<void> {
  await wipeAndBuildWorld(client, "old_only");
  await insertVerifier(client, OLD_SCHEMA, {
    id: `${NS}-old`,
    uri: URI_A,
  });
}

export async function seedNewOnlyVerifier(
  client: pg.Pool | pg.PoolClient,
  time: bigint,
): Promise<void> {
  await wipeAndBuildWorld(client, "new_only");
  await insertVerifier(client, NEW_SCHEMA, {
    id: `${NS}-new`,
    uri: URI_A,
    lastMetadataChangeAt: time,
  });
}
