/**
 * Sole INSERT owner for kargain_svm_projection (S7c-2).
 */

import type pg from "pg";

import type {
  CustodyDeterminingProjectionDraft,
  PassportEntityProjectionDraft,
  PassportRecordProjectionDraft,
  PassportUriHistoryProjectionDraft,
  ProjectionBatch,
} from "../lib/svm/project-raw-to-projection.js";

type Queryable = Pick<pg.Pool, "query">;

/** Bound by Postgres max bind params (~65535) and widest upsert (37 cols). */
const INSERT_CHUNK = 1500;

export type SvmProjectionWriter = {
  insertPassportRecord: (row: PassportRecordProjectionDraft) => Promise<boolean>;
  insertPassportUriHistory: (
    row: PassportUriHistoryProjectionDraft,
  ) => Promise<boolean>;
  insertCustodyDeterminingEvent: (
    row: CustodyDeterminingProjectionDraft,
  ) => Promise<boolean>;
  upsertPassportEntity: (row: PassportEntityProjectionDraft) => Promise<boolean>;
  insertPassportRecords: (rows: PassportRecordProjectionDraft[]) => Promise<number>;
  insertPassportUriHistoryRows: (
    rows: PassportUriHistoryProjectionDraft[],
  ) => Promise<number>;
  insertCustodyDeterminingEvents: (
    rows: CustodyDeterminingProjectionDraft[],
  ) => Promise<number>;
  upsertPassportEntities: (rows: PassportEntityProjectionDraft[]) => Promise<number>;
};

function createWriterOps(db: Queryable): SvmProjectionWriter {
  return {
    async insertPassportRecord(row) {
      const n = await insertPassportRecordsSet(db, [row]);
      return n > 0;
    },

    async insertPassportUriHistory(row) {
      const n = await insertPassportUriHistorySet(db, [row]);
      return n > 0;
    },

    async insertCustodyDeterminingEvent(row) {
      const n = await insertCustodyDeterminingEventsSet(db, [row]);
      return n > 0;
    },

    async upsertPassportEntity(row) {
      const n = await upsertPassportEntitiesSet(db, [row]);
      return n > 0;
    },

    async insertPassportRecords(rows) {
      return insertPassportRecordsSet(db, rows);
    },

    async insertPassportUriHistoryRows(rows) {
      return insertPassportUriHistorySet(db, rows);
    },
    async insertCustodyDeterminingEvents(rows) {
      return insertCustodyDeterminingEventsSet(db, rows);
    },
    async upsertPassportEntities(rows) {
      return upsertPassportEntitiesSet(db, rows);
    },
  };
}

type InsertConflict = "ignore" | "update" | "none";

async function insertPassportRecordsSet(
  db: Queryable,
  rows: readonly PassportRecordProjectionDraft[],
  conflict: InsertConflict = "ignore",
): Promise<number> {
  if (rows.length === 0) return 0;
  const conflictSql =
    conflict === "none" ? "" : "\n        ON CONFLICT (id) DO NOTHING";
  let total = 0;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const slice = rows.slice(i, i + INSERT_CHUNK);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    let p = 1;
    for (const row of slice) {
      placeholders.push(
        `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`,
      );
      values.push(
        row.id,
        row.tokenId,
        row.chainId,
        row.author,
        row.recordType,
        row.description,
        row.evidenceCID,
        row.timestamp.toString(),
      );
    }
    const res = await db.query(
      `INSERT INTO kargain_svm_projection.passport_record (
          id, token_id, chain_id, author, record_type, description, evidence_cid, timestamp
        ) VALUES ${placeholders.join(",")}${conflictSql}`,
      values,
    );
    total += res.rowCount ?? 0;
  }
  return total;
}

async function insertPassportUriHistorySet(
  db: Queryable,
  rows: readonly PassportUriHistoryProjectionDraft[],
  conflict: InsertConflict = "ignore",
): Promise<number> {
  if (rows.length === 0) return 0;
  const conflictSql =
    conflict === "none" ? "" : "\n        ON CONFLICT (id) DO NOTHING";
  let total = 0;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const slice = rows.slice(i, i + INSERT_CHUNK);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    let p = 1;
    for (const row of slice) {
      placeholders.push(
        `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`,
      );
      values.push(
        row.id,
        row.tokenId,
        row.chainId,
        row.previousUri,
        row.newUri,
        row.author,
        row.verificationReset,
        row.timestamp.toString(),
      );
    }
    const res = await db.query(
      `INSERT INTO kargain_svm_projection.passport_uri_history (
          id, token_id, chain_id, previous_uri, new_uri, author, verification_reset, timestamp
        ) VALUES ${placeholders.join(",")}${conflictSql}`,
      values,
    );
    total += res.rowCount ?? 0;
  }
  return total;
}

async function insertCustodyDeterminingEventsSet(
  db: Queryable,
  rows: readonly CustodyDeterminingProjectionDraft[],
  conflict: InsertConflict = "ignore",
): Promise<number> {
  if (rows.length === 0) return 0;
  const conflictSql =
    conflict === "none" ? "" : "\n        ON CONFLICT (id) DO NOTHING";
  let total = 0;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const slice = rows.slice(i, i + INSERT_CHUNK);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    let p = 1;
    for (const row of slice) {
      placeholders.push(`($${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`);
      values.push(
        row.id,
        row.tokenId,
        row.chainId,
        row.kind,
        row.blockNumber,
        row.logIndex,
      );
    }
    const res = await db.query(
      `INSERT INTO kargain_svm_projection.custody_determining_event (
          id, token_id, chain_id, kind, block_number, log_index
        ) VALUES ${placeholders.join(",")}${conflictSql}`,
      values,
    );
    total += res.rowCount ?? 0;
  }
  return total;
}

const PASSPORT_UPSERT_CONFLICT = `
        ON CONFLICT (id) DO UPDATE SET
          chain_id = EXCLUDED.chain_id,
          entity_origin = EXCLUDED.entity_origin,
          owner = EXCLUDED.owner,
          status = EXCLUDED.status,
          verifier = EXCLUDED.verifier,
          verified_at = EXCLUDED.verified_at,
          token_uri = EXCLUDED.token_uri,
          cover_photo_uri = EXCLUDED.cover_photo_uri,
          vin = EXCLUDED.vin,
          make = EXCLUDED.make,
          model = EXCLUDED.model,
          year = EXCLUDED.year,
          mileage_km = EXCLUDED.mileage_km,
          last_disputer = EXCLUDED.last_disputer,
          dispute_reason = EXCLUDED.dispute_reason,
          dispute_withdrawn_at = EXCLUDED.dispute_withdrawn_at,
          last_verification_reset_at = EXCLUDED.last_verification_reset_at,
          duplicate_vin = EXCLUDED.duplicate_vin,
          last_metadata_change_at = EXCLUDED.last_metadata_change_at,
          verification_reset_count = EXCLUDED.verification_reset_count,
          had_dispute = EXCLUDED.had_dispute,
          last_dispute_resolved_at = EXCLUDED.last_dispute_resolved_at,
          last_dispute_terminal = EXCLUDED.last_dispute_terminal,
          dispute_opened_at = EXCLUDED.dispute_opened_at,
          fuel_type = EXCLUDED.fuel_type,
          body_type = EXCLUDED.body_type,
          transmission = EXCLUDED.transmission,
          condition = EXCLUDED.condition,
          vehicle_type = EXCLUDED.vehicle_type,
          colour = EXCLUDED.colour,
          location_label = EXCLUDED.location_label,
          location_place_id = EXCLUDED.location_place_id,
          location_country_code = EXCLUDED.location_country_code,
          dispute_deposit = EXCLUDED.dispute_deposit,
          created_at = EXCLUDED.created_at,
          updated_at = EXCLUDED.updated_at`;

async function upsertPassportEntitiesSet(
  db: Queryable,
  rows: readonly PassportEntityProjectionDraft[],
  conflict: InsertConflict = "update",
): Promise<number> {
  if (rows.length === 0) return 0;
  const conflictSql = conflict === "none" ? "" : PASSPORT_UPSERT_CONFLICT;
  let total = 0;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const slice = rows.slice(i, i + INSERT_CHUNK);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    let p = 1;
    for (const row of slice) {
      placeholders.push(
        `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`,
      );
      values.push(
        row.id,
        row.chainId,
        row.entityOrigin,
        row.owner,
        row.status,
        row.verifier,
        row.verifiedAt.toString(),
        row.tokenUri,
        row.coverPhotoUri,
        row.vin,
        row.make,
        row.model,
        row.year,
        row.mileageKm,
        row.lastDisputer,
        row.disputeReason,
        row.disputeWithdrawnAt.toString(),
        row.lastVerificationResetAt.toString(),
        row.duplicateVin,
        row.lastMetadataChangeAt.toString(),
        row.verificationResetCount,
        row.hadDispute,
        row.lastDisputeResolvedAt.toString(),
        row.lastDisputeTerminal,
        row.disputeOpenedAt.toString(),
        row.fuelType,
        row.bodyType,
        row.transmission,
        row.condition,
        row.vehicleType,
        row.colour,
        row.locationLabel,
        row.locationPlaceId,
        row.locationCountryCode,
        row.disputeDeposit?.toString() ?? null,
        row.createdAt.toString(),
        row.updatedAt.toString(),
      );
    }
    const res = await db.query(
      `INSERT INTO kargain_svm_projection.passport (
          id, chain_id, entity_origin, owner, status, verifier, verified_at, token_uri, cover_photo_uri,
          vin, make, model, year, mileage_km, last_disputer, dispute_reason,
          dispute_withdrawn_at, last_verification_reset_at, duplicate_vin,
          last_metadata_change_at, verification_reset_count, had_dispute,
          last_dispute_resolved_at, last_dispute_terminal, dispute_opened_at,
          fuel_type, body_type, transmission, condition, vehicle_type, colour,
          location_label, location_place_id, location_country_code, dispute_deposit,
          created_at, updated_at
        ) VALUES ${placeholders.join(",")}${conflictSql}`,
      values,
    );
    total += res.rowCount ?? 0;
  }
  return total;
}

/**
 * Shared set-based fill used by namespace replace and ops schema rebuild.
 * Callers that already cleared the target rows pass conflict "none".
 */
export async function insertProjectionBatch(
  db: Queryable,
  batch: ProjectionBatch,
  conflict: InsertConflict = "none",
): Promise<void> {
  await insertPassportRecordsSet(db, batch.passportRecords, conflict);
  await insertPassportUriHistorySet(db, batch.uriHistory, conflict);
  await insertCustodyDeterminingEventsSet(db, batch.custodyEvents, conflict);
  await upsertPassportEntitiesSet(db, batch.passports, conflict);
}

export function createSvmProjectionWriter(pool: pg.Pool): SvmProjectionWriter {
  return createWriterOps(pool);
}

/**
 * Replace one namespace's projection rows in one transaction (DELETE + set-based
 * insert). Concurrent readers are not blocked and keep the prior committed set
 * until commit; then they see the new set. Never TRUNCATE.
 */
export async function replaceProjectionRowsForNamespace(
  pool: pg.Pool,
  namespace: number,
  batch: ProjectionBatch,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Bulk replace is rebuilt from raw on the next boot if WAL is lost.
    await client.query("SET LOCAL synchronous_commit = off");
    await client.query(
      `DELETE FROM kargain_svm_projection.passport_record WHERE chain_id = $1`,
      [namespace],
    );
    await client.query(
      `DELETE FROM kargain_svm_projection.passport_uri_history WHERE chain_id = $1`,
      [namespace],
    );
    await client.query(
      `DELETE FROM kargain_svm_projection.custody_determining_event WHERE chain_id = $1`,
      [namespace],
    );
    await client.query(
      `DELETE FROM kargain_svm_projection.passport WHERE chain_id = $1`,
      [namespace],
    );
    await insertProjectionBatch(client, batch);
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* rollback best-effort */
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function readProjectionSchemaSql(): Promise<string> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const schemaPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "./db/projection-schema.sql",
  );
  return fs.readFile(schemaPath, "utf8");
}

export async function applySvmProjectionSchema(pool: pg.Pool): Promise<void> {
  const sql = await readProjectionSchemaSql();
  await pool.query(sql);
}

/**
 * Ops path: drop projection schema, recreate, and fill from a batch in one
 * transaction (ADR 0005). Startup/recovery must not call this.
 */
export async function rebuildProjectionSchemaAndFill(
  pool: pg.Pool,
  batch: ProjectionBatch,
): Promise<void> {
  const client = await pool.connect();
  const schemaSql = await readProjectionSchemaSql();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL synchronous_commit = off");
    await client.query("DROP SCHEMA IF EXISTS kargain_svm_projection CASCADE");
    await client.query(schemaSql);
    await insertProjectionBatch(client, batch);
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* rollback best-effort */
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Offline schema wipe — prefer {@link rebuildProjectionSchemaAndFill} for ops. */
export async function dropSvmProjectionSchema(pool: pg.Pool): Promise<void> {
  await pool.query("DROP SCHEMA IF EXISTS kargain_svm_projection CASCADE");
}
