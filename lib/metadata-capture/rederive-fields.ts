/**
 * At start, derive fields again from stored bytes in one transaction
 * (ADR 0020 §b) so a parser change needs no fetch.
 */

import type pg from "pg";

import { parseKarProMetadataJson } from "@/lib/kar-pro/kar-pro-metadata";
import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema";
import { parseMetadataJson } from "@/lib/passport/parse-metadata-json";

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
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(row.bytes));
      } catch {
        continue;
      }
      const parsed = parseMetadataJson(json);
      if (parsed == null) continue;
      const cover =
        parsed.photos.length > 0 && parsed.photos[0]!.trim()
          ? parsed.photos[0]!.trim()
          : null;
      const locationLabel = parsed.location?.label?.trim() || null;
      const r = await client.query(
        `UPDATE ${METADATA_SCHEMA}.passport_document
         SET vin = $3, make = $4, model = $5, year = $6,
             fields = $7::jsonb, cover_photo_uri = $8, location_label = $9
         WHERE namespace = $1 AND uri = $2`,
        [
          row.namespace,
          row.uri,
          parsed.vin || null,
          parsed.make || null,
          parsed.model || null,
          parsed.year ?? null,
          JSON.stringify(parsed),
          cover,
          locationLabel,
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
      let text: string;
      try {
        text = new TextDecoder().decode(row.bytes);
      } catch {
        continue;
      }
      const parsed = parseKarProMetadataJson(text);
      if (parsed == null) continue;
      const slug = parsed.slug.trim();
      if (!slug) continue;
      const r = await client.query(
        `UPDATE ${METADATA_SCHEMA}.kar_pro_document
         SET slug = $3, fields = $4::jsonb
         WHERE namespace = $1 AND uri = $2`,
        [row.namespace, row.uri, slug, JSON.stringify(parsed)],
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
