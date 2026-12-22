/**
 * Restore of the two store dumps a manifest records (ADR 0023 §h, correction
 * 2026-12-22): run before `svm-ingest` and `metadata-capture` start, and only
 * into an empty store. A store that holds rows is never changed and is
 * reported as kept. Each dump is checked against its manifest record (byte
 * size, SHA-256, format version) and against its own trailer before any write.
 */
import type pg from "pg";

import {
  metadataStoreHoldsRows,
  restoreMetadataStore,
} from "../../lib/metadata-capture/restore-store.ts";
import type { MetadataRestoreRows } from "../../lib/metadata-capture/restore-store.ts";
import type {
  HistoryArchiveDumpRecord,
  HistoryArchiveDumpStore,
  HistoryArchiveManifest,
} from "../../lib/history-archive/manifest.ts";
import {
  restoreSvmRawStore,
  svmRawStoreHoldsRows,
} from "../../svm-ingest/svm-raw-writer.ts";
import type { SvmRawRestoreRows } from "../../svm-ingest/svm-raw-writer.ts";
import {
  DumpRefusedError,
  HISTORY_ARCHIVE_DUMP_FORMAT_VERSION,
  HISTORY_ARCHIVE_DUMP_STORES,
  parseDump,
} from "./dump-format.ts";
import type { DumpRow, StoreTables } from "./dump-format.ts";
import { sha256Hex } from "./segment-format.ts";

export type DumpRestoreOutcome = {
  store: HistoryArchiveDumpStore;
  outcome: "restored" | "kept";
  rows: number;
};

const str = (v: DumpRow[string]): string => v as string;
const strOrNull = (v: DumpRow[string]): string | null => (v === null ? null : (v as string));
const num = (v: DumpRow[string]): number => v as number;
const numOrNull = (v: DumpRow[string]): number | null => (v === null ? null : (v as number));
const hex = (v: DumpRow[string]): Buffer => Buffer.from(v as string, "hex");
const hexOrNull = (v: DumpRow[string]): Buffer | null => (v === null ? null : hex(v));

function svmRawRows(tables: StoreTables): SvmRawRestoreRows {
  return {
    structuredPayloads: tables.get("structured_payload")!.map((r) => ({
      id: str(r.id),
      namespace: num(r.namespace),
      slot: str(r.slot),
      txIndexInBlock: num(r.tx_index_in_block),
      logIndex: num(r.log_index),
      txSignature: str(r.tx_signature),
      emittingProgram: str(r.emitting_program),
      discriminator: hex(r.discriminator),
      eventName: str(r.event_name),
      contractName: str(r.contract_name),
      payloadBytes: hex(r.payload_bytes),
      observedAt: str(r.observed_at),
    })),
    ingestRefusals: tables.get("ingest_refusal")!.map((r) => ({
      id: str(r.id),
      namespace: numOrNull(r.namespace),
      refusalKind: str(r.refusal_kind),
      slot: strOrNull(r.slot),
      txIndexInBlock: numOrNull(r.tx_index_in_block),
      logIndex: numOrNull(r.log_index),
      txSignature: strOrNull(r.tx_signature),
      emittingProgram: strOrNull(r.emitting_program),
      discriminator: hexOrNull(r.discriminator),
      detailJson: str(r.detail),
      observedAt: str(r.observed_at),
    })),
    ingestCursors: tables.get("ingest_cursor")!.map((r) => ({
      id: str(r.id),
      namespace: num(r.namespace),
      lastContiguousSlot: str(r.last_contiguous_slot),
      bootstrapState: strOrNull(r.bootstrap_state),
      catchupIncident: strOrNull(r.catchup_incident),
      updatedAt: str(r.updated_at),
    })),
  };
}

function metadataRows(tables: StoreTables): MetadataRestoreRows {
  return {
    passportDocuments: tables.get("passport_document")!.map((r) => ({
      namespace: str(r.namespace),
      uri: str(r.uri),
      bytes: hex(r.bytes),
      signature: str(r.signature),
      owner: str(r.owner),
      target: str(r.target),
      anchor: str(r.anchor),
      tagsJson: str(r.tags),
      vin: strOrNull(r.vin),
      make: strOrNull(r.make),
      model: strOrNull(r.model),
      year: numOrNull(r.year),
      fieldsJson: strOrNull(r.fields),
      coverPhotoUri: strOrNull(r.cover_photo_uri),
      locationLabel: strOrNull(r.location_label),
    })),
    karProDocuments: tables.get("kar_pro_document")!.map((r) => ({
      namespace: str(r.namespace),
      uri: str(r.uri),
      bytes: hex(r.bytes),
      signature: str(r.signature),
      owner: str(r.owner),
      target: str(r.target),
      anchor: str(r.anchor),
      tagsJson: str(r.tags),
      slug: strOrNull(r.slug),
      fieldsJson: strOrNull(r.fields),
    })),
    capturePasses: tables.get("capture_pass")!.map((r) => ({
      id: num(r.id),
      completedAt: str(r.completed_at),
    })),
  };
}

/** Check one dump's bytes against its manifest record and its trailer. */
export function verifyDump(bytes: Uint8Array, record: HistoryArchiveDumpRecord): StoreTables {
  if (bytes.length !== record.byteSize) {
    throw new DumpRefusedError(`${record.store} dump is ${bytes.length} bytes, manifest records ${record.byteSize}`);
  }
  const digest = sha256Hex(bytes);
  if (digest !== record.sha256) {
    throw new DumpRefusedError(`${record.store} dump sha256 ${digest}, manifest records ${record.sha256}`);
  }
  if (record.formatVersion !== HISTORY_ARCHIVE_DUMP_FORMAT_VERSION) {
    throw new DumpRefusedError(`${record.store} dump format version ${record.formatVersion} is not supported`);
  }
  return parseDump(bytes, record.store);
}

function rowCount(tables: StoreTables): number {
  let n = 0;
  for (const rows of tables.values()) n += rows.length;
  return n;
}

async function restoreOne(
  pool: pg.Pool,
  store: HistoryArchiveDumpStore,
  tables: StoreTables,
): Promise<DumpRestoreOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`history-archive-restore:${store}`]);
    const holds =
      store === "kargain_svm_raw"
        ? await svmRawStoreHoldsRows(client)
        : await metadataStoreHoldsRows(client);
    if (holds) {
      await client.query("ROLLBACK");
      return { store, outcome: "kept", rows: 0 };
    }
    if (store === "kargain_svm_raw") {
      await restoreSvmRawStore(client, svmRawRows(tables));
    } else {
      await restoreMetadataStore(client, metadataRows(tables));
    }
    await client.query("COMMIT");
    return { store, outcome: "restored", rows: rowCount(tables) };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Verify both dumps first, then restore each into its store when that store
 * is empty. A dump that fails any check refuses before any write.
 */
export async function restoreDumps(opts: {
  pool: pg.Pool;
  manifest: HistoryArchiveManifest;
  readAsset: (record: HistoryArchiveDumpRecord) => Promise<Uint8Array>;
}): Promise<DumpRestoreOutcome[]> {
  const verified = new Map<HistoryArchiveDumpStore, StoreTables>();
  for (const store of HISTORY_ARCHIVE_DUMP_STORES) {
    const records = opts.manifest.dumps.filter((d) => d.store === store);
    if (records.length !== 1) {
      throw new DumpRefusedError(`the manifest records ${records.length} ${store} dumps, expected 1`);
    }
    const record = records[0]!;
    verified.set(store, verifyDump(await opts.readAsset(record), record));
  }
  const out: DumpRestoreOutcome[] = [];
  for (const [store, tables] of verified) {
    out.push(await restoreOne(opts.pool, store, tables));
  }
  return out;
}
