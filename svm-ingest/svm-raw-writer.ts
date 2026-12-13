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
export async function assertSvmRawSchemaForm(pool: pg.Pool): Promise<void> {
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

export async function applySvmRawSchema(pool: pg.Pool): Promise<void> {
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
