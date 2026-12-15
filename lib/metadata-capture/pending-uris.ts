/**
 * Pending URI discovery: Ponder writer schemas (ADR 0016 owned names) and the
 * SVM projection, anti-joined against stored documents (ADR 0020 §c).
 * Each URI carries the indexed time it became current (ADR 0020 amendment).
 */

import type pg from "pg";

import { summarizePendingCaptureHealth } from "@/lib/metadata-capture/pending-capture-health";
import { AR_ID_RE, type PendingUri } from "@/lib/metadata-capture/pending-uri";
import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema-name";

/** ADR 0016 owned writer schema names — never invent a schema. */
const OWNED_SCHEMA_RE = /^(?:kargain|k_[0-9a-f]{40})$/;

export async function listOwnedPonderSchemas(
  client: pg.Pool | pg.PoolClient,
): Promise<string[]> {
  const res = await client.query<{ nspname: string }>(
    `SELECT nspname FROM pg_namespace
     WHERE nspname = 'kargain' OR nspname ~ '^k_[0-9a-f]{40}$'
     ORDER BY nspname`,
  );
  return res.rows
    .map((r) => r.nspname)
    .filter((name) => OWNED_SCHEMA_RE.test(name));
}

async function schemaHasRelation(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  table: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = $1 AND table_name = $2
     LIMIT 1`,
    [schema, table],
  );
  return (res.rowCount ?? 0) > 0;
}

async function schemaHasColumn(
  client: pg.Pool | pg.PoolClient,
  schema: string,
  table: string,
  column: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
     LIMIT 1`,
    [schema, table, column],
  );
  return (res.rowCount ?? 0) > 0;
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

/** Indexed seconds → number, or null when absent / zero / unparseable. */
function becameCurrentAtSec(raw: string | null | undefined): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.trunc(n);
}

async function listPassportUrisFromSchema(
  client: pg.Pool | pg.PoolClient,
  schema: string,
): Promise<PendingUri[]> {
  if (!(await schemaHasRelation(client, schema, "passport"))) return [];
  const q = `
    SELECT p.chain_id::bigint AS namespace,
           p.token_uri AS uri,
           p.last_metadata_change_at::text AS became_current_at
    FROM ${quoteIdent(schema)}.passport p
    WHERE p.token_uri <> ''
      AND NOT EXISTS (
        SELECT 1 FROM ${METADATA_SCHEMA}.passport_document d
        WHERE d.namespace = p.chain_id AND d.uri = p.token_uri
      )
  `;
  const res = await client.query<{
    namespace: string;
    uri: string;
    became_current_at: string | null;
  }>(q);
  return res.rows.map((r) => ({
    kind: "passport" as const,
    namespace: Number(r.namespace),
    uri: r.uri,
    becameCurrentAtSec: becameCurrentAtSec(r.became_current_at),
  }));
}

async function listVerifierUrisFromSchema(
  client: pg.Pool | pg.PoolClient,
  schema: string,
): Promise<PendingUri[]> {
  if (!(await schemaHasRelation(client, schema, "verifier"))) return [];
  // Per-schema column probe (ADR 0021 §d): schemas without the column yield
  // unaged verifier URIs and must not error during an identity switch.
  const hasTime = await schemaHasColumn(
    client,
    schema,
    "verifier",
    "last_metadata_change_at",
  );
  const timeSelect = hasTime
    ? "v.last_metadata_change_at::text AS became_current_at"
    : "NULL::text AS became_current_at";
  const q = `
    SELECT v.chain_id::bigint AS namespace, v.metadata_uri AS uri, ${timeSelect}
    FROM ${quoteIdent(schema)}.verifier v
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
  return res.rows.map((r) => ({
    kind: "kar_pro" as const,
    namespace: Number(r.namespace),
    uri: r.uri,
    becameCurrentAtSec: becameCurrentAtSec(r.became_current_at),
  }));
}

async function listSvmProjectionPassportUris(
  client: pg.Pool | pg.PoolClient,
): Promise<PendingUri[]> {
  if (!(await schemaHasRelation(client, "kargain_svm_projection", "passport"))) {
    return [];
  }
  const q = `
    SELECT p.chain_id::bigint AS namespace,
           p.token_uri AS uri,
           p.last_metadata_change_at::text AS became_current_at
    FROM kargain_svm_projection.passport p
    WHERE p.token_uri <> ''
      AND NOT EXISTS (
        SELECT 1 FROM ${METADATA_SCHEMA}.passport_document d
        WHERE d.namespace = p.chain_id AND d.uri = p.token_uri
      )
  `;
  const res = await client.query<{
    namespace: string;
    uri: string;
    became_current_at: string | null;
  }>(q);
  return res.rows.map((r) => ({
    kind: "passport" as const,
    namespace: Number(r.namespace),
    uri: r.uri,
    becameCurrentAtSec: becameCurrentAtSec(r.became_current_at),
  }));
}

/** Known time beats none; earliest known wins (ADR 0021 §d). */
function dedupePending(rows: PendingUri[]): PendingUri[] {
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
    if (a != null && b != null && b < a) {
      best.set(key, p);
    }
  }
  return [...best.values()];
}

/**
 * Current passport and verifier URIs with no stored document.
 * Only `ar://` + 43-char ids cause later gateway requests (ADR §c).
 */
export async function listPendingUris(
  client: pg.Pool | pg.PoolClient,
): Promise<PendingUri[]> {
  const schemas = await listOwnedPonderSchemas(client);
  const collected: PendingUri[] = [];
  for (const schema of schemas) {
    collected.push(...(await listPassportUrisFromSchema(client, schema)));
    collected.push(...(await listVerifierUrisFromSchema(client, schema)));
  }
  collected.push(...(await listSvmProjectionPassportUris(client)));
  return dedupePending(collected).filter((p) => AR_ID_RE.test(p.uri.trim()));
}

/** Count of URIs still without a document (served on /ready). */
export async function countPendingUris(
  client: pg.Pool | pg.PoolClient,
): Promise<number> {
  const pending = await listPendingUris(client);
  return pending.length;
}

/** Capture-health aggregates for `/metadata-status` (ADR 0020 amendment). */
export async function loadPendingCaptureHealth(
  client: pg.Pool | pg.PoolClient,
  nowMs: number = Date.now(),
): Promise<ReturnType<typeof summarizePendingCaptureHealth>> {
  const pending = await listPendingUris(client);
  return summarizePendingCaptureHealth(pending, nowMs);
}
