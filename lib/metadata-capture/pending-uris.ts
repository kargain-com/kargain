/**
 * Pending URI discovery: the live Ponder writer schema (ADR 0016 current) and
 * the SVM projection, anti-joined against stored documents (ADR 0020 §c).
 */

import type pg from "pg";

import { readCurrentPonderWriterSchema } from "@/lib/metadata-capture/current-ponder-schema";
import { AR_ID_RE, type PendingUri } from "@/lib/metadata-capture/port";
import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema";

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

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

async function listPassportUrisFromSchema(
  client: pg.Pool | pg.PoolClient,
  schema: string,
): Promise<PendingUri[]> {
  if (!(await schemaHasRelation(client, schema, "passport"))) return [];
  const q = `
    SELECT p.chain_id::bigint AS namespace, p.token_uri AS uri
    FROM ${quoteIdent(schema)}.passport p
    WHERE p.token_uri <> ''
      AND NOT EXISTS (
        SELECT 1 FROM ${METADATA_SCHEMA}.passport_document d
        WHERE d.namespace = p.chain_id AND d.uri = p.token_uri
      )
  `;
  const res = await client.query<{ namespace: string; uri: string }>(q);
  return res.rows.map((r) => ({
    kind: "passport" as const,
    namespace: Number(r.namespace),
    uri: r.uri,
  }));
}

async function listVerifierUrisFromSchema(
  client: pg.Pool | pg.PoolClient,
  schema: string,
): Promise<PendingUri[]> {
  if (!(await schemaHasRelation(client, schema, "verifier"))) return [];
  const q = `
    SELECT v.chain_id::bigint AS namespace, v.metadata_uri AS uri
    FROM ${quoteIdent(schema)}.verifier v
    WHERE v.metadata_uri <> ''
      AND NOT EXISTS (
        SELECT 1 FROM ${METADATA_SCHEMA}.kar_pro_document d
        WHERE d.namespace = v.chain_id AND d.uri = v.metadata_uri
      )
  `;
  const res = await client.query<{ namespace: string; uri: string }>(q);
  return res.rows.map((r) => ({
    kind: "kar_pro" as const,
    namespace: Number(r.namespace),
    uri: r.uri,
  }));
}

async function listSvmProjectionPassportUris(
  client: pg.Pool | pg.PoolClient,
): Promise<PendingUri[]> {
  if (!(await schemaHasRelation(client, "kargain_svm_projection", "passport"))) {
    return [];
  }
  const q = `
    SELECT p.chain_id::bigint AS namespace, p.token_uri AS uri
    FROM kargain_svm_projection.passport p
    WHERE p.token_uri <> ''
      AND NOT EXISTS (
        SELECT 1 FROM ${METADATA_SCHEMA}.passport_document d
        WHERE d.namespace = p.chain_id AND d.uri = p.token_uri
      )
  `;
  const res = await client.query<{ namespace: string; uri: string }>(q);
  return res.rows.map((r) => ({
    kind: "passport" as const,
    namespace: Number(r.namespace),
    uri: r.uri,
  }));
}

function dedupePending(rows: PendingUri[]): PendingUri[] {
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

/**
 * Current passport and verifier URIs with no stored document.
 * Ponder source is the live writer schema only (ADR 0016 current).
 */
export async function listPendingUris(
  client: pg.Pool | pg.PoolClient,
): Promise<PendingUri[]> {
  const collected: PendingUri[] = [];
  const current = readCurrentPonderWriterSchema();
  if (current != null) {
    collected.push(
      ...(await listPassportUrisFromSchema(client, current.schema)),
    );
    collected.push(
      ...(await listVerifierUrisFromSchema(client, current.schema)),
    );
  }
  collected.push(...(await listSvmProjectionPassportUris(client)));
  return dedupePending(collected).filter((p) => AR_ID_RE.test(p.uri.trim()));
}

export async function countPendingUris(
  client: pg.Pool | pg.PoolClient,
): Promise<number> {
  const pending = await listPendingUris(client);
  return pending.length;
}
