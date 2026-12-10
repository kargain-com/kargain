/**
 * Sole DDL owner for schema `kargain_metadata` (ADR 0020 §b).
 * Written only by the capture service; never dropped by Ponder retention.
 */

import type pg from "pg";

import { METADATA_DOCUMENT_MAX_BYTES } from "@/lib/storage/read-metadata-document";

export { METADATA_DOCUMENT_MAX_BYTES };

export const METADATA_SCHEMA = "kargain_metadata";

export async function applyMetadataCaptureSchema(
  client: pg.Pool | pg.PoolClient,
): Promise<void> {
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${METADATA_SCHEMA}`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${METADATA_SCHEMA}.passport_document (
      namespace bigint NOT NULL,
      uri text NOT NULL,
      bytes bytea NOT NULL,
      signature text NOT NULL,
      owner text NOT NULL,
      target text NOT NULL,
      anchor text NOT NULL,
      tags jsonb NOT NULL,
      vin text,
      make text,
      model text,
      year integer,
      PRIMARY KEY (namespace, uri)
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${METADATA_SCHEMA}.kar_pro_document (
      namespace bigint NOT NULL,
      uri text NOT NULL,
      bytes bytea NOT NULL,
      signature text NOT NULL,
      owner text NOT NULL,
      target text NOT NULL,
      anchor text NOT NULL,
      tags jsonb NOT NULL,
      slug text,
      PRIMARY KEY (namespace, uri)
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${METADATA_SCHEMA}.capture_pass (
      id integer PRIMARY KEY CHECK (id = 1),
      completed_at timestamptz NOT NULL
    )
  `);
}

/** Test / harness only — product never drops this schema. */
export async function dropMetadataCaptureSchema(
  client: pg.Pool | pg.PoolClient,
): Promise<void> {
  await client.query(`DROP SCHEMA IF EXISTS ${METADATA_SCHEMA} CASCADE`);
}
