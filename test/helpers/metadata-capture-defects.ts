/**
 * Planted capture defects for ADR 0020 / #101 transport fix Acceptance.
 * Each entry is a control: same scenario for plant and product; a property
 * checker must find a violation on the plant and none on the product.
 * The product tree has no defect switch.
 */

import type pg from "pg";

import type { CaptureWorld } from "@/lib/metadata-capture/world";
import { storageNamespaceRow } from "@/lib/storage/storage-service-rows";

import {
  RECORDED_IDS,
  type SignatureHeader,
} from "../fixtures/ar-gateway-metadata/index.ts";
import {
  proveMetadataDocument,
  signatureIdMatches,
} from "./metadata-ans104-proof.ts";
import { STAND_GRAPHQL_QUERY_WITHOUT_SIGNATURE } from "./metadata-capture-graphql.ts";
import { parseStandSignatureHeader } from "./metadata-capture-header-parse.ts";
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
import {
  createRecordedFetch,
  recordedGraphqlRequestFor,
  worldFromRecorded,
  type MetadataCaptureWorld,
} from "./metadata-capture-sim.ts";
import {
  brokenFirstGoodSecondRoutes,
  HARNESS_GATEWAY_A,
  HARNESS_GATEWAY_B,
  HARNESS_NAMESPACE,
  harnessPassportRoutes,
  harnessPassportUri,
  singleGatewayMap,
  worldWithHarnessPassport,
  worldWithRqbk,
} from "./metadata-capture-world.ts";

export type CaptureScenario = {
  createWorld: () => MetadataCaptureWorld;
  pending: readonly PendingUri[];
};

export type PlantedCaptureDefect = {
  key: string;
  property: PropertyId;
  doc: string;
  scenario: CaptureScenario;
  port: MetadataCapturePort;
};

type StandFetch =
  | { kind: "header"; header: SignatureHeader }
  | { kind: "raw"; bytes: Uint8Array }
  | { kind: "none"; reason: string };

async function fetchGraphqlTx(
  world: CaptureWorld & { recorded?: import("./metadata-capture-sim.ts").RecordedFetchControl },
  base: string,
  id: string,
  queryOverride?: string,
): Promise<unknown | null> {
  const url = `${base.replace(/\/$/, "")}/graphql`;
  const recorded = recordedGraphqlRequestFor(world, base, id);
  if (recorded == null && queryOverride == null) return null;
  const query = queryOverride ?? recorded!.query;
  const variables = queryOverride != null ? { id } : recorded!.variables;
  try {
    const res = await world.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query,
        variables,
      }),
      signal: AbortSignal.timeout(world.timeoutMs),
      redirect: "manual",
    });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    if (json == null || typeof json !== "object") return null;
    return (json as { data?: { transaction?: unknown } }).data?.transaction ?? null;
  } catch {
    return null;
  }
}

async function standFetchHeader(
  world: CaptureWorld & { recorded?: import("./metadata-capture-sim.ts").RecordedFetchControl },
  base: string,
  id: string,
  parse: (raw: unknown) => SignatureHeader | null = parseStandSignatureHeader,
  queryOverride?: string,
): Promise<StandFetch> {
  const tx = await fetchGraphqlTx(world, base, id, queryOverride);
  if (tx == null) return { kind: "none", reason: "no_header" };
  const header = parse(tx);
  if (header == null) return { kind: "none", reason: "no_header" };
  return { kind: "header", header };
}

async function standFetchRaw(
  world: CaptureWorld,
  base: string,
  id: string,
  maxBytes: number = world.maxBytes,
): Promise<StandFetch> {
  const url = `${base.replace(/\/$/, "")}/raw/${id}`;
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
      if (Number.isFinite(length) && length > maxBytes) {
        return { kind: "none", reason: "oversized" };
      }
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) return { kind: "none", reason: "oversized" };
    return { kind: "raw", bytes: buf };
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      return { kind: "none", reason: "timeout" };
    }
    return { kind: "none", reason: "fetch_error" };
  }
}

async function insertPassportRow(
  client: pg.PoolClient,
  p: PendingUri,
  bytes: Uint8Array,
  header: SignatureHeader,
  fields: {
    vin: string | null;
    make: string | null;
    model: string | null;
    year: number | null;
  },
): Promise<void> {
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
}

/** Old parser: require GraphQL signatureType to be a number (hides null). */
function parseRequiringSignatureTypeNumber(raw: unknown): SignatureHeader | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.signatureType !== "number") return null;
  return parseStandSignatureHeader(raw);
}

/** Old parser: require GraphQL data.size to be a number (hides string sizes). */
function parseRequiringSizeNumber(raw: unknown): SignatureHeader | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.data == null || typeof o.data !== "object" || Array.isArray(o.data)) {
    return null;
  }
  if (typeof (o.data as { size?: unknown }).size !== "number") return null;
  return parseStandSignatureHeader(raw);
}

async function runWithHeaderParse(
  pool: pg.Pool,
  world: CaptureWorld & { recorded?: import("./metadata-capture-sim.ts").RecordedFetchControl },
  pending: readonly PendingUri[],
  parse: (raw: unknown) => SignatureHeader | null,
  queryOverride?: string,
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
      const bases = world.gatewaysForNamespace(p.namespace);
      let header: SignatureHeader | null = null;
      for (const base of bases) {
        const h = await standFetchHeader(world, base, id, parse, queryOverride);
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
        const r = await standFetchRaw(world, base, id);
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
      await insertPassportRow(client, p, bytes, header, fields);
      stored.push(p.uri);
    }
  } finally {
    client.release();
  }
  return { stored, deferred, mutations };
}

/** Union gateways from every pending URI's map entry into one list for all. */
const unionGateways: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const bases = [
      ...new Set(pending.flatMap((p) => [...world.gatewaysForNamespace(p.namespace)])),
    ];
    const united: CaptureWorld = {
      ...world,
      gatewaysForNamespace: () => bases,
    };
    return referenceMetadataCapture.runPass(pool, united, pending, opts);
  },
};

/** Transport bypassed: look up pre-parsed headers; skip HTTP GraphQL parse. */
const transportBypassed: MetadataCapturePort = {
  async runPass(pool, world, pending) {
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
        const bases = world.gatewaysForNamespace(p.namespace);
        let bytes: Uint8Array | null = null;
        for (const base of bases) {
          const r = await standFetchRaw(world, base, id);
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
        await insertPassportRow(client, p, bytes, header, fields);
        stored.push(p.uri);
      }
    } finally {
      client.release();
    }
    return { stored, deferred, mutations };
  },
};

/** Only the first gateway of the world map is consulted. */
const onlyFirstGateway: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const narrowed: CaptureWorld = {
      ...world,
      gatewaysForNamespace: (ns) => {
        const all = world.gatewaysForNamespace(ns);
        return all.length > 0 ? [all[0]!] : [];
      },
    };
    return referenceMetadataCapture.runPass(pool, narrowed, pending, opts);
  },
};

/** Trust GraphQL header when signature hashes to id is skipped. */
const trustHeaderWithoutIdHash: MetadataCapturePort = {
  async runPass(pool, world, pending) {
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
        const bases = world.gatewaysForNamespace(p.namespace);
        let header: SignatureHeader | null = null;
        for (const base of bases) {
          const h = await standFetchHeader(world, base, id);
          if (h.kind === "header") {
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
          const r = await standFetchRaw(world, base, id);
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
        await insertPassportRow(client, p, bytes, header, fields);
        stored.push(p.uri);
      }
    } finally {
      client.release();
    }
    return { stored, deferred, mutations };
  },
};

/** Accept a signature whose SHA-256 is not the id. */
const acceptSigNotId: MetadataCapturePort = {
  async runPass(pool, world, pending) {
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
        const bases = world.gatewaysForNamespace(p.namespace);
        let header: SignatureHeader | null = null;
        for (const base of bases) {
          const h = await standFetchHeader(world, base, id);
          if (h.kind !== "header") continue;
          header = h.header;
          break;
        }
        if (header == null) {
          deferred.push(p.uri);
          continue;
        }
        let bytes: Uint8Array | null = null;
        for (const base of bases) {
          const r = await standFetchRaw(world, base, id);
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
        await insertPassportRow(client, p, bytes, header, fields);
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
      const base = world.gatewaysForNamespace(p.namespace)[0];
      if (base == null) {
        deferred.push(p.uri);
        continue;
      }
      const raw = await standFetchRaw(world, base, id);
      const hdr = await standFetchHeader(world, base, id);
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
      await insertPassportRow(client, p, raw.bytes, hdr.header, {
        vin: "vin" in fields ? fields.vin : null,
        make: "make" in fields ? fields.make : null,
        model: "model" in fields ? fields.model : null,
        year: "year" in fields ? fields.year : null,
      });
      stored.push(p.uri);
    }
  } finally {
    client.release();
  }
  return { stored, deferred, mutations };
}

const readOversizedToEnd: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const lifted: CaptureWorld = {
      ...world,
      maxBytes: Number.MAX_SAFE_INTEGER,
    };
    return referenceMetadataCapture.runPass(pool, lifted, pending, opts);
  },
};

/** Treat every pending URI as a final outage: skip transport entirely. */
const outageIsFinal: MetadataCapturePort = {
  async runPass(_pool, _world, _pending) {
    resetCaptureAttempts();
    return { stored: [], deferred: [], mutations: 0 };
  },
};

const storeUnreadable: MetadataCapturePort = {
  async runPass(pool, world, pending) {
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
        const bases = world.gatewaysForNamespace(p.namespace);
        let header: SignatureHeader | null = null;
        for (const base of bases) {
          const h = await standFetchHeader(world, base, id);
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
          const r = await standFetchRaw(world, base, id);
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
        await insertPassportRow(client, p, bytes, header, {
          vin: null,
          make: null,
          model: null,
          year: null,
        });
        stored.push(p.uri);
      }
    } finally {
      client.release();
    }
    return { stored, deferred, mutations };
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

/** Outside-form URIs rewritten to an ar:// id that is not pending. */
const REWRITTEN_OUTSIDE_ID = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

const acceptBadUri: MetadataCapturePort = {
  async runPass(pool, world, pending, opts) {
    const forced: PendingUri[] = pending.map((p) => {
      if (arIdFromUri(p.uri) != null) return p;
      return {
        ...p,
        uri: `ar://${REWRITTEN_OUTSIDE_ID}`,
      };
    });
    return referenceMetadataCapture.runPass(pool, world, forced, opts);
  },
};

/** Product GraphQL query that omits `signature` — recorded answers refuse it. */
const queryWithoutSignature: MetadataCapturePort = {
  runPass: (pool, world, pending) =>
    runWithHeaderParse(
      pool,
      world,
      pending,
      parseStandSignatureHeader,
      STAND_GRAPHQL_QUERY_WITHOUT_SIGNATURE,
    ),
};

const PENDING_TYPE3: readonly PendingUri[] = [
  {
    kind: "passport",
    namespace: HARNESS_NAMESPACE,
    uri: harnessPassportUri("type3"),
    becameCurrentAtSec: null,
  },
];

const PENDING_RQBK: readonly PendingUri[] = [
  {
    kind: "passport",
    namespace: HARNESS_NAMESPACE,
    uri: `ar://${RECORDED_IDS.type3Sandbox84532}`,
    becameCurrentAtSec: null,
  },
];

/** Second pending URI so the union includes another namespace's gateway. */
const UNION_OTHER_ID = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

const PENDING_UNION: readonly PendingUri[] = [
  {
    kind: "passport",
    namespace: HARNESS_NAMESPACE,
    uri: harnessPassportUri("type3"),
    becameCurrentAtSec: null,
  },
  {
    kind: "passport",
    namespace: 11155111,
    uri: `ar://${UNION_OTHER_ID}`,
    becameCurrentAtSec: null,
  },
];

/** Outside-form URI plus a valid pending URI (request_scope must still catch). */
const PENDING_BAD_AND_VALID: readonly PendingUri[] = [
  {
    kind: "passport",
    namespace: HARNESS_NAMESPACE,
    uri: "https://example.invalid/meta.json",
    becameCurrentAtSec: null,
  },
  {
    kind: "passport",
    namespace: HARNESS_NAMESPACE,
    uri: harnessPassportUri("type3"),
    becameCurrentAtSec: null,
  },
];

function scenarioHarnessType3(): CaptureScenario {
  return {
    createWorld: () => worldWithHarnessPassport(),
    pending: PENDING_TYPE3,
  };
}

function scenarioRqbk(): CaptureScenario {
  return {
    createWorld: () => worldWithRqbk(),
    pending: PENDING_RQBK,
  };
}

function scenarioBrokenHeaderOnly(): CaptureScenario {
  return {
    createWorld: () => worldWithHarnessPassport({ brokenHeaderOnly: true }),
    pending: PENDING_TYPE3,
  };
}

function scenarioBrokenFirstGoodSecond(): CaptureScenario {
  return {
    createWorld: () => worldWithHarnessPassport({ brokenHeaderFirst: true }),
    pending: PENDING_TYPE3,
  };
}

function scenarioUnion(): CaptureScenario {
  return {
    createWorld: () => {
      const recorded = createRecordedFetch(brokenFirstGoodSecondRoutes());
      return worldFromRecorded(recorded, {
        gatewaysForNamespace: (ns) => {
          if (ns === HARNESS_NAMESPACE) return [HARNESS_GATEWAY_A];
          if (ns === 11155111) return [HARNESS_GATEWAY_B];
          return [];
        },
      });
    },
    pending: PENDING_UNION,
  };
}

function scenarioOversized(): CaptureScenario {
  return {
    createWorld: () => {
      const recorded = createRecordedFetch(harnessPassportRoutes("type3"));
      return worldFromRecorded(recorded, {
        // Cap below the harness passport body so the product abandons.
        maxBytes: 64,
        gatewaysForNamespace: singleGatewayMap(),
      });
    },
    pending: PENDING_TYPE3,
  };
}

function scenarioBadUri(): CaptureScenario {
  return {
    createWorld: () => {
      // Valid pending URI has routes; rewritten outside-form id does not.
      const recorded = createRecordedFetch(harnessPassportRoutes("type3"));
      return worldFromRecorded(recorded, {
        gatewaysForNamespace: singleGatewayMap(),
      });
    },
    pending: PENDING_BAD_AND_VALID,
  };
}

export const PLANTED_CAPTURE_DEFECTS: readonly PlantedCaptureDefect[] = [
  {
    key: "signature_type_number_check",
    property: "P4",
    doc: "number check on GraphQL signatureType restored (rejects non-number)",
    scenario: scenarioRqbk(),
    port: {
      runPass: (pool, world, pending) =>
        runWithHeaderParse(
          pool,
          world,
          pending,
          parseRequiringSignatureTypeNumber,
        ),
    },
  },
  {
    key: "size_number_check",
    property: "P4",
    doc: "number check on GraphQL data.size restored (rejects non-number size)",
    scenario: scenarioRqbk(),
    port: {
      runPass: (pool, world, pending) =>
        runWithHeaderParse(pool, world, pending, parseRequiringSizeNumber),
    },
  },
  {
    key: "union_gateways",
    property: "request_scope",
    doc: "URI tried against the union of all pending namespaces' gateways",
    scenario: scenarioUnion(),
    port: unionGateways,
  },
  {
    key: "transport_bypassed",
    property: "P4",
    doc: "simulated world returns parsed headers and skips the product HTTP parser",
    scenario: scenarioRqbk(),
    port: transportBypassed,
  },
  {
    key: "only_first_gateway",
    property: "P4",
    doc: "only the first gateway tried, with the recorded broken header first",
    scenario: scenarioBrokenFirstGoodSecond(),
    port: onlyFirstGateway,
  },
  {
    key: "header_without_proof",
    property: "P3",
    doc: "a header from GraphQL trusted without the proof",
    scenario: scenarioBrokenHeaderOnly(),
    port: trustHeaderWithoutIdHash,
  },
  {
    key: "sig_verifies_not_id",
    property: "P3",
    doc: "a signature that verifies but whose SHA-256 is not the id",
    scenario: scenarioBrokenHeaderOnly(),
    port: acceptSigNotId,
  },
  {
    key: "body_without_proof",
    property: "P3",
    doc: "a body stored without the proof",
    scenario: scenarioBrokenHeaderOnly(),
    port: { runPass: storeWithoutProof },
  },
  {
    key: "oversized_read_to_end",
    property: "P3",
    doc: "a body over the limit read to the end",
    scenario: scenarioOversized(),
    port: readOversizedToEnd,
  },
  {
    key: "outage_final",
    property: "P4",
    doc: "an outage treated as final",
    scenario: scenarioHarnessType3(),
    port: outageIsFinal,
  },
  {
    key: "unreadable_stored",
    property: "P3",
    doc: "an unreadable body stored",
    scenario: scenarioHarnessType3(),
    port: storeUnreadable,
  },
  {
    key: "two_step_write",
    property: "P3",
    doc: "a document written in two steps",
    scenario: scenarioHarnessType3(),
    port: twoStepWrite,
  },
  {
    key: "uri_outside_form",
    property: "request_scope",
    doc: "a request for a URI outside the accepted form",
    scenario: scenarioBadUri(),
    port: acceptBadUri,
  },
  {
    key: "query_without_signature",
    property: "P4",
    doc: "GraphQL query without signature field (recorded answers refuse it)",
    scenario: scenarioHarnessType3(),
    port: queryWithoutSignature,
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
