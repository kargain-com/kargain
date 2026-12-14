/**
 * Planted ADR 0021 reader / capture-health defects.
 */

import type pg from "pg";

import type { PendingUri } from "@/lib/metadata-capture/pending-uri";
import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema-name";

import {
  NEW_SCHEMA,
  NEW_SCHEMA_B,
  NS,
  OLD_SCHEMA,
  URI_A,
  URI_PASSPORT,
  type ReaderCheck,
  type UriBecameReaderPort,
} from "./metadata-capture-uri-became-port.ts";
import {
  dedupePendingEarliest,
  referenceListPendingUris,
  referenceSummarizeHealth,
  referenceUriBecameReader,
} from "./metadata-capture-uri-became-reference.ts";
import {
  seedMergeWorld,
  seedNewOnlyVerifier,
  seedOldOnlyVerifier,
} from "./metadata-capture-uri-became-world.ts";

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

/** Plant: always SELECT last_metadata_change_at on verifier (errors on old shape). */
async function plantListNamesColumn(
  client: pg.Pool | pg.PoolClient,
): Promise<PendingUri[]> {
  const schemas = await client.query<{ nspname: string }>(
    `SELECT nspname FROM pg_namespace
     WHERE nspname = 'kargain' OR nspname ~ '^k_[0-9a-f]{40}$'
     ORDER BY nspname`,
  );
  const out: PendingUri[] = [];
  for (const { nspname } of schemas.rows) {
    const q = `
      SELECT v.chain_id::bigint AS namespace, v.metadata_uri AS uri,
             v.last_metadata_change_at::text AS became_current_at
      FROM ${quoteIdent(nspname)}.verifier v
      WHERE v.metadata_uri <> ''
        AND NOT EXISTS (
          SELECT 1 FROM ${METADATA_SCHEMA}.kar_pro_document d
          WHERE d.namespace = v.chain_id AND d.uri = v.metadata_uri
        )
    `;
    const res = await client.query<{
      namespace: string;
      uri: string;
      became_current_at: string | null;
    }>(q);
    for (const r of res.rows) {
      out.push({
        kind: "kar_pro",
        namespace: Number(r.namespace),
        uri: r.uri,
        becameCurrentAtSec:
          r.became_current_at == null || Number(r.became_current_at) <= 0
            ? null
            : Number(r.became_current_at),
      });
    }
  }
  return out;
}

function firstWins(rows: PendingUri[]): PendingUri[] {
  const seen = new Set<string>();
  const out: PendingUri[] = [];
  for (const p of rows) {
    const key = `${p.kind}:${p.namespace}:${p.uri}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function latestWins(rows: PendingUri[]): PendingUri[] {
  const best = new Map<string, PendingUri>();
  for (const p of rows) {
    const key = `${p.kind}:${p.namespace}:${p.uri}`;
    const prev = best.get(key);
    if (prev == null) {
      best.set(key, p);
      continue;
    }
    const a = prev.becameCurrentAtSec;
    const b = p.becameCurrentAtSec;
    if (a == null && b != null) {
      best.set(key, p);
      continue;
    }
    if (a != null && b == null) continue;
    if (a != null && b != null && b > a) best.set(key, p);
  }
  return [...best.values()];
}

/** Missing time overrides known (first-wins when null arrives first). */
function missingOverridesKnown(rows: PendingUri[]): PendingUri[] {
  // Prefer null over known when both present (broken).
  const best = new Map<string, PendingUri>();
  for (const p of rows) {
    const key = `${p.kind}:${p.namespace}:${p.uri}`;
    const prev = best.get(key);
    if (prev == null) {
      best.set(key, p);
      continue;
    }
    if (p.becameCurrentAtSec == null) best.set(key, p);
  }
  return [...best.values()];
}

export type PlantedReaderDefect = {
  key: string;
  doc: string;
  port: UriBecameReaderPort;
  prepare: (client: pg.Pool | pg.PoolClient) => Promise<void>;
  violates: (
    port: UriBecameReaderPort,
    client: pg.Pool | pg.PoolClient,
  ) => Promise<boolean>;
};

async function pendingByUri(
  port: UriBecameReaderPort,
  client: pg.Pool | pg.PoolClient,
  uri: string,
): Promise<PendingUri | undefined> {
  const list = await port.listPendingUris(client);
  return list.find((p) => p.uri === uri);
}

export const NAMED_READER_CHECKS: ReaderCheck[] = [
  {
    key: "reader_names_column_without_it",
    doc: "the reader names the column on a schema without it",
    violates: async (port, client) => {
      await seedOldOnlyVerifier(client);
      try {
        await port.listPendingUris(client);
        return false;
      } catch {
        return true;
      }
    },
  },
  {
    key: "first_row_wins_merge",
    doc: "the first row wins a merge",
    violates: async (port, client) => {
      await seedMergeWorld(client);
      const row = await pendingByUri(port, client, URI_PASSPORT);
      // Correct: earliest known = 100. First-wins depends on schema order
      // (k_… before kargain_svm); if first is 300, or not 100, it violates.
      return row?.becameCurrentAtSec !== 100;
    },
  },
  {
    key: "missing_time_overrides_known",
    doc: "a missing time overrides a known one",
    violates: async (port, client) => {
      await seedMergeWorld(client);
      const row = await pendingByUri(port, client, URI_A);
      // Correct: known 200 beats none. Violate if null (missing won).
      return row?.becameCurrentAtSec == null;
    },
  },
  {
    key: "latest_known_time_wins_merge",
    doc: "the latest known time wins a merge",
    violates: async (port, client) => {
      await seedMergeWorld(client);
      const row = await pendingByUri(port, client, URI_PASSPORT);
      // Correct is earliest (100). Latest-wins (300) violates the ADR rule
      // when checking the port equals earliest — detect latest by === 300.
      // The named plant uses latestWins; violate check for "is not earliest".
      return row?.becameCurrentAtSec !== 100;
    },
  },
  {
    key: "kar_pro_refused_by_aging",
    doc: "kar_pro refused by aging",
    violates: async (port, client) => {
      await seedNewOnlyVerifier(client, 100n);
      const pending = await port.listPendingUris(client);
      const health = port.summarizeHealth(pending, Date.now());
      // Correct: timed kar_pro is aged (unagedPendingCount 0). Refuse → unaged.
      return health.unagedPendingCount > 0;
    },
  },
];

export const PLANTED_READER_DEFECTS: PlantedReaderDefect[] = [
  {
    key: "reader_names_column_without_it",
    doc: "the reader names the column on a schema without it",
    prepare: seedOldOnlyVerifier,
    port: {
      listPendingUris: plantListNamesColumn,
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      try {
        await port.listPendingUris(client);
        return false;
      } catch {
        return true;
      }
    },
  },
  {
    key: "first_row_wins_merge",
    doc: "the first row wins a merge",
    prepare: seedMergeWorld,
    port: {
      listPendingUris: async (client) => {
        // Collect without ADR dedupe, then first-wins (product shape).
        const raw = await collectRaw(client);
        return firstWins(raw).filter((p) => p.uri.startsWith("ar://"));
      },
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      const row = await pendingByUri(port, client, URI_PASSPORT);
      return row?.becameCurrentAtSec !== 100;
    },
  },
  {
    key: "missing_time_overrides_known",
    doc: "a missing time overrides a known one",
    prepare: seedMergeWorld,
    port: {
      listPendingUris: async (client) => {
        const raw = await collectRaw(client);
        return missingOverridesKnown(raw).filter((p) =>
          p.uri.startsWith("ar://"),
        );
      },
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      const row = await pendingByUri(port, client, URI_A);
      return row?.becameCurrentAtSec == null;
    },
  },
  {
    key: "latest_known_time_wins_merge",
    doc: "the latest known time wins a merge",
    prepare: seedMergeWorld,
    port: {
      listPendingUris: async (client) => {
        const raw = await collectRaw(client);
        return latestWins(raw).filter((p) => p.uri.startsWith("ar://"));
      },
      summarizeHealth: referenceSummarizeHealth,
    },
    violates: async (port, client) => {
      const row = await pendingByUri(port, client, URI_PASSPORT);
      return row?.becameCurrentAtSec === 300;
    },
  },
  {
    key: "kar_pro_refused_by_aging",
    doc: "kar_pro refused by aging",
    prepare: (client) => seedNewOnlyVerifier(client, 100n),
    port: {
      listPendingUris: referenceListPendingUris,
      summarizeHealth: (pending, nowMs) => {
        // Product-shaped refusal.
        const forced = pending.map((p) =>
          p.kind === "kar_pro"
            ? { ...p, becameCurrentAtSec: null as number | null }
            : p,
        );
        return referenceSummarizeHealth(forced, nowMs);
      },
    },
    violates: async (port, client) => {
      const pending = await port.listPendingUris(client);
      const health = port.summarizeHealth(pending, Date.now());
      return health.unagedPendingCount > 0;
    },
  },
];

/** Collect raw pending rows from all sources without dedupe (reference SQL). */
async function collectRaw(
  client: pg.Pool | pg.PoolClient,
): Promise<PendingUri[]> {
  // Use reference list before dedupe by re-querying through a first-wins path:
  // pull from reference internals via ordered schemas then SVM.
  const listed = await referenceListPendingUris(client);
  // reference already dedupes — rebuild by reading SQL again without dedupe.
  const schemas = [NEW_SCHEMA, NEW_SCHEMA_B, OLD_SCHEMA];
  const out: PendingUri[] = [];
  for (const schema of schemas) {
    const has = await client.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'passport' LIMIT 1`,
      [schema],
    );
    if ((has.rowCount ?? 0) > 0) {
      const passports = await client.query<{
        namespace: string;
        uri: string;
        became_current_at: string;
      }>(
        `SELECT chain_id::text AS namespace, token_uri AS uri,
                last_metadata_change_at::text AS became_current_at
         FROM ${quoteIdent(schema)}.passport WHERE token_uri <> ''`,
      );
      for (const r of passports.rows) {
        const n = Number(r.became_current_at);
        out.push({
          kind: "passport",
          namespace: Number(r.namespace),
          uri: r.uri,
          becameCurrentAtSec: n > 0 ? n : null,
        });
      }
    }
    const hasV = await client.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'verifier' LIMIT 1`,
      [schema],
    );
    if ((hasV.rowCount ?? 0) > 0) {
      const hasCol = await client.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'verifier'
           AND column_name = 'last_metadata_change_at' LIMIT 1`,
        [schema],
      );
      const timeSel =
        (hasCol.rowCount ?? 0) > 0
          ? "last_metadata_change_at::text"
          : "NULL::text";
      const verifiers = await client.query<{
        namespace: string;
        uri: string;
        became_current_at: string | null;
      }>(
        `SELECT chain_id::text AS namespace, metadata_uri AS uri,
                ${timeSel} AS became_current_at
         FROM ${quoteIdent(schema)}.verifier WHERE metadata_uri <> ''`,
      );
      for (const r of verifiers.rows) {
        const n = r.became_current_at == null ? 0 : Number(r.became_current_at);
        out.push({
          kind: "kar_pro",
          namespace: Number(r.namespace),
          uri: r.uri,
          becameCurrentAtSec: n > 0 ? n : null,
        });
      }
    }
  }
  const svm = await client.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'kargain_svm_projection' AND table_name = 'passport'
     LIMIT 1`,
  );
  if ((svm.rowCount ?? 0) > 0) {
    const rows = await client.query<{
      namespace: string;
      uri: string;
      became_current_at: string;
    }>(
      `SELECT chain_id::text AS namespace, token_uri AS uri,
              last_metadata_change_at::text AS became_current_at
       FROM kargain_svm_projection.passport WHERE token_uri <> ''`,
    );
    for (const r of rows.rows) {
      const n = Number(r.became_current_at);
      out.push({
        kind: "passport",
        namespace: Number(r.namespace),
        uri: r.uri,
        becameCurrentAtSec: n > 0 ? n : null,
      });
    }
  }
  void listed;
  void NS;
  return out;
}

/**
 * ADR-changing reader checks expected red on today's product.
 * Implementation PR (#131) flips these to green.
 */
export const PRODUCT_READER_RED_KEYS = [
  "first_row_wins_merge",
  "missing_time_overrides_known",
  "latest_known_time_wins_merge",
  "kar_pro_refused_by_aging",
] as const;

void dedupePendingEarliest;
void referenceUriBecameReader;
void seedOldOnlyVerifier;
void OLD_SCHEMA;
