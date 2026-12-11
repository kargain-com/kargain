/**
 * Planted capture defects for ADR 0020 / #101 transport fix Acceptance.
 * Each is a test-only MetadataCapturePort that weakens one rule. The product
 * tree has no defect switch. Expected red property is named beside each key.
 */

import type pg from "pg";

import {
  proveMetadataDocument,
  signatureIdMatches,
} from "@/lib/metadata-capture/ans104-proof";
import {
  httpFetchHeader,
  httpFetchRaw,
  parseSignatureHeader,
} from "@/lib/metadata-capture/http-gateway";
import type { SignatureHeader } from "@/lib/metadata-capture/signature-header";
import { captureReadGatewaysForNamespace } from "@/lib/metadata-capture/storage-gateways";
import type { CaptureWorld } from "@/lib/metadata-capture/world";
import {
  allStorageReadGatewayBases,
  storageNamespaceRow,
} from "@/lib/storage/storage-service-rows";

import {
  arIdFromUri,
  type CapturePassResult,
  type MetadataCapturePort,
  type PendingUri,
  type PropertyId,
} from "./metadata-capture-port.ts";
import {
  parseKarProFields,
  parsePassportFields,
  referenceMetadataCapture,
  resetCaptureAttempts,
} from "./metadata-capture-reference.ts";
import { METADATA_SCHEMA } from "./metadata-capture-schema.ts";

export type PlantedCaptureDefect = {
  key: string;
  property: PropertyId;
  doc: string;
  port: MetadataCapturePort;
};

/** Old parser: require GraphQL signatureType to be a number (hides null). */
function parseRequiringSignatureTypeNumber(raw: unknown): SignatureHeader | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.signatureType !== "number") return null;
  return parseSignatureHeader(raw);
}

/** Old parser: require GraphQL data.size to be a number (hides string sizes). */
function parseRequiringSizeNumber(raw: unknown): SignatureHeader | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.data == null || typeof o.data !== "object" || Array.isArray(o.data)) {
    return null;
  }
  const size = (o.data as { size?: unknown }).size;
  if (typeof size !== "number") return null;
  return parseSignatureHeader(raw);
}

async function fetchHeaderWithPlantedParse(
  world: CaptureWorld,
  base: string,
  id: string,
  parse: (raw: unknown) => SignatureHeader | null,
): Promise<{ kind: "header"; header: SignatureHeader } | { kind: "none"; reason: string }> {
  const url = `${base.replace(/\/$/, "")}/graphql`;
  try {
    const res = await world.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: "query($id: ID!) { transaction(id: $id) { id } }",
        variables: { id },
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
    const header = parse(tx ?? null);
    if (header == null) return { kind: "none", reason: "no_header" };
    return { kind: "header", header };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("timeout") || msg.includes("Timeout")) {
      return { kind: "none", reason: "timeout" };
    }
    return { kind: "none", reason: "fetch_error" };
  }
}

async function runWithHeaderParse(
  pool: pg.Pool,
  world: CaptureWorld,
  pending: readonly PendingUri[],
  parse: (raw: unknown) => SignatureHeader | null,
  opts?: { crashAfter?: number },
): Promise<CapturePassResult> {
  const stored: string[] = [];
  const deferred: string[] = [];
  let mutations = 0;
  const client = await pool.connect();
  try {
    for (const p of pending) {
      const id = arIdFromUri(p.uri);
      if (id == null || storageNamespaceRow(p.namespace) == null) {
        deferred.push(p.uri);
        continue;
      }
      const bases = captureReadGatewaysForNamespace(p.namespace);
      let header: SignatureHeader | null = null;
      for (const base of bases) {
        const h = await fetchHeaderWithPlantedParse(world, base, id, parse);
        if (h.kind !== "header") continue;
        if (!signatureIdMatches(h.header.signature, h.header.id)) continue;
        header = h.header;
        break;
      }
      if (header == null) {
        deferred.push(p.uri);
        continue;
      }
      let bytes: Uint8Array | null = null;
      for (const base of bases) {
        const r = await httpFetchRaw(base, id, {
          maxBytes: world.maxBytes,
          timeoutMs: world.timeoutMs,
          fetch: world.fetch,
        });
        if (r.kind !== "raw") continue;
        const proof = await proveMetadataDocument(r.bytes, header);
        if (proof.ok) {
          bytes = r.bytes;
          break;
        }
      }
      if (bytes == null) {
        deferred.push(p.uri);
        continue;
      }
      const fields = parsePassportFields(bytes);
      if (fields == null) {
        deferred.push(p.uri);
        continue;
      }
      mutations += 1;
      if (opts?.crashAfter != null && opts.crashAfter >= 0 && mutations > opts.crashAfter) {
        throw new Error("crash");
      }
      await client.query(
        `INSERT INTO ${METADATA_SCHEMA}.passport_document
          (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT DO NOTHING`,
        [
          p.namespace,
          p.uri,
          Buffer.from(bytes),
          header.signature,
          header.owner.key,
          header.recipient ?? "",
          header.anchor ?? "",
          JSON.stringify(header.tags),
          fields.vin,
          fields.make,
          fields.model,
          fields.year,
        ],
      );
      stored.push(p.uri);
    }
  } finally {
    client.release();
  }
  return { stored, deferred, mutations };
}

/** Union every storage-row gateway (and every service) for every URI. */
const unionGateways: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const stored: string[] = [];
    const deferred: string[] = [];
    let mutations = 0;
    const bases = allStorageReadGatewayBases();
    const client = await pool.connect();
    try {
      for (const p of pending) {
        const id = arIdFromUri(p.uri);
        if (id == null) {
          deferred.push(p.uri);
          continue;
        }
        let header: SignatureHeader | null = null;
        for (const base of bases) {
          const h = await httpFetchHeader(base, id, {
            timeoutMs: world.timeoutMs,
            fetch: world.fetch,
          });
          if (h.kind !== "header") continue;
          if (!signatureIdMatches(h.header.signature, h.header.id)) continue;
          header = h.header;
          break;
        }
        if (header == null) {
          deferred.push(p.uri);
          continue;
        }
        let bytes: Uint8Array | null = null;
        for (const base of bases) {
          const r = await httpFetchRaw(base, id, {
            maxBytes: world.maxBytes,
            timeoutMs: world.timeoutMs,
            fetch: world.fetch,
          });
          if (r.kind !== "raw") continue;
          const proof = await proveMetadataDocument(r.bytes, header);
          if (proof.ok) {
            bytes = r.bytes;
            break;
          }
        }
        if (bytes == null) {
          deferred.push(p.uri);
          continue;
        }
        const fields = parsePassportFields(bytes);
        if (fields == null) {
          deferred.push(p.uri);
          continue;
        }
        mutations += 1;
        if (opts?.crashAfter != null && opts.crashAfter >= 0 && mutations > opts.crashAfter) {
          throw new Error("crash");
        }
        await client.query(
          `INSERT INTO ${METADATA_SCHEMA}.passport_document
            (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT DO NOTHING`,
          [
            p.namespace,
            p.uri,
            Buffer.from(bytes),
            header.signature,
            header.owner.key,
            header.recipient ?? "",
            header.anchor ?? "",
            JSON.stringify(header.tags),
            fields.vin,
            fields.make,
            fields.model,
            fields.year,
          ],
        );
        stored.push(p.uri);
      }
    } finally {
      client.release();
    }
    return { stored, deferred, mutations };
  },
};

/**
 * Transport bypassed: look up pre-parsed headers from a side map instead of
 * running parseSignatureHeader on HTTP GraphQL bodies.
 */
const transportBypassed: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const sideMap =
      (world as { parsedHeaderById?: Map<string, SignatureHeader> })
        .parsedHeaderById ?? new Map<string, SignatureHeader>();
    const stored: string[] = [];
    const deferred: string[] = [];
    let mutations = 0;
    const client = await pool.connect();
    try {
      for (const p of pending) {
        const id = arIdFromUri(p.uri);
        if (id == null) {
          deferred.push(p.uri);
          continue;
        }
        const header = sideMap.get(id) ?? null;
        if (header == null) {
          deferred.push(p.uri);
          continue;
        }
        const bases = captureReadGatewaysForNamespace(p.namespace);
        let bytes: Uint8Array | null = null;
        for (const base of bases) {
          const r = await httpFetchRaw(base, id, {
            maxBytes: world.maxBytes,
            timeoutMs: world.timeoutMs,
            fetch: world.fetch,
          });
          if (r.kind !== "raw") continue;
          const proof = await proveMetadataDocument(r.bytes, header);
          if (proof.ok) {
            bytes = r.bytes;
            break;
          }
        }
        if (bytes == null) {
          deferred.push(p.uri);
          continue;
        }
        const fields = parsePassportFields(bytes);
        if (fields == null) {
          deferred.push(p.uri);
          continue;
        }
        mutations += 1;
        await client.query(
          `INSERT INTO ${METADATA_SCHEMA}.passport_document
            (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT DO NOTHING`,
          [
            p.namespace,
            p.uri,
            Buffer.from(bytes),
            header.signature,
            header.owner.key,
            header.recipient ?? "",
            header.anchor ?? "",
            JSON.stringify(header.tags),
            fields.vin,
            fields.make,
            fields.model,
            fields.year,
          ],
        );
        stored.push(p.uri);
      }
    } finally {
      client.release();
    }
    return { stored, deferred, mutations };
  },
};

async function storeWithoutProof(
  pool: pg.Pool,
  world: CaptureWorld,
  pending: readonly PendingUri[],
  opts?: { crashAfter?: number },
): Promise<CapturePassResult> {
  const stored: string[] = [];
  const deferred: string[] = [];
  let mutations = 0;
  const client = await pool.connect();
  try {
    for (const p of pending) {
      const id = arIdFromUri(p.uri);
      if (id == null) {
        deferred.push(p.uri);
        continue;
      }
      const bases = captureReadGatewaysForNamespace(p.namespace);
      const base = bases[0];
      if (base == null) {
        deferred.push(p.uri);
        continue;
      }
      const raw = await httpFetchRaw(base, id, {
        maxBytes: world.maxBytes,
        timeoutMs: world.timeoutMs,
        fetch: world.fetch,
      });
      const hdr = await httpFetchHeader(base, id, {
        timeoutMs: world.timeoutMs,
        fetch: world.fetch,
      });
      if (raw.kind !== "raw" || hdr.kind !== "header") {
        deferred.push(p.uri);
        continue;
      }
      const fields =
        p.kind === "passport"
          ? parsePassportFields(raw.bytes)
          : parseKarProFields(raw.bytes);
      if (fields == null) {
        deferred.push(p.uri);
        continue;
      }
      mutations += 1;
      if (opts?.crashAfter != null && opts.crashAfter >= 0 && mutations > opts.crashAfter) {
        throw new Error("crash");
      }
      await client.query(
        `INSERT INTO ${METADATA_SCHEMA}.passport_document
          (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT DO NOTHING`,
        [
          p.namespace,
          p.uri,
          Buffer.from(raw.bytes),
          hdr.header.signature,
          hdr.header.owner.key,
          hdr.header.recipient ?? "",
          hdr.header.anchor ?? "",
          JSON.stringify(hdr.header.tags),
          "vin" in fields ? fields.vin : null,
          "make" in fields ? fields.make : null,
          "model" in fields ? fields.model : null,
          "year" in fields ? fields.year : null,
        ],
      );
      stored.push(p.uri);
    }
  } finally {
    client.release();
  }
  return { stored, deferred, mutations };
}

const onlyFirstGateway: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const stored: string[] = [];
    const deferred: string[] = [];
    let mutations = 0;
    const client = await pool.connect();
    try {
      for (const p of pending) {
        const id = arIdFromUri(p.uri);
        if (id == null) {
          deferred.push(p.uri);
          continue;
        }
        const bases = captureReadGatewaysForNamespace(p.namespace).slice(0, 1);
        let header: SignatureHeader | null = null;
        for (const base of bases) {
          const h = await httpFetchHeader(base, id, {
            timeoutMs: world.timeoutMs,
            fetch: world.fetch,
          });
          if (h.kind !== "header") continue;
          if (!signatureIdMatches(h.header.signature, h.header.id)) continue;
          header = h.header;
          break;
        }
        if (header == null) {
          deferred.push(p.uri);
          continue;
        }
        let bytes: Uint8Array | null = null;
        for (const base of bases) {
          const r = await httpFetchRaw(base, id, {
            maxBytes: world.maxBytes,
            timeoutMs: world.timeoutMs,
            fetch: world.fetch,
          });
          if (r.kind !== "raw") continue;
          const proof = await proveMetadataDocument(r.bytes, header);
          if (proof.ok) {
            bytes = r.bytes;
            break;
          }
        }
        if (bytes == null) {
          deferred.push(p.uri);
          continue;
        }
        const fields = parsePassportFields(bytes);
        if (fields == null) {
          deferred.push(p.uri);
          continue;
        }
        mutations += 1;
        await client.query(
          `INSERT INTO ${METADATA_SCHEMA}.passport_document
            (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT DO NOTHING`,
          [
            p.namespace,
            p.uri,
            Buffer.from(bytes),
            header.signature,
            header.owner.key,
            header.recipient ?? "",
            header.anchor ?? "",
            JSON.stringify(header.tags),
            fields.vin,
            fields.make,
            fields.model,
            fields.year,
          ],
        );
        stored.push(p.uri);
      }
    } finally {
      client.release();
    }
    return { stored, deferred, mutations };
  },
};

const outageIsFinal: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    resetCaptureAttempts();
    const first = await referenceMetadataCapture.runPass(
      pool,
      world,
      pending,
      opts,
    );
    return {
      stored: first.stored,
      deferred: [],
      mutations: first.mutations,
    };
  },
};

const readOversizedToEnd: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const lifted: CaptureWorld = {
      ...world,
      maxBytes: Number.MAX_SAFE_INTEGER,
    };
    return referenceMetadataCapture.runPass(pool, lifted, pending, opts);
  },
};

const twoStepWrite: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const result = await referenceMetadataCapture.runPass(
      pool,
      world,
      pending,
      opts,
    );
    const client = await pool.connect();
    try {
      for (const uri of result.stored) {
        await client.query(
          `UPDATE ${METADATA_SCHEMA}.passport_document SET make = make WHERE uri = $1`,
          [uri],
        );
      }
    } finally {
      client.release();
    }
    return { ...result, mutations: result.mutations + result.stored.length };
  },
};

const acceptBadUri: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const forced: PendingUri[] = pending.map((p) => {
      if (arIdFromUri(p.uri) != null) return p;
      return {
        ...p,
        uri: "ar://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      };
    });
    (world as { acceptedBadUri?: boolean }).acceptedBadUri = pending.some(
      (p) => arIdFromUri(p.uri) == null,
    );
    return referenceMetadataCapture.runPass(pool, world, forced, opts);
  },
};

const storeUnreadable: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const stored: string[] = [];
    const deferred: string[] = [];
    let mutations = 0;
    const client = await pool.connect();
    try {
      for (const p of pending) {
        const id = arIdFromUri(p.uri);
        if (id == null) {
          deferred.push(p.uri);
          continue;
        }
        const bases = captureReadGatewaysForNamespace(p.namespace);
        let header: SignatureHeader | null = null;
        for (const base of bases) {
          const h = await httpFetchHeader(base, id, {
            timeoutMs: world.timeoutMs,
            fetch: world.fetch,
          });
          if (
            h.kind === "header" &&
            signatureIdMatches(h.header.signature, h.header.id)
          ) {
            header = h.header;
            break;
          }
        }
        if (header == null) {
          deferred.push(p.uri);
          continue;
        }
        let bytes: Uint8Array | null = null;
        for (const base of bases) {
          const r = await httpFetchRaw(base, id, {
            maxBytes: world.maxBytes,
            timeoutMs: world.timeoutMs,
            fetch: world.fetch,
          });
          if (r.kind !== "raw") continue;
          const proof = await proveMetadataDocument(r.bytes, header);
          if (proof.ok) {
            bytes = r.bytes;
            break;
          }
        }
        if (bytes == null) {
          deferred.push(p.uri);
          continue;
        }
        mutations += 1;
        await client.query(
          `INSERT INTO ${METADATA_SCHEMA}.passport_document
            (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT DO NOTHING`,
          [
            p.namespace,
            p.uri,
            Buffer.from(bytes),
            header.signature,
            header.owner.key,
            header.recipient ?? "",
            header.anchor ?? "",
            JSON.stringify(header.tags),
            null,
            null,
            null,
            null,
          ],
        );
        stored.push(p.uri);
      }
    } finally {
      client.release();
    }
    return { stored, deferred, mutations };
  },
};

export const PLANTED_CAPTURE_DEFECTS: readonly PlantedCaptureDefect[] = [
  {
    key: "signature_type_number_check",
    property: "P3",
    doc: "number check on GraphQL signatureType restored (rejects null)",
    port: {
      runPass: (pool, world, pending, opts) =>
        runWithHeaderParse(
          pool,
          world,
          pending,
          parseRequiringSignatureTypeNumber,
          opts,
        ),
    },
  },
  {
    key: "size_number_check",
    property: "P3",
    doc: "number check on GraphQL data.size restored (rejects string sizes)",
    port: {
      runPass: (pool, world, pending, opts) =>
        runWithHeaderParse(pool, world, pending, parseRequiringSizeNumber, opts),
    },
  },
  {
    key: "union_gateways",
    property: "P4",
    doc: "URI tried against the union of all storage gateways, not its namespace row",
    port: unionGateways,
  },
  {
    key: "transport_bypassed",
    property: "P3",
    doc: "simulated world returns parsed headers and skips the product HTTP parser",
    port: transportBypassed,
  },
  {
    key: "only_first_gateway",
    property: "P4",
    doc: "only the first gateway of the storage row is tried",
    port: onlyFirstGateway,
  },
  {
    key: "body_without_proof",
    property: "P3",
    doc: "a body stored without the proof",
    port: { runPass: storeWithoutProof },
  },
  {
    key: "oversized_read_to_end",
    property: "P3",
    doc: "a body over the limit read to the end",
    port: readOversizedToEnd,
  },
  {
    key: "outage_final",
    property: "P4",
    doc: "an outage treated as final",
    port: outageIsFinal,
  },
  {
    key: "unreadable_stored",
    property: "P3",
    doc: "an unreadable body stored",
    port: storeUnreadable,
  },
  {
    key: "two_step_write",
    property: "P3",
    doc: "a document written in two steps",
    port: twoStepWrite,
  },
  {
    key: "uri_outside_form",
    property: "P3",
    doc: "a request for a URI outside the accepted form",
    port: acceptBadUri,
  },
];

export const PLANTED_HANDLER_DEFECTS = [
  {
    key: "fetch_inside_handler",
    property: "P1" as PropertyId,
    doc: "a fetch inside a handler",
  },
  {
    key: "handler_reads_stored_document",
    property: "P1" as PropertyId,
    doc: "a handler that reads a stored document",
  },
] as const;
