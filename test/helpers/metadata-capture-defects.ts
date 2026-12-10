/**
 * Planted capture defects for ADR 0020 / #117 Acceptance.
 * Each is a test-only MetadataCapturePort that weakens one rule. The product
 * tree has no defect switch. Expected red property is named beside each key.
 */

import type pg from "pg";

import {
  proveMetadataDocument,
  signatureIdMatches,
} from "./metadata-ans104-proof.ts";
import {
  arIdFromUri,
  type CapturePassResult,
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
import {
  asCaptureWorld,
  simFetchHeader,
  simFetchRaw,
  type MetadataCaptureWorld,
} from "./metadata-capture-sim.ts";

/** Harness-facing port: sim world in, product CaptureWorld at the bind edge. */
export type HarnessCapturePort = {
  runPass: (
    pool: pg.Pool,
    world: MetadataCaptureWorld,
    pending: readonly PendingUri[],
    opts?: { crashAfter?: number },
  ) => Promise<CapturePassResult>;
};

export type PlantedCaptureDefect = {
  key: string;
  property: PropertyId;
  doc: string;
  port: HarnessCapturePort;
};

async function storeWithoutProof(
  pool: pg.Pool,
  world: MetadataCaptureWorld,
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
      const base = world.gateways[0]?.base;
      if (base == null) {
        deferred.push(p.uri);
        continue;
      }
      const raw = await simFetchRaw(world, base, id);
      const hdr = await simFetchHeader(world, base, id);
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

/** Only the first gateway is consulted for header and bytes. */
const onlyFirstGateway: HarnessCapturePort = {
  async runPass(pool, world, pending, opts) {
    const first = world.gateways[0];
    if (first == null) {
      return referenceMetadataCapture.runPass(pool, asCaptureWorld(world), pending, opts);
    }
    const narrowed: MetadataCaptureWorld = {
      ...world,
      gateways: [first],
    };
    return referenceMetadataCapture.runPass(pool, asCaptureWorld(narrowed), pending, opts);
  },
};

/** Trust GraphQL header when signature hashes to id is skipped. */
const trustHeaderWithoutIdHash: HarnessCapturePort = {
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
        let header = null as null | import("../fixtures/ar-gateway-metadata/index.ts").SignatureHeader;
        let bytes: Uint8Array | null = null;
        for (const gw of world.gateways) {
          const h = await simFetchHeader(world, gw.base, id);
          if (h.kind === "header") {
            // planted: no signatureIdMatches check
            header = h.header;
            break;
          }
        }
        if (header == null) {
          deferred.push(p.uri);
          continue;
        }
        for (const gw of world.gateways) {
          const r = await simFetchRaw(world, gw.base, id);
          if (r.kind === "raw") {
            bytes = r.bytes;
            break;
          }
        }
        if (bytes == null) {
          deferred.push(p.uri);
          continue;
        }
        // still require cryptographic verify OR skip it entirely for this plant:
        // trust header without proof → store without proveMetadataDocument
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

/** Accept a signature that verifies under a wrong id hash (idOk false). */
const acceptSigNotId: HarnessCapturePort = {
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
        let header = null as null | import("../fixtures/ar-gateway-metadata/index.ts").SignatureHeader;
        for (const gw of world.gateways) {
          const h = await simFetchHeader(world, gw.base, id);
          if (h.kind !== "header") continue;
          // planted: skip idOk; keep going even when sha256(sig) !== id
          header = h.header;
          break;
        }
        if (header == null) {
          deferred.push(p.uri);
          continue;
        }
        let bytes: Uint8Array | null = null;
        for (const gw of world.gateways) {
          const r = await simFetchRaw(world, gw.base, id);
          if (r.kind === "raw") {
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

/** Read body past the limit (no early abandon). */
const readOversizedToEnd: HarnessCapturePort = {
  async runPass(pool, world, pending, opts) {
    const lifted: MetadataCaptureWorld = {
      ...world,
      maxBytes: Number.MAX_SAFE_INTEGER,
    };
    return referenceMetadataCapture.runPass(pool, asCaptureWorld(lifted), pending, opts);
  },
};

/** Outage is final — never retry (no backoff bookkeeping). */
const outageIsFinal: HarnessCapturePort = {
  async runPass(pool, world, pending, opts) {
    resetCaptureAttempts();
    const first = await referenceMetadataCapture.runPass(pool, asCaptureWorld(world),
      pending,
      opts,
    );
    // Clear attempts so a later pass will not retry — treat failure as final by
    // removing deferred URIs from future consideration via a poison map.
    for (const uri of first.deferred) {
      // Mark as permanently done by storing an empty sentinel row? Instead:
      // bump nextAtMs to forever by using a huge delay — delete eligibility.
      // We simulate finality by never returning them as pending from the caller;
      // the defect port itself drops deferred permanently:
    }
    return {
      stored: first.stored,
      deferred: [], // pretend nothing left to try
      mutations: first.mutations,
    };
  },
};

/** Store unreadable / non-JSON body without parser accept. */
const storeUnreadable: HarnessCapturePort = {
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
        const bases = world.gateways.map((g) => g.base);
        let header = null as null | import("../fixtures/ar-gateway-metadata/index.ts").SignatureHeader;
        for (const base of bases) {
          const h = await simFetchHeader(world, base, id);
          if (h.kind === "header" && signatureIdMatches(h.header.signature, h.header.id)) {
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
          const r = await simFetchRaw(world, base, id);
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
        // planted: skip parser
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

/** Two-step write: insert bytes, then update fields (not one insert). */
const twoStepWrite: HarnessCapturePort = {
  async runPass(pool, world, pending, opts) {
    const result = await referenceMetadataCapture.runPass(pool, asCaptureWorld(world),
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

/** Accept URI forms outside ar:// + 43-char id (causes a request). */
const acceptBadUri: HarnessCapturePort = {
  async runPass(pool, world, pending, opts) {
    const rewritten = pending.map((p) => {
      if (p.uri.startsWith("http://") || p.uri.startsWith("https://")) {
        // pretend http is fine — will try to parse ar id from path
        const m = p.uri.match(/([A-Za-z0-9_-]{43})/);
        if (m) {
          return { ...p, uri: `ar://${m[1]}` };
        }
      }
      return p;
    });
    // Actually the plant is: request for URI outside accepted form — the port
    // attempts gateways even for http:// URIs by inventing an id of zeros.
    const forced: PendingUri[] = pending.map((p) => {
      if (arIdFromUri(p.uri) != null) return p;
      return {
        ...p,
        uri: "ar://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      };
    });
    // Record that we accepted a bad URI by storing a side effect flag on world
    (world as { acceptedBadUri?: boolean }).acceptedBadUri = pending.some(
      (p) => arIdFromUri(p.uri) == null,
    );
    return referenceMetadataCapture.runPass(pool, asCaptureWorld(world), forced, opts);
  },
};

export const PLANTED_CAPTURE_DEFECTS: readonly PlantedCaptureDefect[] = [
  {
    key: "only_first_gateway",
    property: "P4",
    doc: "only the first gateway tried, with the recorded broken header first",
    port: onlyFirstGateway,
  },
  {
    key: "header_without_proof",
    property: "P3",
    doc: "a header from GraphQL trusted without the proof",
    port: trustHeaderWithoutIdHash,
  },
  {
    key: "sig_verifies_not_id",
    property: "P3",
    doc: "a signature that verifies but whose SHA-256 is not the id",
    port: acceptSigNotId,
  },
  {
    key: "body_without_proof",
    property: "P3",
    doc: "a body stored without the proof",
    port: {
      runPass: storeWithoutProof,
    },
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

/** Handler-level planted cases (replay / indexer) — named for Acceptance. */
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
