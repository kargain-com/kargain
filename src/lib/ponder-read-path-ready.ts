/**
 * Sole owner of read-path readiness for Ponder HTTP UNION reads.
 *
 * Ponder reserved `/ready` answers sync state only. This owner proves that the
 * product read path can execute the same EVM + empty-SVM-arm SQL forms the API
 * serves, and names missing relations when the path is unreadable.
 */
import pg from "pg";

import { METADATA_SCHEMA } from "../../lib/metadata-capture/schema-name.js";

import {
  karProDocumentJoinSql,
  karProDocumentSelectSql,
} from "./ponder-metadata-join.js";
import { buildBrowseFromClause } from "./passport-entity-browse-sql.js";
import { buildPassportEntityUnionSubquery, getEntityPool } from "./ponder-passport-entity.js";
import {
  buildUnionPassportRecordsSql,
  buildUnionUriHistorySql,
} from "./ponder-passport-provenance.js";
import { indexerReadNamespaceIds } from "./ponder-read-namespaces.js";
import { ponderQualifiedTable } from "./ponder-writer-schema.js";

const SVM_PROJECTION_REQUIRED = [
  "kargain_svm_projection.passport",
  "kargain_svm_projection.passport_record",
  "kargain_svm_projection.passport_uri_history",
  "kargain_svm_projection.custody_determining_event",
] as const;

const METADATA_REQUIRED = [
  `${METADATA_SCHEMA}.passport_document`,
  `${METADATA_SCHEMA}.kar_pro_document`,
  `${METADATA_SCHEMA}.capture_pass`,
] as const;

const WRITER_REQUIRED_TABLES = [
  "consignment",
  "passport",
  "verifier",
  "passport_record",
  "passport_uri_history",
  "bridge_crossing",
  "custody_determining_event",
] as const;

/** Relations the read path must see; writer tables come from DATABASE_SCHEMA. */
export function readPathRequiredRelations(): readonly string[] {
  return [
    ...WRITER_REQUIRED_TABLES.map((t) => ponderQualifiedTable(t)),
    ...SVM_PROJECTION_REQUIRED,
    ...METADATA_REQUIRED,
  ];
}

export const READ_PATH_PROBE_NAMES = [
  "passport_entity_union",
  "consignment_browse_from_clause",
  "passport_record_union",
  "passport_uri_history_union",
  "passport_custody_sources",
  "verifier_document_join",
] as const;

export type ReadPathProbeName = (typeof READ_PATH_PROBE_NAMES)[number];

/** Facts served when ready — declared↔served fail instruments pin both directions. */
export const READ_PATH_READY_SERVED_FACTS = [
  "status",
  "checkedRelations",
  "probeQueries",
] as const;

/** Facts served when not ready. */
export const READ_PATH_NOT_READY_SERVED_FACTS = [
  "status",
  "checkedRelations",
  "missingRelations",
] as const;

export function assertReadPathServedFacts(
  body: Record<string, unknown>,
  ready: boolean,
): void {
  const declared = ready
    ? READ_PATH_READY_SERVED_FACTS
    : READ_PATH_NOT_READY_SERVED_FACTS;
  const served = Object.keys(body).sort();
  const expected: string[] = [...declared].sort();
  const missing = expected.filter((k) => !served.includes(k));
  const extra = served.filter((k) => !expected.includes(k));
  if (missing.length > 0) {
    throw new Error(
      `read_path_ready_declared_fact_missing: ${missing.join(",")}`,
    );
  }
  if (extra.length > 0) {
    throw new Error(
      `read_path_ready_undeclared_fact_served: ${extra.join(",")}`,
    );
  }
}

export type ReadPathReadyResult =
  | {
      ready: true;
      checkedRelations: readonly string[];
      probeQueries: readonly ReadPathProbeName[];
    }
  | {
      ready: false;
      checkedRelations: readonly string[];
      missingRelations: string[];
    };

async function missingRelations(pool: pg.Pool): Promise<string[]> {
  const required = readPathRequiredRelations();
  const checks = await Promise.all(
    required.map(async (rel) => {
      const res = await pool.query<{ reg: string | null }>(
        "SELECT to_regclass($1::text) AS reg",
        [rel],
      );
      return res.rows[0]?.reg == null ? rel : null;
    }),
  );
  const absent: string[] = [];
  for (const rel of checks) {
    if (rel != null) absent.push(rel);
  }
  absent.sort();
  return absent;
}

async function runProbeQueries(
  pool: pg.Pool,
  namespaces: readonly number[],
): Promise<readonly ReadPathProbeName[]> {
  const entityParams = [[...namespaces]];
  const entitySql = `SELECT 1
    FROM ${buildPassportEntityUnionSubquery(namespaces, true)} AS passport_union
    LIMIT 0`;
  const provenanceSql = buildUnionPassportRecordsSql({
    tokenId: "0",
    namespaces,
    includeSvmProjection: true,
    limit: 0,
  });
  const uriSql = buildUnionUriHistorySql({
    tokenId: "0",
    namespaces,
    includeSvmProjection: true,
  });
  // Same FROM clause the consignment browse API serves (LATERAL PK lookup).
  const browseParams: unknown[] = [];
  const browseFrom = buildBrowseFromClause({
    namespaces,
    includeSvmProjection: true,
    params: browseParams,
  });
  const browseSql = `SELECT c.id
    FROM ${browseFrom}
    LIMIT 0`;
  const verifierJoinSql = `SELECT v.id, ${karProDocumentSelectSql()}
    FROM ${ponderQualifiedTable("verifier")} AS v
    ${karProDocumentJoinSql({ profileAlias: "v" })}
    LIMIT 0`;
  const custodySql = `SELECT token_id
    FROM ${ponderQualifiedTable("custody_determining_event")}
    WHERE token_id = $1
    UNION ALL
    SELECT token_id
    FROM kargain_svm_projection.custody_determining_event
    WHERE token_id = $1 AND chain_id = ANY($2::int[])
    UNION ALL
    SELECT token_id
    FROM ${ponderQualifiedTable("bridge_crossing")}
    WHERE token_id = $1
    LIMIT 0`;

  await Promise.all([
    pool.query(entitySql, entityParams),
    pool.query(browseSql, browseParams),
    pool.query(provenanceSql.sql, provenanceSql.params),
    pool.query(uriSql.sql, uriSql.params),
    pool.query(custodySql, ["0", [...namespaces]]),
    pool.query(verifierJoinSql),
  ]);

  return READ_PATH_PROBE_NAMES;
}

export async function resolveReadPathReadiness(
  pool: pg.Pool = getEntityPool(),
): Promise<ReadPathReadyResult> {
  const checkedRelations = readPathRequiredRelations();
  const absent = await missingRelations(pool);
  if (absent.length > 0) {
    return {
      ready: false,
      checkedRelations,
      missingRelations: absent,
    };
  }

  const namespaces = indexerReadNamespaceIds();
  const probeQueries = await runProbeQueries(pool, namespaces);
  return {
    ready: true,
    checkedRelations,
    probeQueries,
  };
}
