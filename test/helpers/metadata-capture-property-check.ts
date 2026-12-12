/**
 * Property checkers for planted capture controls (ADR 0020 Context 9 / §c).
 * Plant and product run the same scenario; the plant must violate the named
 * property and the product must not.
 */

import type pg from "pg";

import {
  proveMetadataDocument,
  signatureIdMatches,
} from "./metadata-ans104-proof.ts";
import { parseStandSignatureHeader } from "./metadata-capture-header-parse.ts";
import {
  AR_ID_RE,
  arIdFromUri,
  type CapturePassResult,
  type PendingUri,
  type PropertyId,
  type PropertyViolation,
} from "./metadata-capture-port.ts";
import {
  parseKarProFields,
  parsePassportFields,
} from "./metadata-capture-reference.ts";
import { METADATA_SCHEMA } from "./metadata-capture-schema.ts";
import {
  recordedGraphqlRequestFor,
  type FetchLogEntry,
  type MetadataCaptureWorld,
} from "./metadata-capture-sim.ts";

export type CheckContext = {
  pool: pg.Pool;
  world: MetadataCaptureWorld;
  pending: readonly PendingUri[];
  result: CapturePassResult;
  /** Snapshot of the fetch log from the pass under test (before checker fetches). */
  fetchLog: readonly FetchLogEntry[];
};

async function standHeader(
  world: MetadataCaptureWorld,
  base: string,
  id: string,
): Promise<{ kind: "header"; header: import("../fixtures/ar-gateway-metadata/index.ts").SignatureHeader } | null> {
  const url = `${base.replace(/\/$/, "")}/graphql`;
  const graphqlRequest = recordedGraphqlRequestFor(world, base, id);
  if (graphqlRequest == null) return null;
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
    if (!res.ok) return null;
    const json: unknown = await res.json();
    if (json == null || typeof json !== "object") return null;
    const tx = (json as { data?: { transaction?: unknown } }).data?.transaction;
    const header = parseStandSignatureHeader(tx ?? null);
    if (header == null) return null;
    if (!signatureIdMatches(header.signature, header.id) || header.id !== id) {
      return null;
    }
    return { kind: "header", header };
  } catch {
    return null;
  }
}

async function standRaw(
  world: MetadataCaptureWorld,
  base: string,
  id: string,
): Promise<Uint8Array | null> {
  const url = `${base.replace(/\/$/, "")}/raw/${id}`;
  try {
    const res = await world.fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(world.timeoutMs),
      redirect: "manual",
    });
    if (!res.ok) return null;
    const lengthHeader = res.headers.get("content-length");
    if (lengthHeader != null) {
      const length = Number(lengthHeader);
      if (Number.isFinite(length) && length > world.maxBytes) return null;
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > world.maxBytes) return null;
    return buf;
  } catch {
    return null;
  }
}

/** True when some gateway of the URI's namespace can prove the document. */
export async function namespaceCanProve(
  world: MetadataCaptureWorld,
  pending: PendingUri,
): Promise<boolean> {
  const id = arIdFromUri(pending.uri);
  if (id == null) return false;
  const bases = world.gatewaysForNamespace(pending.namespace);
  let header = null as null | import("../fixtures/ar-gateway-metadata/index.ts").SignatureHeader;
  for (const base of bases) {
    const h = await standHeader(world, base, id);
    if (h != null) {
      header = h.header;
      break;
    }
  }
  if (header == null) return false;
  for (const base of bases) {
    const bytes = await standRaw(world, base, id);
    if (bytes == null) continue;
    const proof = await proveMetadataDocument(bytes, header);
    if (proof.ok) {
      const fields =
        pending.kind === "passport"
          ? parsePassportFields(bytes)
          : parseKarProFields(bytes);
      if (fields != null) return true;
    }
  }
  return false;
}

function gatewayBaseOfUrl(url: string): string {
  const u = new URL(url);
  return `${u.protocol}//${u.host}`;
}

/**
 * P3: every stored row is complete, proves against its id (stand proof), is
 * accepted by the parser, matches parser fields, and respects the body limit.
 * Also: at most one insert per stored URI plus the pass mark (no two-step write).
 */
export async function checkP3(ctx: CheckContext): Promise<PropertyViolation[]> {
  const violations: PropertyViolation[] = [];
  const { pool, world, result } = ctx;

  const maxMutations = result.stored.length + 1;
  if (result.mutations > maxMutations) {
    violations.push({
      property: "P3",
      message: `mutations ${result.mutations} exceed one insert per stored URI plus pass mark (${maxMutations})`,
    });
  }

  const passports = await pool.query(
    `SELECT namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year
     FROM ${METADATA_SCHEMA}.passport_document`,
  );
  for (const row of passports.rows) {
    const bytes = row.bytes as Buffer;
    if (bytes.byteLength > world.maxBytes) {
      violations.push({
        property: "P3",
        message: `stored ${row.uri} exceeds body limit (${bytes.byteLength} > ${world.maxBytes})`,
      });
      continue;
    }
    const header = {
      id: arIdFromUri(String(row.uri)) ?? "",
      signature: String(row.signature),
      owner: { key: String(row.owner) },
      recipient: String(row.target ?? ""),
      anchor: row.anchor == null || row.anchor === "" ? null : String(row.anchor),
      tags: row.tags as Array<{ name: string; value: string }>,
    };
    if (!header.id) {
      violations.push({
        property: "P3",
        message: `stored ${row.uri} is outside the accepted URI form`,
      });
      continue;
    }
    const proof = await proveMetadataDocument(bytes, header);
    if (!proof.ok) {
      violations.push({
        property: "P3",
        message: `stored ${row.uri} does not prove against its id`,
      });
      continue;
    }
    const fields = parsePassportFields(bytes);
    if (fields == null) {
      violations.push({
        property: "P3",
        message: `stored ${row.uri} is not accepted by the passport parser`,
      });
      continue;
    }
    if (
      (row.vin ?? null) !== fields.vin ||
      (row.make ?? null) !== fields.make ||
      (row.model ?? null) !== fields.model ||
      (row.year ?? null) !== fields.year
    ) {
      violations.push({
        property: "P3",
        message: `stored ${row.uri} fields do not match the parser`,
      });
    }
  }

  const karPros = await pool.query(
    `SELECT namespace, uri, bytes, signature, owner, target, anchor, tags, slug
     FROM ${METADATA_SCHEMA}.kar_pro_document`,
  );
  for (const row of karPros.rows) {
    const bytes = row.bytes as Buffer;
    if (bytes.byteLength > world.maxBytes) {
      violations.push({
        property: "P3",
        message: `stored ${row.uri} exceeds body limit`,
      });
      continue;
    }
    const header = {
      id: arIdFromUri(String(row.uri)) ?? "",
      signature: String(row.signature),
      owner: { key: String(row.owner) },
      recipient: String(row.target ?? ""),
      anchor: row.anchor == null || row.anchor === "" ? null : String(row.anchor),
      tags: row.tags as Array<{ name: string; value: string }>,
    };
    if (!header.id) {
      violations.push({
        property: "P3",
        message: `stored ${row.uri} is outside the accepted URI form`,
      });
      continue;
    }
    const proof = await proveMetadataDocument(bytes, header);
    if (!proof.ok) {
      violations.push({
        property: "P3",
        message: `stored ${row.uri} does not prove against its id`,
      });
      continue;
    }
    const fields = parseKarProFields(bytes);
    if (fields == null) {
      violations.push({
        property: "P3",
        message: `stored ${row.uri} is not accepted by the KarPro parser`,
      });
    }
  }

  return violations;
}

/**
 * P4: if any gateway of the namespace row can serve a proveable, parser-accepted
 * body, the document is captured on this pass.
 */
export async function checkP4(ctx: CheckContext): Promise<PropertyViolation[]> {
  const violations: PropertyViolation[] = [];
  for (const p of ctx.pending) {
    if (!AR_ID_RE.test(p.uri.trim())) continue;
    if (ctx.result.stored.includes(p.uri)) continue;
    const can = await namespaceCanProve(ctx.world, p);
    if (can) {
      violations.push({
        property: "P4",
        message: `${p.uri}: namespace gateways can prove but the document was not captured`,
      });
    }
  }
  return violations;
}

/**
 * ADR §c request scope: every recorded request is for an accepted pending URI
 * and goes only to a read gateway of that URI's namespace. A request the
 * checker cannot attribute is a violation.
 */
export function checkRequestScope(ctx: CheckContext): PropertyViolation[] {
  const violations: PropertyViolation[] = [];
  const byId = new Map<string, PendingUri>();
  for (const p of ctx.pending) {
    const id = arIdFromUri(p.uri);
    if (id != null) byId.set(id, p);
  }

  for (const req of ctx.fetchLog) {
    const id = req.arId;
    if (id == null) {
      violations.push({
        property: "request_scope",
        message: `unattributed request ${req.method} ${req.url}`,
      });
      continue;
    }
    const owner = byId.get(id);
    if (owner == null) {
      violations.push({
        property: "request_scope",
        message: `request for id ${id} without an accepted pending URI`,
      });
      continue;
    }
    const base = gatewayBaseOfUrl(req.url);
    const allowed = ctx.world.gatewaysForNamespace(owner.namespace);
    if (!allowed.includes(base)) {
      violations.push({
        property: "request_scope",
        message: `request for ${owner.uri} to ${base} outside namespace ${owner.namespace} gateways`,
      });
    }
  }

  return violations;
}

export async function checkProperty(
  property: PropertyId,
  ctx: CheckContext,
): Promise<PropertyViolation[]> {
  if (property === "P3") return checkP3(ctx);
  if (property === "P4") return checkP4(ctx);
  if (property === "request_scope") return checkRequestScope(ctx);
  return [
    {
      property,
      message: `no checker for property ${property}`,
    },
  ];
}
