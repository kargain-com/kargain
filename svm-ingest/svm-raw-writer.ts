/**
 * Sole INSERT owner for kargain_svm_raw (S7c-1).
 */

import type pg from "pg";

import type {
  BootstrapCatchupState,
  CatchupIncident,
} from "../lib/svm/ingest-refusal.js";
import type {
  IngestRefusalDraft,
  StructuredPayloadDraft,
} from "../lib/svm/parse-transaction-ingest.js";

export type SvmRawWriter = {
  insertStructuredPayload: (row: StructuredPayloadDraft) => Promise<boolean>;
  insertIngestRefusal: (row: IngestRefusalDraft) => Promise<boolean>;
  insertStructuredPayloads: (rows: StructuredPayloadDraft[]) => Promise<number>;
  insertIngestRefusals: (rows: IngestRefusalDraft[]) => Promise<number>;
  getCursor: (namespace: number) => Promise<{
    lastContiguousSlot: number;
    bootstrapState: BootstrapCatchupState | null;
    catchupIncident: CatchupIncident | null;
  } | null>;
  upsertCursor: (args: {
    namespace: number;
    lastContiguousSlot: number;
    bootstrapState: BootstrapCatchupState | null;
    catchupIncident: CatchupIncident | null;
  }) => Promise<void>;
};

export function createSvmRawWriter(pool: pg.Pool): SvmRawWriter {
  return {
    async insertStructuredPayload(row) {
      const res = await pool.query(
        `INSERT INTO kargain_svm_raw.structured_payload (
          id, namespace, slot, tx_index_in_block, log_index, tx_signature,
          emitting_program, discriminator, event_name, contract_name, payload_bytes
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (id) DO NOTHING`,
        [
          row.id,
          row.namespace,
          row.slot,
          row.txIndexInBlock,
          row.logIndex,
          row.txSignature,
          row.emittingProgram,
          row.discriminator,
          row.eventName,
          row.contractName,
          row.payloadBytes,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async insertIngestRefusal(row) {
      const res = await pool.query(
        `INSERT INTO kargain_svm_raw.ingest_refusal (
          id, namespace, refusal_kind, slot, tx_index_in_block, log_index,
          tx_signature, emitting_program, discriminator, detail
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (id) DO NOTHING`,
        [
          row.id,
          row.namespace,
          row.refusalKind,
          row.slot,
          row.txIndexInBlock,
          row.logIndex,
          row.txSignature,
          row.emittingProgram,
          row.discriminator,
          JSON.stringify(row.detail),
        ],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async insertStructuredPayloads(rows) {
      let inserted = 0;
      for (const row of rows) {
        if (await this.insertStructuredPayload(row)) inserted += 1;
      }
      return inserted;
    },

    async insertIngestRefusals(rows) {
      let inserted = 0;
      for (const row of rows) {
        if (await this.insertIngestRefusal(row)) inserted += 1;
      }
      return inserted;
    },

    async getCursor(namespace) {
      const res = await pool.query<{
        last_contiguous_slot: string;
        bootstrap_state: BootstrapCatchupState | null;
        catchup_incident: CatchupIncident | null;
      }>(
        `SELECT last_contiguous_slot, bootstrap_state, catchup_incident
         FROM kargain_svm_raw.ingest_cursor
         WHERE id = $1 AND namespace = $2`,
        ["default", namespace],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        lastContiguousSlot: Number(row.last_contiguous_slot),
        bootstrapState: row.bootstrap_state,
        catchupIncident: row.catchup_incident,
      };
    },

    async upsertCursor(args) {
      await pool.query(
        `INSERT INTO kargain_svm_raw.ingest_cursor (
          id, namespace, last_contiguous_slot, bootstrap_state, catchup_incident, updated_at
        ) VALUES ($1,$2,$3,$4,$5,now())
        ON CONFLICT (id) DO UPDATE SET
          last_contiguous_slot = EXCLUDED.last_contiguous_slot,
          bootstrap_state = EXCLUDED.bootstrap_state,
          catchup_incident = EXCLUDED.catchup_incident,
          updated_at = now()`,
        [
          "default",
          args.namespace,
          args.lastContiguousSlot,
          args.bootstrapState,
          args.catchupIncident,
        ],
      );
    },
  };
}

export class SvmRawSchemaFormError extends Error {
  readonly missing: readonly string[];

  constructor(missing: readonly string[]) {
    const list = missing.join(", ");
    super(
      `kargain_svm_raw schema form is stale or incomplete (missing: ${list}). ` +
        `CREATE TABLE IF NOT EXISTS does not reshape an older table.`,
    );
    this.name = "SvmRawSchemaFormError";
    this.missing = missing;
  }
}

const INGEST_CURSOR_BOOTSTRAP_STATE_COLUMN = "bootstrap_state";

/**
 * Fail-closed: after DDL apply, the live catalog must carry the ingest_cursor
 * form marker. IF NOT EXISTS cannot upgrade an older table.
 */
export async function assertSvmRawSchemaForm(
  pool: pg.Pool | pg.PoolClient,
): Promise<void> {
  const missing: string[] = [];

  const bootstrapState = await pool.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'kargain_svm_raw'
         AND table_name = 'ingest_cursor'
         AND column_name = $1
     ) AS ok`,
    [INGEST_CURSOR_BOOTSTRAP_STATE_COLUMN],
  );
  if (!bootstrapState.rows[0]?.ok) {
    missing.push(`ingest_cursor.${INGEST_CURSOR_BOOTSTRAP_STATE_COLUMN}`);
  }

  if (missing.length > 0) {
    throw new SvmRawSchemaFormError(missing);
  }
}

/** Rows of a published `kargain_svm_raw` dump (ADR 0023 §l), with their clocks. */
export type SvmRawRestoreRows = {
  structuredPayloads: {
    id: string;
    namespace: number;
    slot: string;
    txIndexInBlock: number;
    logIndex: number;
    txSignature: string;
    emittingProgram: string;
    discriminator: Buffer;
    eventName: string;
    contractName: string;
    payloadBytes: Buffer;
    observedAt: string;
  }[];
  ingestRefusals: {
    id: string;
    namespace: number | null;
    refusalKind: string;
    slot: string | null;
    txIndexInBlock: number | null;
    logIndex: number | null;
    txSignature: string | null;
    emittingProgram: string | null;
    discriminator: Buffer | null;
    detailJson: string;
    observedAt: string;
  }[];
  ingestCursors: {
    id: string;
    namespace: number;
    lastContiguousSlot: string;
    bootstrapState: string | null;
    catchupIncident: string | null;
    updatedAt: string;
  }[];
};

const SVM_RAW_RESTORE_TABLES = [
  "structured_payload",
  "ingest_refusal",
  "ingest_cursor",
] as const;

/** True when any `kargain_svm_raw` table restore writes holds a row. */
export async function svmRawStoreHoldsRows(
  client: pg.Pool | pg.PoolClient,
): Promise<boolean> {
  for (const table of SVM_RAW_RESTORE_TABLES) {
    const exists = await client.query<{ ok: boolean }>(
      `SELECT to_regclass($1) IS NOT NULL AS ok`,
      [`kargain_svm_raw.${table}`],
    );
    if (!exists.rows[0]?.ok) continue;
    const res = await client.query<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM kargain_svm_raw.${table}) AS ok`,
    );
    if (res.rows[0]?.ok) return true;
  }
  return false;
}

/**
 * Restore a published dump into an empty store (ADR 0023 §h, correction
 * 2026-12-22). The caller holds the transaction and has checked
 * {@link svmRawStoreHoldsRows}; a store with rows is never changed.
 */
export async function restoreSvmRawStore(
  client: pg.PoolClient,
  rows: SvmRawRestoreRows,
): Promise<void> {
  await applySvmRawSchema(client);
  for (const r of rows.structuredPayloads) {
    await client.query(
      `INSERT INTO kargain_svm_raw.structured_payload (
        id, namespace, slot, tx_index_in_block, log_index, tx_signature,
        emitting_program, discriminator, event_name, contract_name, payload_bytes, observed_at
      ) VALUES ($1,$2,$3::bigint,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz)`,
      [
        r.id,
        r.namespace,
        r.slot,
        r.txIndexInBlock,
        r.logIndex,
        r.txSignature,
        r.emittingProgram,
        r.discriminator,
        r.eventName,
        r.contractName,
        r.payloadBytes,
        r.observedAt,
      ],
    );
  }
  for (const r of rows.ingestRefusals) {
    await client.query(
      `INSERT INTO kargain_svm_raw.ingest_refusal (
        id, namespace, refusal_kind, slot, tx_index_in_block, log_index,
        tx_signature, emitting_program, discriminator, detail, observed_at
      ) VALUES ($1,$2,$3,$4::bigint,$5,$6,$7,$8,$9,$10::jsonb,$11::timestamptz)`,
      [
        r.id,
        r.namespace,
        r.refusalKind,
        r.slot,
        r.txIndexInBlock,
        r.logIndex,
        r.txSignature,
        r.emittingProgram,
        r.discriminator,
        r.detailJson,
        r.observedAt,
      ],
    );
  }
  for (const r of rows.ingestCursors) {
    await client.query(
      `INSERT INTO kargain_svm_raw.ingest_cursor (
        id, namespace, last_contiguous_slot, bootstrap_state, catchup_incident, updated_at
      ) VALUES ($1,$2,$3::bigint,$4,$5,$6::timestamptz)`,
      [
        r.id,
        r.namespace,
        r.lastContiguousSlot,
        r.bootstrapState,
        r.catchupIncident,
        r.updatedAt,
      ],
    );
  }
}

export async function applySvmRawSchema(
  pool: pg.Pool | pg.PoolClient,
): Promise<void> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const schemaPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "./db/schema.sql",
  );
  const sql = await fs.readFile(schemaPath, "utf8");
  await pool.query(sql);
  await assertSvmRawSchemaForm(pool);
}
