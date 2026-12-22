/**
 * Restore of a published `kargain_metadata` dump (ADR 0023 §h and §l,
 * correction 2026-12-22). Runs before the capture service starts, and only
 * into an empty store: a store that holds rows is never changed.
 */

import type pg from "pg";

import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema-name";
import { applyMetadataCaptureSchema } from "@/lib/metadata-capture/schema";

export type MetadataRestoreRows = {
  passportDocuments: {
    namespace: string;
    uri: string;
    bytes: Buffer;
    signature: string;
    owner: string;
    target: string;
    anchor: string;
    tagsJson: string;
    vin: string | null;
    make: string | null;
    model: string | null;
    year: number | null;
    fieldsJson: string | null;
    coverPhotoUri: string | null;
    locationLabel: string | null;
  }[];
  karProDocuments: {
    namespace: string;
    uri: string;
    bytes: Buffer;
    signature: string;
    owner: string;
    target: string;
    anchor: string;
    tagsJson: string;
    slug: string | null;
    fieldsJson: string | null;
  }[];
  capturePasses: { id: number; completedAt: string }[];
};

const METADATA_RESTORE_TABLES = [
  "passport_document",
  "kar_pro_document",
  "capture_pass",
] as const;

/** True when any `kargain_metadata` table holds a row. */
export async function metadataStoreHoldsRows(
  client: pg.Pool | pg.PoolClient,
): Promise<boolean> {
  for (const table of METADATA_RESTORE_TABLES) {
    const exists = await client.query<{ ok: boolean }>(
      `SELECT to_regclass($1) IS NOT NULL AS ok`,
      [`${METADATA_SCHEMA}.${table}`],
    );
    if (!exists.rows[0]?.ok) continue;
    const res = await client.query<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${METADATA_SCHEMA}.${table}) AS ok`,
    );
    if (res.rows[0]?.ok) return true;
  }
  return false;
}

/**
 * Insert a dump into an empty store. The caller holds the transaction and has
 * checked {@link metadataStoreHoldsRows}.
 */
export async function restoreMetadataStore(
  client: pg.PoolClient,
  rows: MetadataRestoreRows,
): Promise<void> {
  await applyMetadataCaptureSchema(client);
  for (const r of rows.passportDocuments) {
    await client.query(
      `INSERT INTO ${METADATA_SCHEMA}.passport_document
        (namespace, uri, bytes, signature, owner, target, anchor, tags,
         vin, make, model, year, fields, cover_photo_uri, location_label)
       VALUES ($1::bigint,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13::jsonb,$14,$15)`,
      [
        r.namespace,
        r.uri,
        r.bytes,
        r.signature,
        r.owner,
        r.target,
        r.anchor,
        r.tagsJson,
        r.vin,
        r.make,
        r.model,
        r.year,
        r.fieldsJson,
        r.coverPhotoUri,
        r.locationLabel,
      ],
    );
  }
  for (const r of rows.karProDocuments) {
    await client.query(
      `INSERT INTO ${METADATA_SCHEMA}.kar_pro_document
        (namespace, uri, bytes, signature, owner, target, anchor, tags, slug, fields)
       VALUES ($1::bigint,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb)`,
      [
        r.namespace,
        r.uri,
        r.bytes,
        r.signature,
        r.owner,
        r.target,
        r.anchor,
        r.tagsJson,
        r.slug,
        r.fieldsJson,
      ],
    );
  }
  for (const r of rows.capturePasses) {
    await client.query(
      `INSERT INTO ${METADATA_SCHEMA}.capture_pass (id, completed_at)
       VALUES ($1, $2::timestamptz)`,
      [r.id, r.completedAt],
    );
  }
}
