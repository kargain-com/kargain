/**
 * Verifier reads that need document fields (slug, location). Chain facts come
 * from the Ponder `verifier` table; the document is joined through
 * ponder-metadata-join (ADR 0020 §d).
 */

import type pg from "pg";

import {
  DEFAULT_KAR_PRO_DOCUMENT_ALIAS,
  karProDocumentJoinSql,
  karProDocumentSelectSql,
} from "./ponder-metadata-join.js";
import { getEntityPool } from "./ponder-passport-entity.js";
import { ponderQualifiedTable } from "./ponder-writer-schema.js";

export type VerifierIdentityRow = {
  id: string;
  chainId: number;
  address: string;
  category: number;
  name: string;
  slug: string;
  metadataURI: string;
  locationLabel: string;
  locationPlaceId: string;
  locationCountryCode: string;
  stakeAsset: string;
  stakeAmount: string;
  verificationFee: bigint;
  active: boolean;
  joinedAt: bigint;
  leftAt: bigint;
};

type VerifierPgRow = {
  id: string;
  chain_id: number;
  address: string;
  category: number;
  name: string;
  slug: string;
  metadata_uri: string;
  location_label: string;
  location_place_id: string;
  location_country_code: string;
  stake_asset: string;
  stake_amount: string;
  verification_fee: string;
  active: boolean;
  joined_at: string;
  left_at: string;
};

function verifierSelectFromSql(): string {
  return `SELECT v.id,
  v.chain_id,
  v.address,
  v.category,
  v.name,
  v.metadata_uri,
  v.stake_asset,
  v.stake_amount,
  v.verification_fee,
  v.active,
  v.joined_at,
  v.left_at,
  ${karProDocumentSelectSql()}
FROM ${ponderQualifiedTable("verifier")} AS v
${karProDocumentJoinSql({ profileAlias: "v" })}`;
}

function mapVerifierRow(row: VerifierPgRow): VerifierIdentityRow {
  return {
    id: row.id,
    chainId: row.chain_id,
    address: row.address,
    category: row.category,
    name: row.name,
    slug: row.slug,
    metadataURI: row.metadata_uri,
    locationLabel: row.location_label,
    locationPlaceId: row.location_place_id,
    locationCountryCode: row.location_country_code,
    stakeAsset: row.stake_asset,
    stakeAmount: row.stake_amount,
    verificationFee: BigInt(row.verification_fee),
    active: row.active,
    joinedAt: BigInt(row.joined_at),
    leftAt: BigInt(row.left_at),
  };
}

export async function loadActiveVerifiers(
  pool: pg.Pool = getEntityPool(),
): Promise<VerifierIdentityRow[]> {
  const res = await pool.query<VerifierPgRow>(
    `${verifierSelectFromSql()}
    WHERE v.active = true
    ORDER BY v.joined_at DESC, v.id ASC`,
  );
  return res.rows.map(mapVerifierRow);
}

export async function loadVerifierById(
  id: string,
  pool: pg.Pool = getEntityPool(),
): Promise<VerifierIdentityRow | null> {
  const res = await pool.query<VerifierPgRow>(
    `${verifierSelectFromSql()}
    WHERE v.id = $1
    LIMIT 1`,
    [id],
  );
  const row = res.rows[0];
  return row ? mapVerifierRow(row) : null;
}

/**
 * Active verifiers whose document carries `slug`, earliest joiner first so a
 * contested slug answers the same way on every read.
 */
export async function loadActiveVerifiersBySlug(
  slug: string,
  chainId: number | undefined,
  pool: pg.Pool = getEntityPool(),
): Promise<VerifierIdentityRow[]> {
  const params: unknown[] = [slug];
  let chainClause = "";
  if (chainId !== undefined) {
    params.push(chainId);
    chainClause = `AND v.chain_id = $${params.length}`;
  }
  const res = await pool.query<VerifierPgRow>(
    `${verifierSelectFromSql()}
    WHERE ${DEFAULT_KAR_PRO_DOCUMENT_ALIAS}.slug = $1 AND v.active = true ${chainClause}
    ORDER BY v.joined_at ASC, v.id ASC`,
    params,
  );
  return res.rows.map(mapVerifierRow);
}
