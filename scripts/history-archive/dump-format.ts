/**
 * Sole owner of the published dump columns (ADR 0023 §l) and of the two
 * digest-trailed NDJSON formats: the export stream taken on the server, and
 * the per-store dump assets built from it.
 *
 * Every line is one JSON object. The last line is the trailer: the row count
 * and the SHA-256 of every byte before it. A copy without a valid trailer is
 * refused, so a truncated copy never loads.
 */
import { createHash } from "node:crypto";

import type { HistoryArchiveDumpStore } from "../../lib/history-archive/manifest.ts";

export const HISTORY_ARCHIVE_EXPORT_FORMAT = "kargain-history-export";
export const HISTORY_ARCHIVE_DUMP_FORMAT = "kargain-history-dump";
export const HISTORY_ARCHIVE_EXPORT_FORMAT_VERSION = 1;
export const HISTORY_ARCHIVE_DUMP_FORMAT_VERSION = 1;

export const HISTORY_ARCHIVE_DUMP_STORES: readonly HistoryArchiveDumpStore[] = [
  "kargain_svm_raw",
  "kargain_metadata",
];

/** How one column travels: SQL select expression in, JSON value out. */
export type ColumnCodec = "text" | "int" | "bigint" | "bytea" | "jsonb" | "timestamptz";

export type PublishedColumn = { name: string; codec: ColumnCodec };

export type PublishedTable = {
  store: HistoryArchiveDumpStore;
  table: string;
  columns: readonly PublishedColumn[];
  orderBy: readonly string[];
};

const c = (name: string, codec: ColumnCodec): PublishedColumn => ({ name, codec });

/** ADR 0023 §l: every published table and column. Nothing else is published. */
export const PUBLISHED_TABLES: readonly PublishedTable[] = [
  {
    store: "kargain_svm_raw",
    table: "structured_payload",
    columns: [
      c("id", "text"),
      c("namespace", "int"),
      c("slot", "bigint"),
      c("tx_index_in_block", "int"),
      c("log_index", "int"),
      c("tx_signature", "text"),
      c("emitting_program", "text"),
      c("discriminator", "bytea"),
      c("event_name", "text"),
      c("contract_name", "text"),
      c("payload_bytes", "bytea"),
      c("observed_at", "timestamptz"),
    ],
    orderBy: ["id"],
  },
  {
    store: "kargain_svm_raw",
    table: "ingest_refusal",
    columns: [
      c("id", "text"),
      c("namespace", "int"),
      c("refusal_kind", "text"),
      c("slot", "bigint"),
      c("tx_index_in_block", "int"),
      c("log_index", "int"),
      c("tx_signature", "text"),
      c("emitting_program", "text"),
      c("discriminator", "bytea"),
      c("detail", "jsonb"),
      c("observed_at", "timestamptz"),
    ],
    orderBy: ["id"],
  },
  {
    store: "kargain_svm_raw",
    table: "ingest_cursor",
    columns: [
      c("id", "text"),
      c("namespace", "int"),
      c("last_contiguous_slot", "bigint"),
      c("bootstrap_state", "text"),
      c("catchup_incident", "text"),
      c("updated_at", "timestamptz"),
    ],
    orderBy: ["id"],
  },
  {
    store: "kargain_metadata",
    table: "passport_document",
    columns: [
      c("namespace", "bigint"),
      c("uri", "text"),
      c("bytes", "bytea"),
      c("signature", "text"),
      c("owner", "text"),
      c("target", "text"),
      c("anchor", "text"),
      c("tags", "jsonb"),
      c("vin", "text"),
      c("make", "text"),
      c("model", "text"),
      c("year", "int"),
      c("fields", "jsonb"),
      c("cover_photo_uri", "text"),
      c("location_label", "text"),
    ],
    orderBy: ["namespace", "uri"],
  },
  {
    store: "kargain_metadata",
    table: "kar_pro_document",
    columns: [
      c("namespace", "bigint"),
      c("uri", "text"),
      c("bytes", "bytea"),
      c("signature", "text"),
      c("owner", "text"),
      c("target", "text"),
      c("anchor", "text"),
      c("tags", "jsonb"),
      c("slug", "text"),
      c("fields", "jsonb"),
    ],
    orderBy: ["namespace", "uri"],
  },
  {
    store: "kargain_metadata",
    table: "capture_pass",
    columns: [c("id", "int"), c("completed_at", "timestamptz")],
    orderBy: ["id"],
  },
];

/**
 * Retired tables: skipped by name, never read, never published, never
 * created by restore. `metadata_snapshot` has no reader (ADR 0020).
 */
export const RETIRED_TABLES: readonly { store: HistoryArchiveDumpStore; table: string }[] = [
  { store: "kargain_svm_raw", table: "metadata_snapshot" },
];

/** A row as it travels: column name → JSON value (string, number or null). */
export type DumpRow = Record<string, string | number | null>;

export function publishedTable(store: string, table: string): PublishedTable | undefined {
  return PUBLISHED_TABLES.find((t) => t.store === store && t.table === table);
}

export function isRetiredTable(store: string, table: string): boolean {
  return RETIRED_TABLES.some((t) => t.store === store && t.table === table);
}

function selectExpression(col: PublishedColumn): string {
  const name = `"${col.name}"`;
  switch (col.codec) {
    case "text":
    case "int":
      return name;
    case "bigint":
    case "jsonb":
      return `${name}::text AS ${name}`;
    case "bytea":
      return `encode(${name}, 'hex') AS ${name}`;
    case "timestamptz":
      return `to_char(${name} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${name}`;
  }
}

/** SELECT of one published table in the encoding of the stream. */
export function publishedTableSelect(spec: PublishedTable): string {
  return `SELECT ${spec.columns.map(selectExpression).join(", ")} FROM "${spec.store}"."${spec.table}" ORDER BY ${spec.orderBy.map((o) => `"${o}"`).join(", ")}`;
}

/** Catalog drift: unlisted tables or columns, and listed ones that are absent. */
export function catalogDefects(
  catalog: readonly { store: string; table: string; column: string }[],
): string[] {
  const defects: string[] = [];
  const seen = new Map<string, Set<string>>();
  for (const row of catalog) {
    if (isRetiredTable(row.store, row.table)) continue;
    const key = `${row.store}.${row.table}`;
    const spec = publishedTable(row.store, row.table);
    if (!spec) {
      if (!seen.has(key)) defects.push(`unlisted table ${key}`);
      seen.set(key, seen.get(key) ?? new Set());
      continue;
    }
    const columns = seen.get(key) ?? new Set<string>();
    seen.set(key, columns);
    columns.add(row.column);
    if (!spec.columns.some((col) => col.name === row.column)) {
      defects.push(`unlisted column ${key}.${row.column}`);
    }
  }
  for (const spec of PUBLISHED_TABLES) {
    const columns = seen.get(`${spec.store}.${spec.table}`);
    if (!columns) {
      defects.push(`missing table ${spec.store}.${spec.table}`);
      continue;
    }
    for (const col of spec.columns) {
      if (!columns.has(col.name)) {
        defects.push(`missing column ${spec.store}.${spec.table}.${col.name}`);
      }
    }
  }
  return defects;
}

const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"']+/i;

/** `ingest_refusal.detail` must not carry a URL (it would publish an endpoint). */
export function refusalDetailHasUrl(detailJson: string): boolean {
  return URL_RE.test(detailJson);
}

/** Incremental writer of one digest-trailed NDJSON stream. */
export class DigestedNdjsonWriter {
  private readonly hash = createHash("sha256");
  private readonly sink: (chunk: string) => void;
  private rows = 0;

  constructor(sink: (chunk: string) => void) {
    this.sink = sink;
  }

  line(record: Record<string, unknown>): void {
    const text = `${JSON.stringify(record)}\n`;
    this.hash.update(text, "utf8");
    this.sink(text);
    this.rows += 1;
  }

  finish(): { rows: number; sha256: string } {
    const sha256 = this.hash.digest("hex");
    const trailer = { kind: "trailer", rows: this.rows, sha256 };
    this.sink(`${JSON.stringify(trailer)}\n`);
    return { rows: this.rows, sha256 };
  }
}

export class DumpRefusedError extends Error {
  constructor(detail: string) {
    super(`history archive dump refused: ${detail}`);
    this.name = "DumpRefusedError";
  }
}

/** Split a digest-trailed stream and check its trailer. Returns the records before it. */
export function readDigestedNdjson(bytes: Uint8Array): Record<string, unknown>[] {
  const buf = Buffer.from(bytes);
  if (buf.length === 0 || buf[buf.length - 1] !== 0x0a) {
    throw new DumpRefusedError("stream does not end with a complete trailer line");
  }
  const lastStart = buf.lastIndexOf(0x0a, buf.length - 2) + 1;
  const body = buf.subarray(0, lastStart);
  let trailer: unknown;
  try {
    trailer = JSON.parse(buf.subarray(lastStart).toString("utf8"));
  } catch {
    throw new DumpRefusedError("trailer is not JSON");
  }
  const t = trailer as { kind?: unknown; rows?: unknown; sha256?: unknown };
  if (t.kind !== "trailer" || typeof t.rows !== "number" || typeof t.sha256 !== "string") {
    throw new DumpRefusedError("stream has no trailer");
  }
  const digest = createHash("sha256").update(body).digest("hex");
  if (digest !== t.sha256) {
    throw new DumpRefusedError(`stream digest ${digest} differs from its trailer ${t.sha256}`);
  }
  const lines = body.toString("utf8").split("\n");
  lines.pop();
  if (lines.length !== t.rows) {
    throw new DumpRefusedError(`stream holds ${lines.length} lines, trailer says ${t.rows}`);
  }
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

export type CacheBlock = { chainId: number; number: number; hash: string };
export type CacheLog = {
  chainId: number;
  blockNumber: number;
  logIndex: number;
  blockHash: string;
  transactionHash: string;
  address: string;
  topics: string[];
  data: string;
};

export type StoreTables = Map<string, DumpRow[]>;

export type ExportContents = {
  stores: Map<HistoryArchiveDumpStore, StoreTables>;
  cacheBlocks: CacheBlock[];
  cacheLogs: CacheLog[];
};

function emptyStores(): Map<HistoryArchiveDumpStore, StoreTables> {
  const stores = new Map<HistoryArchiveDumpStore, StoreTables>();
  for (const store of HISTORY_ARCHIVE_DUMP_STORES) {
    const tables: StoreTables = new Map();
    for (const spec of PUBLISHED_TABLES) {
      if (spec.store === store) tables.set(spec.table, []);
    }
    stores.set(store, tables);
  }
  return stores;
}

function checkRow(spec: PublishedTable, row: unknown): DumpRow {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new DumpRefusedError(`${spec.store}.${spec.table} row is not an object`);
  }
  const obj = row as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (
    keys.length !== spec.columns.length ||
    !spec.columns.every((col, i) => keys[i] === col.name)
  ) {
    throw new DumpRefusedError(`${spec.store}.${spec.table} row columns differ from ADR 0023 §l`);
  }
  for (const col of spec.columns) {
    const v = obj[col.name];
    const ok =
      v === null ||
      (col.codec === "int" ? typeof v === "number" && Number.isInteger(v) : typeof v === "string");
    if (!ok) {
      throw new DumpRefusedError(`${spec.store}.${spec.table}.${col.name} has a malformed value`);
    }
  }
  return obj as DumpRow;
}

/** Parse an export stream; refuses any record outside the published set. */
export function parseExport(bytes: Uint8Array): ExportContents {
  const records = readDigestedNdjson(bytes);
  const header = records.shift();
  if (
    header?.kind !== "header" ||
    header.format !== HISTORY_ARCHIVE_EXPORT_FORMAT ||
    header.formatVersion !== HISTORY_ARCHIVE_EXPORT_FORMAT_VERSION
  ) {
    throw new DumpRefusedError("export header is missing or of another format version");
  }
  const out: ExportContents = { stores: emptyStores(), cacheBlocks: [], cacheLogs: [] };
  for (const record of records) {
    if (record.kind === "row") {
      const spec = publishedTable(String(record.store), String(record.table));
      if (!spec) throw new DumpRefusedError(`export row of unlisted table ${String(record.store)}.${String(record.table)}`);
      out.stores.get(spec.store)!.get(spec.table)!.push(checkRow(spec, record.row));
    } else if (record.kind === "cache_block") {
      out.cacheBlocks.push(record.block as CacheBlock);
    } else if (record.kind === "cache_log") {
      out.cacheLogs.push(record.log as CacheLog);
    } else {
      throw new DumpRefusedError(`export record of unknown kind ${String(record.kind)}`);
    }
  }
  return out;
}

/** Build the dump asset of one store from export contents. Deterministic. */
export function buildDump(contents: ExportContents, store: HistoryArchiveDumpStore): Buffer {
  const chunks: string[] = [];
  const writer = new DigestedNdjsonWriter((chunk) => chunks.push(chunk));
  writer.line({
    kind: "header",
    format: HISTORY_ARCHIVE_DUMP_FORMAT,
    formatVersion: HISTORY_ARCHIVE_DUMP_FORMAT_VERSION,
    store,
  });
  for (const [table, rows] of contents.stores.get(store)!) {
    for (const row of rows) writer.line({ kind: "row", table, row });
  }
  writer.finish();
  return Buffer.from(chunks.join(""), "utf8");
}

/** Parse one store dump; refuses another store, format version, or column set. */
export function parseDump(bytes: Uint8Array, store: HistoryArchiveDumpStore): StoreTables {
  const records = readDigestedNdjson(bytes);
  const header = records.shift();
  if (
    header?.kind !== "header" ||
    header.format !== HISTORY_ARCHIVE_DUMP_FORMAT ||
    header.formatVersion !== HISTORY_ARCHIVE_DUMP_FORMAT_VERSION ||
    header.store !== store
  ) {
    throw new DumpRefusedError(`dump header is not a ${store} dump of format version ${HISTORY_ARCHIVE_DUMP_FORMAT_VERSION}`);
  }
  const tables = emptyStores().get(store)!;
  for (const record of records) {
    const spec = record.kind === "row" ? publishedTable(store, String(record.table)) : undefined;
    if (!spec) throw new DumpRefusedError(`dump record outside the ${store} tables`);
    tables.get(spec.table)!.push(checkRow(spec, record.row));
  }
  return tables;
}
