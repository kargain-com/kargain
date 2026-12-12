/**
 * Reference capture implementation (test code only). Passes every ADR 0020 §b/§c
 * check. Independent of lib/metadata-capture proof and GraphQL parse so a product
 * defect cannot green the stand.
 */

import type pg from "pg";

import type { CaptureWorld } from "@/lib/metadata-capture/world";
import { parseMetadataJson } from "@/lib/passport/parse-metadata-json";
import { storageNamespaceRow } from "@/lib/storage/storage-service-rows";

import type { SignatureHeader } from "../fixtures/ar-gateway-metadata/index.ts";
import {
  proveMetadataDocument,
  signatureIdMatches,
} from "./metadata-ans104-proof.ts";
import { parseStandSignatureHeader } from "./metadata-capture-header-parse.ts";
import {
  AR_ID_RE,
  arIdFromUri,
  type CapturePassResult,
  type MetadataCapturePort,
  type PendingUri,
} from "./metadata-capture-port.ts";
import { METADATA_SCHEMA } from "./metadata-capture-schema.ts";
import { recordedGraphqlRequestFor } from "./metadata-capture-sim.ts";

export class CaptureCrash extends Error {
  constructor(readonly mutationIndex: number) {
    super(`capture crash after mutation ${mutationIndex}`);
    this.name = "CaptureCrash";
  }
}

type AttemptState = {
  attempts: number;
  nextAtMs: number;
};

const BACKOFF_START_MS = 60_000;
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;

function nextBackoffMs(attemptsAfterFail: number): number {
  const ms = BACKOFF_START_MS * 2 ** Math.max(0, attemptsAfterFail - 1);
  return Math.min(ms, BACKOFF_MAX_MS);
}

const attemptByKey = new Map<string, AttemptState>();

export function resetCaptureAttempts(): void {
  attemptByKey.clear();
}

function attemptKey(p: PendingUri): string {
  return `${p.kind}:${p.namespace}:${p.uri}`;
}

function namespaceHasStorage(namespace: number): boolean {
  return storageNamespaceRow(namespace) != null;
}

type ProvenDoc = {
  bytes: Uint8Array;
  header: SignatureHeader;
};

type StandFetchResult =
  | { kind: "raw"; bytes: Uint8Array }
  | { kind: "header"; header: SignatureHeader }
  | { kind: "none"; reason: string };

async function standFetchHeader(
  world: CaptureWorld & { recorded?: import("./metadata-capture-sim.ts").RecordedFetchControl },
  gatewayBase: string,
  id: string,
): Promise<StandFetchResult> {
  const base = gatewayBase.replace(/\/$/, "");
  const url = `${base}/graphql`;
  const graphqlRequest = recordedGraphqlRequestFor(world, base, id);
  if (graphqlRequest == null) return { kind: "none", reason: "no_header" };
  try {
    const res = await world.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: graphqlRequest.query,
        variables: graphqlRequest.variables,
      }),
      signal: AbortSignal.timeout(world.timeoutMs),
      redirect: "manual",
    });
    if (!res.ok) return { kind: "none", reason: `status_${res.status}` };
    const json: unknown = await res.json();
    if (json == null || typeof json !== "object") {
      return { kind: "none", reason: "bad_json" };
    }
    const tx = (json as { data?: { transaction?: unknown } }).data?.transaction;
    const header = parseStandSignatureHeader(tx ?? null);
    if (header == null) return { kind: "none", reason: "no_header" };
    return { kind: "header", header };
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      return { kind: "none", reason: "timeout" };
    }
    return { kind: "none", reason: "fetch_error" };
  }
}

async function standFetchRaw(
  world: CaptureWorld,
  gatewayBase: string,
  id: string,
): Promise<StandFetchResult> {
  const base = gatewayBase.replace(/\/$/, "");
  const url = `${base}/raw/${id}`;
  try {
    const res = await world.fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(world.timeoutMs),
      redirect: "manual",
    });
    if (!res.ok) return { kind: "none", reason: `status_${res.status}` };
    const lengthHeader = res.headers.get("content-length");
    if (lengthHeader != null) {
      const length = Number(lengthHeader);
      if (Number.isFinite(length) && length > world.maxBytes) {
        return { kind: "none", reason: "oversized" };
      }
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > world.maxBytes) {
      return { kind: "none", reason: "oversized" };
    }
    return { kind: "raw", bytes: buf };
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      return { kind: "none", reason: "timeout" };
    }
    return { kind: "none", reason: "fetch_error" };
  }
}

/**
 * Header from the first gateway whose signature hashes to the id; bytes from
 * the first gateway whose bytes complete the proof (ADR §c). Gateways may differ.
 */
export async function fetchProvenDocument(
  world: CaptureWorld,
  id: string,
  gatewayBases: readonly string[],
): Promise<ProvenDoc | null> {
  let header: SignatureHeader | null = null;
  for (const base of gatewayBases) {
    const h = await standFetchHeader(world, base, id);
    if (h.kind !== "header") continue;
    if (!signatureIdMatches(h.header.signature, h.header.id)) continue;
    if (h.header.id !== id) continue;
    header = h.header;
    break;
  }
  if (header == null) return null;

  for (const base of gatewayBases) {
    const r = await standFetchRaw(world, base, id);
    if (r.kind !== "raw") continue;
    if (r.bytes.byteLength > world.maxBytes) continue;
    const proof = await proveMetadataDocument(r.bytes, header);
    if (!proof.ok) continue;
    return { bytes: r.bytes, header };
  }
  return null;
}

export function parsePassportFields(bytes: Uint8Array): {
  vin: string | null;
  make: string | null;
  model: string | null;
  year: number | null;
} | null {
  let text: string;
  try {
    text = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = parseMetadataJson(json);
  if (parsed == null) return null;
  return {
    vin: parsed.vin || null,
    make: parsed.make || null,
    model: parsed.model || null,
    year: parsed.year ?? null,
  };
}

export function parseKarProFields(
  bytes: Uint8Array,
): { slug: string | null } | null {
  let text: string;
  try {
    text = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (json == null || typeof json !== "object" || Array.isArray(json)) {
    return null;
  }
  const slug = (json as { slug?: unknown }).slug;
  if (typeof slug !== "string" || !slug.trim()) return null;
  return { slug: slug.trim() };
}

type MutCounter = { n: number; crashAfter: number };

function bump(mut: MutCounter): void {
  mut.n += 1;
  if (mut.crashAfter >= 0 && mut.n > mut.crashAfter) {
    throw new CaptureCrash(mut.n);
  }
}

async function insertDocument(
  client: pg.PoolClient,
  pending: PendingUri,
  doc: ProvenDoc,
  fields: Record<string, unknown>,
  mut: MutCounter,
): Promise<"stored" | "exists"> {
  bump(mut);

  const target = doc.header.recipient ?? "";
  const anchor = doc.header.anchor ?? "";

  if (pending.kind === "passport") {
    const r = await client.query(
      `INSERT INTO ${METADATA_SCHEMA}.passport_document
        (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (namespace, uri) DO NOTHING
       RETURNING uri`,
      [
        pending.namespace,
        pending.uri,
        Buffer.from(doc.bytes),
        doc.header.signature,
        doc.header.owner.key,
        target,
        anchor,
        JSON.stringify(doc.header.tags),
        fields.vin ?? null,
        fields.make ?? null,
        fields.model ?? null,
        fields.year ?? null,
      ],
    );
    return r.rowCount === 1 ? "stored" : "exists";
  }

  const r = await client.query(
    `INSERT INTO ${METADATA_SCHEMA}.kar_pro_document
      (namespace, uri, bytes, signature, owner, target, anchor, tags, slug)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (namespace, uri) DO NOTHING
     RETURNING uri`,
    [
      pending.namespace,
      pending.uri,
      Buffer.from(doc.bytes),
      doc.header.signature,
      doc.header.owner.key,
      target,
      anchor,
      JSON.stringify(doc.header.tags),
      fields.slug ?? null,
    ],
  );
  return r.rowCount === 1 ? "stored" : "exists";
}

async function markPassComplete(
  client: pg.PoolClient,
  world: CaptureWorld,
  mut: MutCounter,
): Promise<void> {
  bump(mut);
  await client.query(
    `INSERT INTO ${METADATA_SCHEMA}.capture_pass (id, completed_at)
     VALUES (1, to_timestamp($1 / 1000.0))
     ON CONFLICT (id) DO UPDATE SET completed_at = EXCLUDED.completed_at`,
    [world.clock.nowMs()],
  );
}

export const referenceMetadataCapture: MetadataCapturePort = {
  async runPass(pool, world, pending, opts): Promise<CapturePassResult> {
    const crashAfter = opts?.crashAfter ?? -1;
    const mut: MutCounter = { n: 0, crashAfter };
    const stored: string[] = [];
    const deferred: string[] = [];
    const now = world.clock.nowMs();

    const eligible = pending
      .filter((p) => {
        if (!AR_ID_RE.test(p.uri.trim())) return false;
        if (!namespaceHasStorage(p.namespace)) return false;
        const st = attemptByKey.get(attemptKey(p));
        if (st != null && st.nextAtMs > now) return false;
        return true;
      })
      .sort((a, b) => {
        const aa = attemptByKey.get(attemptKey(a))?.attempts ?? 0;
        const ba = attemptByKey.get(attemptKey(b))?.attempts ?? 0;
        return aa - ba;
      });

    const client = await pool.connect();
    try {
      for (const p of eligible) {
        const id = arIdFromUri(p.uri);
        if (id == null) {
          deferred.push(p.uri);
          continue;
        }

        const bases = world.gatewaysForNamespace(p.namespace);
        const doc = await fetchProvenDocument(world, id, bases);
        if (doc == null) {
          const key = attemptKey(p);
          const prev = attemptByKey.get(key)?.attempts ?? 0;
          const attempts = prev + 1;
          attemptByKey.set(key, {
            attempts,
            nextAtMs: now + nextBackoffMs(attempts),
          });
          deferred.push(p.uri);
          continue;
        }

        const fields =
          p.kind === "passport"
            ? parsePassportFields(doc.bytes)
            : parseKarProFields(doc.bytes);
        if (fields == null) {
          const key = attemptKey(p);
          const prev = attemptByKey.get(key)?.attempts ?? 0;
          const attempts = prev + 1;
          attemptByKey.set(key, {
            attempts,
            nextAtMs: now + nextBackoffMs(attempts),
          });
          deferred.push(p.uri);
          continue;
        }

        await client.query("BEGIN");
        try {
          const outcome = await insertDocument(client, p, doc, fields, mut);
          await client.query("COMMIT");
          if (outcome === "stored" || outcome === "exists") {
            stored.push(p.uri);
            attemptByKey.delete(attemptKey(p));
          }
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        }
      }

      await client.query("BEGIN");
      try {
        await markPassComplete(client, world, mut);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    } finally {
      client.release();
    }

    return { stored, deferred, mutations: mut.n };
  },
};
