/**
 * Sole SQL read owner for chain-sharded passport entity UNION (S7c-4).
 * One statement per call — EVM Ponder tables + kargain_svm_projection (chain
 * facts), joined to kargain_metadata documents through ponder-metadata-join.
 */

import pg from "pg";
import { getAddress } from "viem";

import {
  parsePassportEntityOrigin,
  type PassportEntityOrigin,
} from "../../lib/passport/passport-entity-origin.js";
import {
  vinCheckFromDocument,
  type VinCheck,
} from "../../lib/passport/vin-check.js";
import { NON_EVM_NAMESPACE_MIN } from "../../lib/web3/kargain-namespace.js";

import {
  passportDocumentJoinSql,
  passportDocumentSelectSql,
  PASSPORT_DOCUMENT_TABLE,
} from "./ponder-metadata-join.js";
import { indexerReadNamespaceIds } from "./ponder-read-namespaces.js";
import { ponderQualifiedTable } from "./ponder-writer-schema.js";

/** Facts of the chain tables (EVM Ponder + SVM projection). */
export type PassportChainFactsRow = {
  id: string;
  chainId: number;
  entityOrigin: PassportEntityOrigin;
  owner: string;
  status: string;
  verifier: string;
  verifiedAt: bigint;
  tokenUri: string;
  lastDisputer: string;
  disputeReason: string;
  disputeWithdrawnAt: bigint;
  lastVerificationResetAt: bigint;
  lastMetadataChangeAt: bigint;
  verificationResetCount: number;
  hadDispute: boolean;
  lastDisputeResolvedAt: bigint;
  lastDisputeTerminal: string;
  disputeOpenedAt: bigint;
  disputeDeposit: bigint | null;
  createdAt: bigint;
  updatedAt: bigint;
};

/** Fields joined from the stored document; '' / 0 when absent. */
export type PassportDocumentFields = {
  coverPhotoUri: string;
  vin: string;
  make: string;
  model: string;
  year: number;
  mileageKm: number;
  fuelType: string;
  bodyType: string;
  transmission: string;
  condition: string;
  vehicleType: string;
  colour: string;
  locationLabel: string;
  locationPlaceId: string;
  locationCountryCode: string;
};

/** Chain facts and document fields: what one row maps to before vinCheck. */
export type PassportEntityFields = PassportChainFactsRow &
  PassportDocumentFields;

/** Full entity row; `vinCheck` is set only by attachVinChecks. */
export type PassportEntityRow = PassportEntityFields & { vinCheck: VinCheck };

export type PassportEntityClassification<R> =
  | { kind: "found"; row: R }
  | { kind: "not_indexed"; row: R };

export type PassportEntityLoadResult =
  | PassportEntityClassification<PassportEntityRow>
  | { kind: "not_found" };

export type PassportEntityQueryOptions = {
  /** Test-only override — production uses indexerReadNamespaceIds(). */
  namespaces?: readonly number[];
  /** Test-only: omit SVM arm for negative-control proofs. */
  includeSvmProjection?: boolean;
  /**
   * List/browse loaders default to minted-only. By-id resolution always loads
   * any origin so pre_mint can be named `not_indexed`.
   */
  mintedOnly?: boolean;
};

export type PassportEntityBrowseFilters = {
  owner?: string;
  status?: string;
  vin?: string;
  verifier?: string;
  verifiedFirst?: boolean;
  limit: number;
  offset: number;
};

export type VerifierVerificationCountRow = {
  verifier: string;
  total: number;
};

const PASSPORT_ENTITY_SELECT_LIST = `id,
  chain_id,
  entity_origin,
  owner,
  status,
  verifier,
  verified_at,
  token_uri,
  last_disputer,
  dispute_reason,
  dispute_withdrawn_at,
  last_verification_reset_at,
  last_metadata_change_at,
  verification_reset_count,
  had_dispute,
  last_dispute_resolved_at,
  last_dispute_terminal,
  dispute_opened_at,
  dispute_deposit,
  created_at,
  updated_at`;

function passportEntityEvmSelect(): string {
  return `SELECT
  ${PASSPORT_ENTITY_SELECT_LIST}
FROM ${ponderQualifiedTable("passport")}`;
}

const PASSPORT_ENTITY_SVM_SELECT = `SELECT
  ${PASSPORT_ENTITY_SELECT_LIST}
FROM kargain_svm_projection.passport`;

const PASSPORT_STATUS_ORDER_SQL = `CASE status
  WHEN 'VERIFIED' THEN 0
  WHEN 'UNVERIFIED' THEN 1
  WHEN 'DISPUTED' THEN 2
  ELSE 3 END`;

let poolSingleton: pg.Pool | null = null;

export function getEntityPool(): pg.Pool {
  if (!poolSingleton) {
    const connectionString =
      process.env.DATABASE_URL?.trim() ??
      process.env.SVM_INGEST_DATABASE_URL?.trim();
    if (!connectionString) {
      throw new Error(
        "DATABASE_URL or SVM_INGEST_DATABASE_URL required for passport entity UNION reads",
      );
    }
    poolSingleton = new pg.Pool({ connectionString });
  }
  return poolSingleton;
}

export function resolveEntityNamespaces(
  opts?: PassportEntityQueryOptions,
): number[] {
  if (opts?.namespaces != null) return [...opts.namespaces];
  return [...indexerReadNamespaceIds()];
}

/** Product default is always the SVM UNION arm; `false` is test-only omit. */
export function resolveIncludeSvmProjection(
  opts?: PassportEntityQueryOptions,
): boolean {
  if (opts?.includeSvmProjection != null) return opts.includeSvmProjection;
  return true;
}

/** List loaders default minted-only; by-id never filters. */
export function resolveMintedOnly(opts?: PassportEntityQueryOptions): boolean {
  if (opts?.mintedOnly != null) return opts.mintedOnly;
  return true;
}

export type PassportEntityPgRow = {
  id: string;
  chain_id: number;
  entity_origin: string;
  owner: string;
  status: string;
  verifier: string;
  verified_at: string;
  token_uri: string;
  cover_photo_uri: string;
  vin: string;
  make: string;
  model: string;
  year: number;
  mileage_km: number;
  last_disputer: string;
  dispute_reason: string;
  dispute_withdrawn_at: string;
  last_verification_reset_at: string;
  has_document: boolean;
  last_metadata_change_at: string;
  verification_reset_count: number;
  had_dispute: boolean;
  last_dispute_resolved_at: string;
  last_dispute_terminal: string;
  dispute_opened_at: string;
  fuel_type: string;
  body_type: string;
  transmission: string;
  condition: string;
  vehicle_type: string;
  colour: string;
  location_label: string;
  location_place_id: string;
  location_country_code: string;
  dispute_deposit: string | null;
  created_at: string;
  updated_at: string;
};

export function mapPassportEntityRow(row: PassportEntityPgRow): PassportEntityFields {
  return {
    id: row.id,
    chainId: row.chain_id,
    entityOrigin: parsePassportEntityOrigin(row.entity_origin),
    owner: row.owner,
    status: row.status,
    verifier: row.verifier,
    verifiedAt: BigInt(row.verified_at),
    tokenUri: row.token_uri,
    coverPhotoUri: row.cover_photo_uri,
    vin: row.vin,
    make: row.make,
    model: row.model,
    year: row.year,
    mileageKm: row.mileage_km,
    lastDisputer: row.last_disputer,
    disputeReason: row.dispute_reason,
    disputeWithdrawnAt: BigInt(row.dispute_withdrawn_at),
    lastVerificationResetAt: BigInt(row.last_verification_reset_at),
    lastMetadataChangeAt: BigInt(row.last_metadata_change_at),
    verificationResetCount: row.verification_reset_count,
    hadDispute: row.had_dispute,
    lastDisputeResolvedAt: BigInt(row.last_dispute_resolved_at),
    lastDisputeTerminal: row.last_dispute_terminal,
    disputeOpenedAt: BigInt(row.dispute_opened_at),
    fuelType: row.fuel_type,
    bodyType: row.body_type,
    transmission: row.transmission,
    condition: row.condition,
    vehicleType: row.vehicle_type,
    colour: row.colour,
    locationLabel: row.location_label,
    locationPlaceId: row.location_place_id,
    locationCountryCode: row.location_country_code,
    disputeDeposit:
      row.dispute_deposit != null ? BigInt(row.dispute_deposit) : null,
    createdAt: BigInt(row.created_at),
    updatedAt: BigInt(row.updated_at),
  };
}

export function classifyPassportEntityRow<
  R extends { entityOrigin: PassportEntityOrigin },
>(row: R): PassportEntityClassification<R> {
  if (row.entityOrigin === "pre_mint") {
    return { kind: "not_indexed", row };
  }
  return { kind: "found", row };
}

/** Chain facts only: EVM Ponder passport + SVM projection, no document columns. */
function buildPassportChainUnionSubquery(
  includeSvm: boolean,
  namespaceParam: string,
): string {
  const evm = `${passportEntityEvmSelect()}
    WHERE chain_id = ANY(${namespaceParam}::int[])`;
  if (!includeSvm) return `(${evm})`;
  const svm = `${PASSPORT_ENTITY_SVM_SELECT}
    WHERE chain_id = ANY(${namespaceParam}::int[])`;
  return `(${evm} UNION ALL ${svm})`;
}

/**
 * Passport entity relation: chain facts LEFT JOINed to the document, with
 * document fields and `has_document`. `vinCheck` is not SQL: it is attached
 * after the load by attachVinChecks (one batched COUNT per page).
 */
export function buildPassportEntityUnionSubquery(
  _namespaces: readonly number[],
  includeSvm: boolean,
): string {
  return buildPassportEntityUnionSubqueryWithParam(includeSvm, "$1");
}

/**
 * Per-row entity lookup for consignment browse: each arm filters by primary key
 * so the planner uses the passport index instead of materialising the union.
 */
export function buildPassportEntityLateralJoin(args: {
  includeSvm: boolean;
  namespaceParam: string;
  tokenIdExpr: string;
  alias: string;
}): string {
  const evm = `${passportEntityEvmSelect()}
    WHERE id = ${args.tokenIdExpr}
      AND chain_id = ANY(${args.namespaceParam}::int[])
      AND entity_origin = 'minted'`;
  const chain = args.includeSvm
    ? `(${evm} UNION ALL ${PASSPORT_ENTITY_SVM_SELECT}
    WHERE id = ${args.tokenIdExpr}
      AND chain_id = ANY(${args.namespaceParam}::int[])
      AND entity_origin = 'minted')`
    : `(${evm})`;
  // No row cap: each arm filters by primary key, so at most one row per arm.
  // A duplicate match must surface as multiple join rows, not a silent pick.
  return `LEFT JOIN LATERAL (
    SELECT passport_chain.*,
      ${passportDocumentSelectSql()}
    FROM ${chain} AS passport_chain
    ${passportDocumentJoinSql({ passportAlias: "passport_chain" })}
  ) ${args.alias} ON true`;
}

function buildPassportEntityUnionSubqueryWithParam(
  includeSvm: boolean,
  namespaceParam: string,
): string {
  const chain = buildPassportChainUnionSubquery(includeSvm, namespaceParam);
  return `(SELECT passport_chain.*,
    ${passportDocumentSelectSql()}
  FROM ${chain} AS passport_chain
  ${passportDocumentJoinSql({ passportAlias: "passport_chain" })})`;
}

export type VinCheckAttachArgs = {
  namespaces: readonly number[];
  includeSvm: boolean;
  pool: pg.Pool;
};

/**
 * COUNT SQL issued by attachVinChecks: minted passports of the same namespaces
 * with a document whose VIN is in the page VIN set, grouped by (vin, VM scope).
 */
export function buildVinCheckCountSql(
  includeSvm: boolean,
  namespaceParam: string,
  vinsParam: string,
): string {
  const chain = buildPassportChainUnionSubquery(includeSvm, namespaceParam);
  const vmScope = `(m.chain_id >= ${NON_EVM_NAMESPACE_MIN})`;
  return `SELECT d.vin AS vin, ${vmScope} AS is_svm, COUNT(*)::int AS total
    FROM (SELECT id, chain_id, token_uri
      FROM ${chain} AS minted_chain
      WHERE entity_origin = 'minted') AS m
    JOIN ${PASSPORT_DOCUMENT_TABLE} AS d
      ON (d.namespace, d.uri) = (m.chain_id, m.token_uri)
    WHERE d.vin = ANY(${vinsParam}::text[])
    GROUP BY d.vin, ${vmScope}`;
}

/**
 * Sole owner of `vinCheck`: maps raw rows and builds the full entity row.
 * One COUNT query for the page via buildVinCheckCountSql. A minted row
 * subtracts itself.
 */
export async function attachVinChecks(
  raws: readonly PassportEntityPgRow[],
  args: VinCheckAttachArgs,
): Promise<PassportEntityRow[]> {
  const vins = new Set<string>();
  for (const raw of raws) {
    if (raw.has_document && raw.vin.trim() !== "") vins.add(raw.vin);
  }
  const totals = new Map<string, number>();
  if (vins.size > 0) {
    const res = await args.pool.query<{
      vin: string;
      is_svm: boolean;
      total: number;
    }>(buildVinCheckCountSql(args.includeSvm, "$1", "$2"), [
      [...args.namespaces],
      [...vins],
    ]);
    for (const r of res.rows) {
      totals.set(`${r.is_svm}:${r.vin}`, Number(r.total));
    }
  }

  return raws.map((raw) => {
    const fields = mapPassportEntityRow(raw);
    const isSvm = raw.chain_id >= NON_EVM_NAMESPACE_MIN;
    const total = totals.get(`${isSvm}:${raw.vin}`) ?? 0;
    const self = fields.entityOrigin === "minted" ? 1 : 0;
    return {
      ...fields,
      vinCheck: vinCheckFromDocument({
        hasDocument: raw.has_document,
        vin: raw.vin,
        otherWithSameVin: Math.max(0, total - self),
      }),
    };
  });
}

function vinCheckArgs(
  namespaces: readonly number[],
  opts: PassportEntityQueryOptions | undefined,
  pool: pg.Pool,
): VinCheckAttachArgs {
  return {
    namespaces,
    includeSvm: resolveIncludeSvmProjection(opts),
    pool,
  };
}

function buildEntityUnionFromClause(args: {
  namespaces: readonly number[];
  includeSvmProjection: boolean;
  params: unknown[];
}): string {
  args.params.push(args.namespaces);
  const namespaceParam = `$${args.params.length}`;
  return buildPassportEntityUnionSubqueryWithParam(
    args.includeSvmProjection,
    namespaceParam,
  );
}

function buildEntityWhereClauses(
  filters: Partial<PassportEntityBrowseFilters> & {
    ids?: string[];
    verifierExact?: string;
    statusExact?: string;
    chainId?: number;
    mintedOnly?: boolean;
  },
  params: unknown[],
): string[] {
  const where: string[] = [];

  if (filters.mintedOnly !== false) {
    params.push("minted");
    where.push(`entity_origin = $${params.length}`);
  }

  if (filters.chainId != null) {
    params.push(filters.chainId);
    where.push(`chain_id = $${params.length}`);
  }

  if (filters.ids != null && filters.ids.length > 0) {
    params.push(filters.ids);
    where.push(`id = ANY($${params.length}::text[])`);
  }
  if (filters.owner != null) {
    params.push(filters.owner);
    where.push(`owner = $${params.length}`);
  }
  if (filters.statusExact != null) {
    params.push(filters.statusExact);
    where.push(`status = $${params.length}`);
  } else if (filters.status != null) {
    params.push(filters.status);
    where.push(`status = $${params.length}`);
  }
  if (filters.vin != null) {
    params.push(filters.vin);
    where.push(`vin = $${params.length}`);
  }
  if (filters.verifierExact != null) {
    params.push(filters.verifierExact);
    where.push(`verifier = $${params.length}`);
  } else if (filters.verifier != null) {
    params.push(getAddress(filters.verifier));
    where.push(`verifier = $${params.length}`);
  }

  return where;
}

function buildEntityOrderBy(verifiedFirst?: boolean): string {
  if (verifiedFirst !== false) {
    return `ORDER BY ${PASSPORT_STATUS_ORDER_SQL}, created_at DESC, id DESC`;
  }
  return `ORDER BY created_at DESC, id DESC`;
}

export async function loadPassportEntityById(
  tokenId: string,
  opts?: PassportEntityQueryOptions,
  pool: pg.Pool = getEntityPool(),
): Promise<PassportEntityRow | null> {
  const result = await resolvePassportEntityById(tokenId, opts, pool);
  if (result.kind === "not_found") return null;
  return result.row;
}

export async function resolvePassportEntityById(
  tokenId: string,
  opts?: PassportEntityQueryOptions,
  pool: pg.Pool = getEntityPool(),
): Promise<PassportEntityLoadResult> {
  const namespaces = resolveEntityNamespaces(opts);
  const params: unknown[] = [];
  const fromSql = buildEntityUnionFromClause({
    namespaces,
    includeSvmProjection: resolveIncludeSvmProjection(opts),
    params,
  });
  params.push(tokenId);
  const tokenParam = `$${params.length}`;
  const sql = `SELECT * FROM ${fromSql} AS passport_union
    WHERE id = ${tokenParam}
    LIMIT 1`;
  const res = await pool.query<PassportEntityPgRow>(sql, params);
  const raw = res.rows[0];
  if (!raw) return { kind: "not_found" };
  const [row] = await attachVinChecks(
    [raw],
    vinCheckArgs(namespaces, opts, pool),
  );
  return classifyPassportEntityRow(row!);
}

export async function loadPassportEntitiesBrowse(
  filters: PassportEntityBrowseFilters,
  opts?: PassportEntityQueryOptions,
  pool: pg.Pool = getEntityPool(),
): Promise<{ rows: PassportEntityRow[]; total: number }> {
  const namespaces = resolveEntityNamespaces(opts);
  const params: unknown[] = [];
  const fromSql = buildEntityUnionFromClause({
    namespaces,
    includeSvmProjection: resolveIncludeSvmProjection(opts),
    params,
  });
  const where = buildEntityWhereClauses(
    { ...filters, mintedOnly: resolveMintedOnly(opts) },
    params,
  );
  const whereClause =
    where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const orderBy = buildEntityOrderBy(filters.verifiedFirst);

  params.push(filters.limit);
  const limitParam = `$${params.length}`;
  params.push(filters.offset);
  const offsetParam = `$${params.length}`;

  const baseSql = `SELECT * FROM ${fromSql} AS passport_union ${whereClause}`;
  const [rowsRes, totalRes] = await Promise.all([
    pool.query<PassportEntityPgRow>(
      `${baseSql} ${orderBy} LIMIT ${limitParam} OFFSET ${offsetParam}`,
      params,
    ),
    pool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM (${baseSql}) AS counted`,
      params.slice(0, params.length - 2),
    ),
  ]);

  return {
    rows: await attachVinChecks(
      rowsRes.rows,
      vinCheckArgs(namespaces, opts, pool),
    ),
    total: totalRes.rows[0]?.total ?? 0,
  };
}

export async function loadPassportEntitiesFiltered(
  filters: Partial<PassportEntityBrowseFilters> & {
    ids?: string[];
    verifierExact?: string;
    statusExact?: string;
    chainId?: number;
  },
  opts?: PassportEntityQueryOptions,
  pool: pg.Pool = getEntityPool(),
): Promise<PassportEntityRow[]> {
  const namespaces = resolveEntityNamespaces(opts);
  const params: unknown[] = [];
  const fromSql = buildEntityUnionFromClause({
    namespaces,
    includeSvmProjection: resolveIncludeSvmProjection(opts),
    params,
  });
  const where = buildEntityWhereClauses(
    { ...filters, mintedOnly: resolveMintedOnly(opts) },
    params,
  );
  const whereClause =
    where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const sql = `SELECT * FROM ${fromSql} AS passport_union ${whereClause}
    ORDER BY created_at DESC, id DESC`;
  const res = await pool.query<PassportEntityPgRow>(sql, params);
  return attachVinChecks(res.rows, vinCheckArgs(namespaces, opts, pool));
}

export async function loadPassportEntitiesByIds(
  ids: readonly string[],
  opts?: PassportEntityQueryOptions,
  pool: pg.Pool = getEntityPool(),
): Promise<PassportEntityRow[]> {
  if (ids.length === 0) return [];
  const namespaces = resolveEntityNamespaces(opts);
  const params: unknown[] = [];
  const fromSql = buildEntityUnionFromClause({
    namespaces,
    includeSvmProjection: resolveIncludeSvmProjection(opts),
    params,
  });
  const where = buildEntityWhereClauses(
    { ids: [...ids], mintedOnly: resolveMintedOnly(opts) },
    params,
  );
  const sql = `SELECT * FROM ${fromSql} AS passport_union
    WHERE ${where.join(" AND ")}`;
  const res = await pool.query<PassportEntityPgRow>(sql, params);
  return attachVinChecks(res.rows, vinCheckArgs(namespaces, opts, pool));
}

export async function loadPassportEntitiesByOwner(
  owner: string,
  opts?: PassportEntityQueryOptions,
  pool: pg.Pool = getEntityPool(),
): Promise<PassportEntityRow[]> {
  const namespaces = resolveEntityNamespaces(opts);
  const params: unknown[] = [];
  const fromSql = buildEntityUnionFromClause({
    namespaces,
    includeSvmProjection: resolveIncludeSvmProjection(opts),
    params,
  });
  const where = buildEntityWhereClauses(
    { owner, mintedOnly: resolveMintedOnly(opts) },
    params,
  );
  const sql = `SELECT * FROM ${fromSql} AS passport_union
    WHERE ${where.join(" AND ")}
    ORDER BY created_at DESC, id DESC`;
  const res = await pool.query<PassportEntityPgRow>(sql, params);
  return attachVinChecks(res.rows, vinCheckArgs(namespaces, opts, pool));
}

export async function countVerifiedPassportsByVerifier(
  opts?: PassportEntityQueryOptions,
  pool: pg.Pool = getEntityPool(),
): Promise<VerifierVerificationCountRow[]> {
  const namespaces = resolveEntityNamespaces(opts);
  const params: unknown[] = [];
  const fromSql = buildEntityUnionFromClause({
    namespaces,
    includeSvmProjection: resolveIncludeSvmProjection(opts),
    params,
  });
  params.push("minted");
  const originParam = `$${params.length}`;
  params.push("VERIFIED");
  const statusParam = `$${params.length}`;
  const sql = `SELECT verifier, COUNT(*)::int AS total
    FROM ${fromSql} AS passport_union
    WHERE entity_origin = ${originParam}
      AND status = ${statusParam} AND verifier <> ''
    GROUP BY verifier`;
  const res = await pool.query<{ verifier: string; total: number }>(sql, params);
  return res.rows.map((row) => ({
    verifier: row.verifier,
    total: row.total,
  }));
}

export async function loadVerifiedPassportsByVerifier(
  verifier: string,
  pagination: { limit: number; offset: number },
  opts?: PassportEntityQueryOptions,
  pool: pg.Pool = getEntityPool(),
): Promise<PassportEntityRow[]> {
  const namespaces = resolveEntityNamespaces(opts);
  const params: unknown[] = [];
  const fromSql = buildEntityUnionFromClause({
    namespaces,
    includeSvmProjection: resolveIncludeSvmProjection(opts),
    params,
  });
  const where = buildEntityWhereClauses(
    {
      verifierExact: getAddress(verifier),
      statusExact: "VERIFIED",
      mintedOnly: resolveMintedOnly(opts),
    },
    params,
  );
  params.push(pagination.limit);
  const limitParam = `$${params.length}`;
  params.push(pagination.offset);
  const offsetParam = `$${params.length}`;
  const sql = `SELECT * FROM ${fromSql} AS passport_union
    WHERE ${where.join(" AND ")}
    ORDER BY verified_at DESC, id DESC
    LIMIT ${limitParam} OFFSET ${offsetParam}`;
  const res = await pool.query<PassportEntityPgRow>(sql, params);
  return attachVinChecks(res.rows, vinCheckArgs(namespaces, opts, pool));
}

export type PassportEntityStatusCounts = {
  UNVERIFIED: number;
  VERIFIED: number;
  DISPUTED: number;
};

function emptyEntityStatusCounts(): PassportEntityStatusCounts {
  return { UNVERIFIED: 0, VERIFIED: 0, DISPUTED: 0 };
}

function foldEntityStatusCounts(
  rows: Array<{ status: string | null; total: number }>,
): PassportEntityStatusCounts {
  const counts = emptyEntityStatusCounts();
  for (const row of rows) {
    const status = row.status ?? "UNVERIFIED";
    if (status in counts) {
      counts[status as keyof PassportEntityStatusCounts] += Number(row.total);
    }
  }
  return counts;
}

export async function loadPassportEntityStatusCounts(
  opts?: PassportEntityQueryOptions,
  pool: pg.Pool = getEntityPool(),
): Promise<PassportEntityStatusCounts> {
  const namespaces = resolveEntityNamespaces(opts);
  const params: unknown[] = [];
  const fromSql = buildEntityUnionFromClause({
    namespaces,
    includeSvmProjection: resolveIncludeSvmProjection(opts),
    params,
  });
  params.push("minted");
  const originParam = `$${params.length}`;
  const sql = `SELECT status, COUNT(*)::int AS total
    FROM ${fromSql} AS passport_union
    WHERE entity_origin = ${originParam}
    GROUP BY status`;
  const res = await pool.query<{ status: string | null; total: number }>(sql, params);
  return foldEntityStatusCounts(res.rows);
}
