/**
 * Reference pending-URI reader for ADR 0021 §d (test code only).
 * Per-schema column probe; known time beats none; earliest known wins;
 * kar_pro ages when a time is present.
 */

import type pg from "pg";

import {
  summarizePendingCaptureHealth,
  type PendingCaptureHealth,
} from "@/lib/metadata-capture/pending-capture-health";
import { AR_ID_RE, type PendingUri } from "@/lib/metadata-capture/pending-uri";
import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema-name";
import {
  storageNamespaceRow,
  storageServiceRow,
} from "@/lib/storage/storage-service-rows";

import type { UriBecameReaderPort } from "./metadata-capture-uri-became-port.ts";

const OWNED_SCHEMA_RE = /^(?:kargain|k_[0-9a-f]{40})$/;

async function listOwnedSchemas(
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

function becameCurrentAtSec(raw: string | null | undefined): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.trunc(n);
}

async function listPassportUris(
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

async function listVerifierUris(
  client: pg.Pool | pg.PoolClient,
  schema: string,
): Promise<PendingUri[]> {
  if (!(await schemaHasRelation(client, schema, "verifier"))) return [];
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

async function listSvmPassportUris(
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

/** Known time beats none; earliest known wins. */
export function dedupePendingEarliest(
  rows: PendingUri[],
): PendingUri[] {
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

export async function referenceListPendingUris(
  client: pg.Pool | pg.PoolClient,
): Promise<PendingUri[]> {
  const schemas = await listOwnedSchemas(client);
  const collected: PendingUri[] = [];
  for (const schema of schemas) {
    collected.push(...(await listPassportUris(client, schema)));
    collected.push(...(await listVerifierUris(client, schema)));
  }
  collected.push(...(await listSvmPassportUris(client)));
  return dedupePendingEarliest(collected).filter((p) =>
    AR_ID_RE.test(p.uri.trim()),
  );
}

/**
 * Capture health that ages kar_pro when a time is present (ADR 0021 §d —
 * delete the kind refusal). Same recoverable / lost / unaged rule as
 * product summarizePendingCaptureHealth, without the kar_pro refusal.
 * Independent of product canAge so a product defect cannot green the stand.
 */
export function referenceCanAge(p: PendingUri): boolean {
  if (p.becameCurrentAtSec == null) return false;
  return storageNamespaceRow(p.namespace) != null;
}

/** Age outcome against an explicit storage service row (harness rule checks). */
export type AgeOutcome = "unaged" | "recoverable" | "lost";

export function referenceAgeAgainstService(
  p: PendingUri,
  nowMs: number,
  row: { dataRetention: "permanent" | "ephemeral"; retentionMs: number | null },
): AgeOutcome {
  if (p.becameCurrentAtSec == null) return "unaged";
  if (row.dataRetention === "permanent" || row.retentionMs == null) {
    return "recoverable";
  }
  const ageMs = nowMs - p.becameCurrentAtSec * 1000;
  if (ageMs >= row.retentionMs) return "lost";
  return "recoverable";
}

export function referenceSummarizeHealth(
  pending: readonly PendingUri[],
  nowMs: number,
): PendingCaptureHealth {
  let lostPastRetentionCount = 0;
  let unagedPendingCount = 0;
  let oldestSec: number | null = null;

  for (const p of pending) {
    if (!referenceCanAge(p)) {
      unagedPendingCount += 1;
      continue;
    }
    const ns = storageNamespaceRow(p.namespace);
    const became = p.becameCurrentAtSec;
    if (ns == null || became == null) {
      unagedPendingCount += 1;
      continue;
    }
    const row = storageServiceRow(ns.serviceId);

    if (row.dataRetention === "permanent" || row.retentionMs == null) {
      if (oldestSec == null || became < oldestSec) oldestSec = became;
      continue;
    }

    const ageMs = nowMs - became * 1000;
    if (ageMs >= row.retentionMs) {
      lostPastRetentionCount += 1;
      continue;
    }
    if (oldestSec == null || became < oldestSec) oldestSec = became;
  }

  return {
    pendingUriCount: pending.length,
    oldestRecoverablePendingAt:
      oldestSec == null ? null : new Date(oldestSec * 1000).toISOString(),
    lostPastRetentionCount,
    unagedPendingCount,
  };
}

void summarizePendingCaptureHealth;

export const referenceUriBecameReader: UriBecameReaderPort = {
  listPendingUris: referenceListPendingUris,
  summarizeHealth: referenceSummarizeHealth,
};
