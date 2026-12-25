/**
 * Snapshot read of a history archive export (ADR 0023 §g, §l). Read-only.
 * One `REPEATABLE READ READ ONLY` snapshot of the published columns of
 * `kargain_svm_raw` and `kargain_metadata`, plus the block numbers, block
 * hashes, and logs of `ponder_rpc_cache_1` for the seed check, written as one
 * stream that ends with its own digest. Fails when the catalog holds
 * a table or column ADR 0023 §l does not list, or when an
 * `ingest_refusal.detail` contains a URL. Retired tables are skipped by name.
 */
import type pg from "pg";

import {
  catalogDefects,
  DigestedNdjsonWriter,
  HISTORY_ARCHIVE_DUMP_STORES,
  HISTORY_ARCHIVE_EXPORT_FORMAT,
  HISTORY_ARCHIVE_EXPORT_FORMAT_VERSION,
  PUBLISHED_TABLES,
  publishedTableSelect,
  refusalDetailHasUrl,
  RETIRED_TABLES,
} from "./dump-format.ts";

export class ExportRefusedError extends Error {
  constructor(detail: string) {
    super(`history archive export refused: ${detail}`);
    this.name = "ExportRefusedError";
  }
}

type Queryable = Pick<pg.PoolClient, "query">;

async function readCatalog(
  client: Queryable,
): Promise<{ store: string; table: string; column: string }[]> {
  const res = await client.query<{ store: string; table: string; column: string }>(
    `SELECT c.table_schema AS store, c.table_name AS "table", c.column_name AS "column"
       FROM information_schema.columns c
      WHERE c.table_schema = ANY($1)
      ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
    [HISTORY_ARCHIVE_DUMP_STORES],
  );
  const tables = await client.query<{ store: string; table: string }>(
    `SELECT table_schema AS store, table_name AS "table"
       FROM information_schema.tables
      WHERE table_schema = ANY($1)`,
    [HISTORY_ARCHIVE_DUMP_STORES],
  );
  const withColumns = new Set(res.rows.map((r) => `${r.store}.${r.table}`));
  const out = [...res.rows];
  for (const t of tables.rows) {
    if (!withColumns.has(`${t.store}.${t.table}`)) {
      out.push({ store: t.store, table: t.table, column: "" });
    }
  }
  return out;
}

/**
 * Write the export of one consistent snapshot to `sink`. The caller owns the
 * client; this function opens and ends its own read-only transaction.
 */
export async function exportHistory(
  client: Queryable,
  sink: (chunk: string) => void,
  warn: (line: string) => void,
): Promise<{ rows: number; sha256: string }> {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const catalog = await readCatalog(client);
    for (const retired of RETIRED_TABLES) {
      if (catalog.some((r) => r.store === retired.store && r.table === retired.table)) {
        warn(`skipped retired table ${retired.store}.${retired.table} (ADR 0020): not read, not published`);
      }
    }
    const defects = catalogDefects(catalog);
    if (defects.length > 0) throw new ExportRefusedError(defects.join("; "));

    const cache = await client.query<{ ok: boolean }>(
      `SELECT to_regclass('ponder_rpc_cache_1.blocks') IS NOT NULL
          AND to_regclass('ponder_rpc_cache_1.logs') IS NOT NULL AS ok`,
    );
    if (!cache.rows[0]?.ok) {
      throw new ExportRefusedError("ponder_rpc_cache_1.blocks or .logs is absent");
    }

    const writer = new DigestedNdjsonWriter(sink);
    writer.line({
      kind: "header",
      format: HISTORY_ARCHIVE_EXPORT_FORMAT,
      formatVersion: HISTORY_ARCHIVE_EXPORT_FORMAT_VERSION,
    });
    for (const spec of PUBLISHED_TABLES) {
      const res = await client.query<Record<string, string | number | null>>(
        publishedTableSelect(spec),
      );
      for (const row of res.rows) {
        if (
          spec.table === "ingest_refusal" &&
          typeof row.detail === "string" &&
          refusalDetailHasUrl(row.detail)
        ) {
          throw new ExportRefusedError(`ingest_refusal ${String(row.id)} detail contains a URL`);
        }
        writer.line({ kind: "row", store: spec.store, table: spec.table, row });
      }
    }
    const blocks = await client.query<{ chain_id: string; number: string; hash: string }>(
      `SELECT chain_id::text, number::text, hash
         FROM ponder_rpc_cache_1.blocks ORDER BY chain_id, number`,
    );
    for (const b of blocks.rows) {
      writer.line({
        kind: "cache_block",
        block: { chainId: Number(b.chain_id), number: Number(b.number), hash: b.hash },
      });
    }
    const logs = await client.query<{
      chain_id: string;
      block_number: string;
      log_index: number;
      block_hash: string;
      transaction_hash: string;
      address: string;
      topic0: string | null;
      topic1: string | null;
      topic2: string | null;
      topic3: string | null;
      data: string;
    }>(
      `SELECT chain_id::text, block_number::text, log_index, block_hash, transaction_hash,
              address, topic0, topic1, topic2, topic3, data
         FROM ponder_rpc_cache_1.logs ORDER BY chain_id, block_number, log_index`,
    );
    for (const l of logs.rows) {
      writer.line({
        kind: "cache_log",
        log: {
          chainId: Number(l.chain_id),
          blockNumber: Number(l.block_number),
          logIndex: l.log_index,
          blockHash: l.block_hash,
          transactionHash: l.transaction_hash,
          address: l.address,
          topics: [l.topic0, l.topic1, l.topic2, l.topic3].filter(
            (t): t is string => t !== null,
          ),
          data: l.data,
        },
      });
    }
    const result = writer.finish();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}
