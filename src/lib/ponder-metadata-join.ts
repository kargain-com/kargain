/**
 * Sole SQL join owner between Ponder passport/listing rows and the capture
 * store `kargain_metadata` (ADR 0020 §d). Fragments only — readers compose
 * them into one statement; no reader joins the capture store by hand.
 */

import { METADATA_SCHEMA } from "../../lib/metadata-capture/schema-name.js";
import { NON_EVM_NAMESPACE_MIN } from "../../lib/web3/kargain-namespace.js";

export const PASSPORT_DOCUMENT_TABLE = `${METADATA_SCHEMA}.passport_document`;
export const KAR_PRO_DOCUMENT_TABLE = `${METADATA_SCHEMA}.kar_pro_document`;

export const DEFAULT_PASSPORT_DOCUMENT_ALIAS = "pd";
export const DEFAULT_KAR_PRO_DOCUMENT_ALIAS = "kpd";

const SQL_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function ident(name: string): string {
  if (!SQL_IDENTIFIER.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return name;
}

/**
 * LEFT JOIN passport_document on (namespace, uri) = (chain_id, token_uri).
 * `passportAlias` must expose `chain_id` and `token_uri`.
 */
export function passportDocumentJoinSql(args: {
  passportAlias: string;
  documentAlias?: string;
}): string {
  const p = ident(args.passportAlias);
  const d = ident(args.documentAlias ?? DEFAULT_PASSPORT_DOCUMENT_ALIAS);
  return `LEFT JOIN ${PASSPORT_DOCUMENT_TABLE} AS ${d}
    ON (${d}.namespace, ${d}.uri) = (${p}.chain_id, ${p}.token_uri)`;
}

/**
 * LEFT JOIN kar_pro_document on (namespace, uri) = (chain_id, metadata_uri).
 * `profileAlias` must expose `chain_id` and `metadata_uri`.
 */
export function karProDocumentJoinSql(args: {
  profileAlias: string;
  documentAlias?: string;
}): string {
  const p = ident(args.profileAlias);
  const d = ident(args.documentAlias ?? DEFAULT_KAR_PRO_DOCUMENT_ALIAS);
  return `LEFT JOIN ${KAR_PRO_DOCUMENT_TABLE} AS ${d}
    ON (${d}.namespace, ${d}.uri) = (${p}.chain_id, ${p}.metadata_uri)`;
}

/** `fields` jsonb text at a key path, '' when absent. */
function textField(d: string, ...path: [string, ...string[]]): string {
  const last = path[path.length - 1];
  const parents = path.slice(0, -1).map((k) => `->'${k}'`).join("");
  return `COALESCE(${d}.fields${parents}->>'${last}', '')`;
}

/** Same coercion as the entity row: absent or out-of-range mileage reads 0. */
function mileageKmExpression(d: string): string {
  const raw = `${d}.fields->'mileageKm'`;
  const num = `(${d}.fields->>'mileageKm')::numeric`;
  return `CASE WHEN jsonb_typeof(${raw}) = 'number' THEN
      CASE WHEN ${num} BETWEEN 0 AND 2147483647 THEN round(${num})::integer ELSE 0 END
    ELSE 0 END`;
}

/**
 * Document-derived columns in the entity-row shape. Columns come from the
 * typed document columns; the rest from `fields` (parseMetadataJson output).
 * Absent document or field reads '' / 0 — never a guessed value.
 */
export function passportDocumentSelectSql(
  documentAlias: string = DEFAULT_PASSPORT_DOCUMENT_ALIAS,
): string {
  const d = ident(documentAlias);
  return `${d}.namespace IS NOT NULL AS has_document,
  COALESCE(${d}.vin, '') AS vin,
  COALESCE(${d}.make, '') AS make,
  COALESCE(${d}.model, '') AS model,
  COALESCE(${d}.year, 0) AS year,
  COALESCE(${d}.cover_photo_uri, '') AS cover_photo_uri,
  COALESCE(${d}.location_label, '') AS location_label,
  ${mileageKmExpression(d)} AS mileage_km,
  ${textField(d, "fuelType")} AS fuel_type,
  ${textField(d, "bodyType")} AS body_type,
  ${textField(d, "transmission")} AS transmission,
  ${textField(d, "condition")} AS condition,
  ${textField(d, "vehicleType")} AS vehicle_type,
  ${textField(d, "colour")} AS colour,
  ${textField(d, "location", "placeId")} AS location_place_id,
  ${textField(d, "location", "countryCode")} AS location_country_code`;
}

/** Kar Pro document-derived columns. */
export function karProDocumentSelectSql(
  documentAlias: string = DEFAULT_KAR_PRO_DOCUMENT_ALIAS,
): string {
  const d = ident(documentAlias);
  return `${d}.namespace IS NOT NULL AS has_document,
  COALESCE(${d}.slug, '') AS slug,
  ${textField(d, "location", "label")} AS location_label,
  ${textField(d, "location", "placeId")} AS location_place_id,
  ${textField(d, "location", "countryCode")} AS location_country_code`;
}

/** 0 for EVM, 1 for SVM — passports are compared only inside one VM scope. */
function vmScopeSql(chainId: string): string {
  return `CASE WHEN ${chainId} >= ${NON_EVM_NAMESPACE_MIN} THEN 1 ELSE 0 END`;
}

const VIN_GROUP_ALIAS = "vin_group";

/**
 * LEFT JOIN of the per-VIN passport counts that `vinCheckSelectSql` reads.
 * `mintedPassportsSql` is a FROM-able, already parameter-bound relation of the
 * minted passports exposing `chain_id` and `token_uri` (the caller owns which
 * rows count as passports). Only passports with a document and a VIN count.
 */
export function vinCheckJoinSql(args: {
  passportAlias: string;
  mintedPassportsSql: string;
  documentAlias?: string;
}): string {
  const p = ident(args.passportAlias);
  const d = ident(args.documentAlias ?? DEFAULT_PASSPORT_DOCUMENT_ALIAS);
  return `LEFT JOIN (
    SELECT vin_doc.vin AS vin,
      ${vmScopeSql("vin_src.chain_id")} AS vm,
      COUNT(*) AS passports
    FROM ${args.mintedPassportsSql} AS vin_src
    JOIN ${PASSPORT_DOCUMENT_TABLE} AS vin_doc
      ON (vin_doc.namespace, vin_doc.uri) = (vin_src.chain_id, vin_src.token_uri)
    WHERE vin_doc.vin IS NOT NULL AND btrim(vin_doc.vin) <> ''
    GROUP BY vin_doc.vin, ${vmScopeSql("vin_src.chain_id")}
  ) AS ${VIN_GROUP_ALIAS}
    ON ${VIN_GROUP_ALIAS}.vin = ${d}.vin
    AND ${VIN_GROUP_ALIAS}.vm = ${vmScopeSql(`${p}.chain_id`)}`;
}

/**
 * vinCheck expression: 'duplicate' | 'no_duplicate_found' | 'unknown'.
 * unknown without a document or without a VIN; duplicate when another minted
 * passport in the same VM scope has the same VIN and a document. The passport
 * itself is one of the counted passports when it is minted.
 * Requires `vinCheckJoinSql` in the same FROM; `passportAlias` exposes
 * `chain_id` and `entity_origin`.
 */
export function vinCheckSelectSql(args: {
  passportAlias: string;
  documentAlias?: string;
}): string {
  const p = ident(args.passportAlias);
  const d = ident(args.documentAlias ?? DEFAULT_PASSPORT_DOCUMENT_ALIAS);
  return `CASE
    WHEN ${d}.namespace IS NULL OR ${d}.vin IS NULL OR btrim(${d}.vin) = '' THEN 'unknown'
    WHEN COALESCE(${VIN_GROUP_ALIAS}.passports, 0)
      - CASE WHEN ${p}.entity_origin = 'minted' THEN 1 ELSE 0 END > 0 THEN 'duplicate'
    ELSE 'no_duplicate_found'
  END`;
}
