/**
 * At start, derive fields again from stored bytes in one transaction
 * (ADR 0020 §b) so a parser change needs no fetch.
 */

import type pg from "pg";

import {
  parseKarProFields,
  parsePassportFields,
} from "@/lib/metadata-capture/parse-fields";
import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema";

export type RederiveResult = {
  passportUpdated: number;
  karProUpdated: number;
};

export async function rederiveStoredFields(
  pool: pg.Pool,
): Promise<RederiveResult> {
  const client = await pool.connect();
  let passportUpdated = 0;
  let karProUpdated = 0;
  try {
    await client.query("BEGIN");

    const passports = await client.query<{
      namespace: string;
      uri: string;
      bytes: Buffer;
    }>(
      `SELECT namespace, uri, bytes FROM ${METADATA_SCHEMA}.passport_document`,
    );
    for (const row of passports.rows) {
      const fields = parsePassportFields(row.bytes);
      if (fields == null) continue;
      const r = await client.query(
        `UPDATE ${METADATA_SCHEMA}.passport_document
         SET vin = $3, make = $4, model = $5, year = $6
         WHERE namespace = $1 AND uri = $2
           AND (
             vin IS DISTINCT FROM $3
             OR make IS DISTINCT FROM $4
             OR model IS DISTINCT FROM $5
             OR year IS DISTINCT FROM $6
           )`,
        [
          row.namespace,
          row.uri,
          fields.vin,
          fields.make,
          fields.model,
          fields.year,
        ],
      );
      passportUpdated += r.rowCount ?? 0;
    }

    const karPros = await client.query<{
      namespace: string;
      uri: string;
      bytes: Buffer;
    }>(
      `SELECT namespace, uri, bytes FROM ${METADATA_SCHEMA}.kar_pro_document`,
    );
    for (const row of karPros.rows) {
      const fields = parseKarProFields(row.bytes);
      if (fields == null) continue;
      const r = await client.query(
        `UPDATE ${METADATA_SCHEMA}.kar_pro_document
         SET slug = $3
         WHERE namespace = $1 AND uri = $2
           AND slug IS DISTINCT FROM $3`,
        [row.namespace, row.uri, fields.slug],
      );
      karProUpdated += r.rowCount ?? 0;
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  return { passportUpdated, karProUpdated };
}
