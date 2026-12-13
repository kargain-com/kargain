/**
 * Sole DDL owner for schema `kargain_metadata` (ADR 0020 §b).
 * Written only by the capture service; never dropped by Ponder retention.
 */

import type pg from "pg";

export { METADATA_SCHEMA } from "@/lib/metadata-capture/schema-name";
import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema-name";

/**
 * Apply the capture store. Base columns match the harness; additive columns
 * hold the full existing-parser output (ADR 0020 §b).
 */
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

  // Additive: full parser JSON (deployed before readers that use it).
  await client.query(`
    ALTER TABLE ${METADATA_SCHEMA}.passport_document
      ADD COLUMN IF NOT EXISTS fields jsonb
  `);
  await client.query(`
    ALTER TABLE ${METADATA_SCHEMA}.passport_document
      ADD COLUMN IF NOT EXISTS cover_photo_uri text
  `);
  await client.query(`
    ALTER TABLE ${METADATA_SCHEMA}.passport_document
      ADD COLUMN IF NOT EXISTS location_label text
  `);
  await client.query(`
    ALTER TABLE ${METADATA_SCHEMA}.kar_pro_document
      ADD COLUMN IF NOT EXISTS fields jsonb
  `);

  // Additive: browse, vinCheck and slug lookups.
  await client.query(`
    CREATE INDEX IF NOT EXISTS passport_document_make_lower_idx
      ON ${METADATA_SCHEMA}.passport_document (lower(make))
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS passport_document_vin_idx
      ON ${METADATA_SCHEMA}.passport_document (vin)
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS kar_pro_document_slug_idx
      ON ${METADATA_SCHEMA}.kar_pro_document (slug)
  `);
}
