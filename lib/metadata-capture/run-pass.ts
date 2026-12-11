/**
 * Sole writer of `kargain_metadata` document rows (ADR 0020 §b / §c).
 * One insert per document; in-memory backoff; no queue or stored attempts.
 * Fields come from the existing parsers only — no second parser.
 * Each URI uses only the read gateways of its namespace's storage row.
 */

import type pg from "pg";

import { parseKarProMetadataJson } from "@/lib/kar-pro/kar-pro-metadata";
import {
  proveMetadataDocument,
  signatureIdMatches,
} from "@/lib/metadata-capture/ans104-proof";
import {
  httpFetchHeader,
  httpFetchRaw,
} from "@/lib/metadata-capture/http-gateway";
import {
  AR_ID_RE,
  arIdFromUri,
  type CapturePassResult,
  type PendingUri,
  type ProductMetadataCapture,
} from "@/lib/metadata-capture/port";
import { METADATA_SCHEMA } from "@/lib/metadata-capture/schema";
import type { SignatureHeader } from "@/lib/metadata-capture/signature-header";
import { captureReadGatewaysForNamespace } from "@/lib/metadata-capture/storage-gateways";
import type { CaptureWorld } from "@/lib/metadata-capture/world";
import { parseMetadataJson } from "@/lib/passport/parse-metadata-json";
import { storageNamespaceRow } from "@/lib/storage/storage-service-rows";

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

/** In-memory retry delays — no stored attempts (ADR §c). */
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

export type GatewayAttemptReason = {
  base: string;
  header: string;
  raw: string;
};

export type FetchProvenResult = {
  doc: ProvenDoc | null;
  reasons: GatewayAttemptReason[];
};

export async function fetchProvenDocument(
  world: CaptureWorld,
  id: string,
  gatewayBases: readonly string[],
): Promise<FetchProvenResult> {
  const reasons: GatewayAttemptReason[] = gatewayBases.map((base) => ({
    base,
    header: "not_tried",
    raw: "not_tried",
  }));

  let header: SignatureHeader | null = null;
  for (let i = 0; i < gatewayBases.length; i++) {
    const base = gatewayBases[i]!;
    const h = await httpFetchHeader(base, id, {
      timeoutMs: world.timeoutMs,
      fetch: world.fetch,
    });
    if (h.kind !== "header") {
      reasons[i]!.header = h.reason;
      continue;
    }
    if (!signatureIdMatches(h.header.signature, h.header.id) || h.header.id !== id) {
      reasons[i]!.header = "broken_header";
      continue;
    }
    reasons[i]!.header = "ok";
    header = h.header;
    break;
  }
  if (header == null) {
    return { doc: null, reasons };
  }

  for (let i = 0; i < gatewayBases.length; i++) {
    const base = gatewayBases[i]!;
    const r = await httpFetchRaw(base, id, {
      maxBytes: world.maxBytes,
      timeoutMs: world.timeoutMs,
      fetch: world.fetch,
    });
    if (r.kind !== "raw") {
      reasons[i]!.raw = r.reason;
      continue;
    }
    if (r.bytes.byteLength > world.maxBytes) {
      reasons[i]!.raw = "oversized";
      continue;
    }
    const proof = await proveMetadataDocument(r.bytes, header);
    if (!proof.ok) {
      reasons[i]!.raw = proof.reason ?? "proof_failed";
      continue;
    }
    if (proof.signatureType !== 3 && proof.signatureType !== 4) {
      reasons[i]!.raw = "unsupported_signature_type";
      continue;
    }
    reasons[i]!.raw = "ok";
    return { doc: { bytes: r.bytes, header }, reasons };
  }
  return { doc: null, reasons };
}

function logDeferred(
  pending: PendingUri,
  reasons: GatewayAttemptReason[],
  cause: string,
): void {
  console.error(
    JSON.stringify({
      event: "metadata_capture_deferred",
      kind: pending.kind,
      namespace: pending.namespace,
      uri: pending.uri,
      cause,
      gateways: reasons,
    }),
  );
}

function decodeJson(bytes: Uint8Array): unknown | null {
  let text: string;
  try {
    text = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

type PassportRowFields = {
  vin: string | null;
  make: string | null;
  model: string | null;
  year: number | null;
  coverPhotoUri: string | null;
  locationLabel: string | null;
  fields: Record<string, unknown>;
};

type KarProRowFields = {
  slug: string | null;
  fields: Record<string, unknown>;
};

function passportFieldsFromBytes(bytes: Uint8Array): PassportRowFields | null {
  const json = decodeJson(bytes);
  if (json == null) return null;
  const parsed = parseMetadataJson(json);
  if (parsed == null) return null;
  const cover =
    parsed.photos.length > 0 && parsed.photos[0]!.trim()
      ? parsed.photos[0]!.trim()
      : null;
  return {
    vin: parsed.vin || null,
    make: parsed.make || null,
    model: parsed.model || null,
    year: parsed.year ?? null,
    coverPhotoUri: cover,
    locationLabel: parsed.location?.label?.trim() || null,
    fields: parsed as unknown as Record<string, unknown>,
  };
}

function karProFieldsFromBytes(bytes: Uint8Array): KarProRowFields | null {
  let text: string;
  try {
    text = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
  const parsed = parseKarProMetadataJson(text);
  if (parsed == null) return null;
  const slug = parsed.slug.trim();
  if (!slug) return null;
  return {
    slug,
    fields: parsed as unknown as Record<string, unknown>,
  };
}

type MutCounter = { n: number; crashAfter: number };

function bump(mut: MutCounter): void {
  mut.n += 1;
  if (mut.crashAfter >= 0 && mut.n > mut.crashAfter) {
    throw new CaptureCrash(mut.n);
  }
}

async function insertPassport(
  client: pg.PoolClient,
  pending: PendingUri,
  doc: ProvenDoc,
  fields: PassportRowFields,
  mut: MutCounter,
): Promise<"stored" | "exists"> {
  bump(mut);
  const target = doc.header.recipient ?? "";
  const anchor = doc.header.anchor ?? "";
  const r = await client.query(
    `INSERT INTO ${METADATA_SCHEMA}.passport_document
      (namespace, uri, bytes, signature, owner, target, anchor, tags,
       vin, make, model, year, fields, cover_photo_uri, location_label)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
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
      fields.vin,
      fields.make,
      fields.model,
      fields.year,
      JSON.stringify(fields.fields),
      fields.coverPhotoUri,
      fields.locationLabel,
    ],
  );
  return r.rowCount === 1 ? "stored" : "exists";
}

async function insertKarPro(
  client: pg.PoolClient,
  pending: PendingUri,
  doc: ProvenDoc,
  fields: KarProRowFields,
  mut: MutCounter,
): Promise<"stored" | "exists"> {
  bump(mut);
  const target = doc.header.recipient ?? "";
  const anchor = doc.header.anchor ?? "";
  const r = await client.query(
    `INSERT INTO ${METADATA_SCHEMA}.kar_pro_document
      (namespace, uri, bytes, signature, owner, target, anchor, tags, slug, fields)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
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
      fields.slug,
      JSON.stringify(fields.fields),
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

function deferUri(
  pending: PendingUri,
  deferred: string[],
  now: number,
  reasons: GatewayAttemptReason[],
  cause: string,
): void {
  const key = attemptKey(pending);
  const prev = attemptByKey.get(key)?.attempts ?? 0;
  const attempts = prev + 1;
  attemptByKey.set(key, {
    attempts,
    nextAtMs: now + nextBackoffMs(attempts),
  });
  deferred.push(pending.uri);
  logDeferred(pending, reasons, cause);
}

export const productMetadataCapture: ProductMetadataCapture = {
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

        const bases = captureReadGatewaysForNamespace(p.namespace);
        const { doc, reasons } = await fetchProvenDocument(world, id, bases);
        if (doc == null) {
          deferUri(p, deferred, now, reasons, "no_proven_document");
          continue;
        }

        if (p.kind === "passport") {
          const fields = passportFieldsFromBytes(doc.bytes);
          if (fields == null) {
            deferUri(p, deferred, now, reasons, "parser_rejected");
            continue;
          }
          await client.query("BEGIN");
          try {
            const outcome = await insertPassport(client, p, doc, fields, mut);
            await client.query("COMMIT");
            if (outcome === "stored" || outcome === "exists") {
              stored.push(p.uri);
              attemptByKey.delete(attemptKey(p));
            }
          } catch (err) {
            await client.query("ROLLBACK");
            throw err;
          }
        } else {
          const fields = karProFieldsFromBytes(doc.bytes);
          if (fields == null) {
            deferUri(p, deferred, now, reasons, "parser_rejected");
            continue;
          }
          await client.query("BEGIN");
          try {
            const outcome = await insertKarPro(client, p, doc, fields, mut);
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
