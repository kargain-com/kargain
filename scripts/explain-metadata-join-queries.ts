/**
 * EXPLAIN ANALYZE for ADR 0020 / #101 switch: every measured SQL is built by
 * calling the production owners (buildPassportEntityUnionSubquery,
 * buildVinCheckCountSql, buildConsignmentBrowseListQuery). Dataset includes
 * consignments; each RESULT line reports rows returned next to the time.
 *
 * Usage (from repo root):
 *   node --import tsx scripts/explain-metadata-join-queries.ts
 *
 * Owns its Postgres container (kargain-explain-metadata-join) and removes it
 * with its volume on exit.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import pg from "pg";

import { applyMetadataCaptureSchema } from "../lib/metadata-capture/schema.ts";
import { NON_EVM_NAMESPACE_MIN } from "../lib/web3/kargain-namespace.ts";
import {
  buildConsignmentBaseConditionsRaw,
  buildConsignmentBrowseListQuery,
} from "../src/lib/passport-entity-browse-sql.ts";
import {
  buildPassportEntityUnionSubquery,
  buildVinCheckCountSql,
} from "../src/lib/ponder-passport-entity.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);
process.env.DATABASE_SCHEMA = "kargain";

const PG_NAME = "kargain-explain-metadata-join";
const PG_PORT = 55447;
const DATABASE_URL = `postgresql://ponder:explain_local@127.0.0.1:${PG_PORT}/kargain_ponder`;
const HUB = 84532;
const SVM = 2_000_000_000 + 40168;
const N = 100_000;
const PAGE = 24;
const CONSIGNMENT_EVERY = 200;

function sh(cmd: string): string {
  const r = spawnSync("bash", ["-lc", cmd], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`${cmd}\n${r.stderr || r.stdout}`);
  }
  return r.stdout;
}

function cleanup(): void {
  spawnSync("docker", ["rm", "-f", "-v", PG_NAME], { encoding: "utf8" });
}

process.on("exit", cleanup);
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(143);
});

cleanup();
sh(
  `docker run -d --name ${PG_NAME} -e POSTGRES_DB=kargain_ponder -e POSTGRES_USER=ponder -e POSTGRES_PASSWORD=explain_local -p 127.0.0.1:${PG_PORT}:5432 postgres:16-alpine`,
);
for (let i = 0; i < 120; i++) {
  const r = spawnSync(
    "docker",
    ["exec", PG_NAME, "pg_isready", "-U", "ponder", "-d", "kargain_ponder"],
    { encoding: "utf8" },
  );
  if (r.status === 0) break;
  await new Promise((resolve) => setTimeout(resolve, 500));
}
await new Promise((resolve) => setTimeout(resolve, 1500));
sh(
  `docker exec -i ${PG_NAME} psql -U ponder -d kargain_ponder < ${ROOT}/svm-ingest/db/projection-schema.sql`,
);

const pool = new pg.Pool({ connectionString: DATABASE_URL });
await applyMetadataCaptureSchema(pool);

await pool.query(`
CREATE SCHEMA IF NOT EXISTS kargain;
CREATE TABLE IF NOT EXISTS kargain.passport (
  id text PRIMARY KEY,
  chain_id int NOT NULL,
  entity_origin text NOT NULL,
  owner text NOT NULL,
  status text NOT NULL,
  verifier text NOT NULL DEFAULT '',
  verified_at bigint NOT NULL DEFAULT 0,
  token_uri text NOT NULL DEFAULT '',
  last_disputer text NOT NULL DEFAULT '',
  dispute_reason text NOT NULL DEFAULT '',
  dispute_withdrawn_at bigint NOT NULL DEFAULT 0,
  last_verification_reset_at bigint NOT NULL DEFAULT 0,
  last_metadata_change_at bigint NOT NULL DEFAULT 0,
  verification_reset_count int NOT NULL DEFAULT 0,
  had_dispute boolean NOT NULL DEFAULT false,
  last_dispute_resolved_at bigint NOT NULL DEFAULT 0,
  last_dispute_terminal text NOT NULL DEFAULT '',
  dispute_opened_at bigint NOT NULL DEFAULT 0,
  dispute_deposit bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
)`);
await pool.query(
  `CREATE INDEX IF NOT EXISTS passport_status_idx ON kargain.passport (status)`,
);
await pool.query(`
CREATE TABLE IF NOT EXISTS kargain.consignment (
  id text PRIMARY KEY,
  chain_id int NOT NULL,
  mode text NOT NULL,
  mode_contract text NOT NULL,
  token_id text NOT NULL,
  sale_ordinal int NOT NULL DEFAULT 0,
  seller text NOT NULL,
  agent text NOT NULL DEFAULT '',
  asset text NOT NULL,
  denomination_kind int NOT NULL DEFAULT 0,
  currency_code text NOT NULL DEFAULT '',
  floor numeric NOT NULL DEFAULT 0,
  compensation_form int NOT NULL DEFAULT 0,
  commission_bps int NOT NULL DEFAULT 0,
  price numeric NOT NULL DEFAULT 0,
  platform_fee_bps int NOT NULL DEFAULT 0,
  phase text NOT NULL,
  close_reason int,
  opened_at bigint NOT NULL,
  closed_at bigint,
  recall_requested_at bigint,
  buyer text NOT NULL DEFAULT '',
  settlement_note_set_at bigint,
  settlement_note_setter text NOT NULL DEFAULT '',
  open_tx_hash text NOT NULL DEFAULT '',
  open_log_index int NOT NULL DEFAULT 0,
  updated_at bigint NOT NULL
)`);

console.log("seeding…");
const owner = "0x" + "11".repeat(20);
const batch = 2500;
let consignmentCount = 0;
for (let start = 0; start < N; start += batch) {
  const end = Math.min(N, start + batch);
  const passRows: unknown[][] = [];
  const svmRows: unknown[][] = [];
  const docRows: unknown[][] = [];
  const consRows: unknown[][] = [];
  for (let i = start; i < end; i++) {
    const isSvm = i % 10 === 0;
    const chainId = isSvm ? SVM : HUB;
    const id = String(i + 1);
    const uri = `ar://${createHash("sha256").update(String(i)).digest("base64url").slice(0, 43)}`;
    const vin =
      i % 50 === 0 ? `VIN-DUP-${Math.floor(i / 50) % 200}` : `VIN-UNIQUE-${i}`;
    const make = i % 5 === 0 ? "Honda" : i % 5 === 1 ? "Toyota" : "Ford";
    const ts = 1_700_000_000 + i;
    const row = [
      id,
      chainId,
      "minted",
      owner,
      "VERIFIED",
      "",
      0,
      uri,
      "",
      "",
      0,
      0,
      0,
      0,
      false,
      0,
      "",
      0,
      null,
      ts,
      ts,
    ];
    if (isSvm) svmRows.push(row);
    else passRows.push(row);
    docRows.push([
      chainId,
      uri,
      Buffer.from([0]),
      "sig",
      "owner",
      "",
      "",
      [],
      vin,
      make,
      "Civic",
      2018,
      "",
    ]);
    // Open lots on Honda EVM passports (i ≡ 5 mod 200): make filter must see rows.
    if (!isSvm && i % CONSIGNMENT_EVERY === 5) {
      consignmentCount += 1;
      consRows.push([
        `c-${id}`,
        chainId,
        "fixed",
        "0x" + "22".repeat(20),
        id,
        0,
        owner,
        "",
        "native",
        0,
        "",
        0,
        0,
        0,
        0,
        0,
        "open",
        null,
        ts,
        null,
        null,
        "",
        null,
        "",
        "",
        0,
        ts,
      ]);
    }
  }
  const insertPass = async (table: string, rows: unknown[][]) => {
    if (!rows.length) return;
    const cols = 21;
    const values: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    for (const r of rows) {
      values.push(
        `(${Array.from({ length: cols }, () => `$${p++}`).join(",")})`,
      );
      params.push(...r);
    }
    await pool.query(
      `INSERT INTO ${table} (
        id, chain_id, entity_origin, owner, status, verifier, verified_at, token_uri,
        last_disputer, dispute_reason, dispute_withdrawn_at, last_verification_reset_at,
        last_metadata_change_at, verification_reset_count, had_dispute,
        last_dispute_resolved_at, last_dispute_terminal, dispute_opened_at,
        dispute_deposit, created_at, updated_at
      ) VALUES ${values.join(",")}`,
      params,
    );
  };
  await insertPass("kargain.passport", passRows);
  await insertPass("kargain_svm_projection.passport", svmRows);
  {
    const values: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    for (const r of docRows) {
      values.push(
        `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++}::jsonb,$${p++},$${p++},$${p++},$${p++},$${p++})`,
      );
      params.push(...r);
    }
    await pool.query(
      `INSERT INTO kargain_metadata.passport_document
        (namespace, uri, bytes, signature, owner, target, anchor, tags, vin, make, model, year, cover_photo_uri)
       VALUES ${values.join(",")}`,
      params,
    );
  }
  if (consRows.length) {
    const values: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    for (const r of consRows) {
      values.push(
        `(${Array.from({ length: r.length }, () => `$${p++}`).join(",")})`,
      );
      params.push(...r);
    }
    await pool.query(
      `INSERT INTO kargain.consignment (
        id, chain_id, mode, mode_contract, token_id, sale_ordinal, seller, agent, asset,
        denomination_kind, currency_code, floor, compensation_form, commission_bps, price,
        platform_fee_bps, phase, close_reason, opened_at, closed_at, recall_requested_at,
        buyer, settlement_note_set_at, settlement_note_setter, open_tx_hash, open_log_index, updated_at
      ) VALUES ${values.join(",")}`,
      params,
    );
  }
  if (start % 10000 === 0) console.log(`seeded ${end}/${N}`);
}

await pool.query(
  `CREATE INDEX IF NOT EXISTS consignment_token_idx ON kargain.consignment (chain_id, token_id)`,
);
await pool.query(
  `CREATE INDEX IF NOT EXISTS consignment_token_id_idx ON kargain.consignment (token_id)`,
);
await pool.query(
  `CREATE INDEX IF NOT EXISTS consignment_phase_idx ON kargain.consignment (chain_id, mode, phase)`,
);
await pool.query(
  `CREATE INDEX IF NOT EXISTS consignment_seller_idx ON kargain.consignment (seller)`,
);
await pool.query(
  `CREATE INDEX IF NOT EXISTS consignment_opened_at_idx ON kargain.consignment (phase, opened_at DESC, id DESC)`,
);
await pool.query(
  `CREATE INDEX IF NOT EXISTS consignment_open_opened_at_idx ON kargain.consignment (opened_at DESC, id DESC) WHERE phase = 'open'`,
);
await pool.query(
  `CREATE INDEX IF NOT EXISTS passport_chain_id_idx ON kargain.passport (chain_id)`,
);
await pool.query(
  `CREATE INDEX IF NOT EXISTS passport_id_chain_idx ON kargain.passport (id, chain_id)`,
);
await pool.query(`SET random_page_cost = 1.1`);
await pool.query(`SET work_mem = '64MB'`);
await pool.query(`ANALYZE kargain.passport`);
await pool.query(`ANALYZE kargain_svm_projection.passport`);
await pool.query(`ANALYZE kargain_metadata.passport_document`);
await pool.query(`ANALYZE kargain.consignment`);

const namespaces = [HUB, SVM];
const union = buildPassportEntityUnionSubquery(namespaces, true);

const listSql = `SELECT * FROM ${union} AS passport_union
  WHERE entity_origin = 'minted'
  ORDER BY created_at DESC, id DESC
  LIMIT ${PAGE}`;

const makeFilterSql = `SELECT * FROM ${union} AS passport_union
  WHERE entity_origin = 'minted' AND lower(make) = lower($2)
  ORDER BY created_at DESC, id DESC
  LIMIT ${PAGE}`;

const makeCountSql = `SELECT COUNT(*)::int AS total FROM ${union} AS passport_union
  WHERE entity_origin = 'minted' AND lower(make) = lower($2)`;

const vinCountSql = buildVinCheckCountSql(true, "$1", "$2");

const baseConditions = buildConsignmentBaseConditionsRaw({
  active: true,
  openPhases: ["open"],
  allPhases: new Set(["open", "closed"]),
});
// Acceptance: consignment browse is its own measurement (not the make filter).
const browse = buildConsignmentBrowseListQuery({
  namespaces,
  includeSvmProjection: true,
  filters: {},
  baseConditions,
  pagination: { limit: PAGE, offset: 0 },
});
if (browse.empty) {
  throw new Error("consignment browse builder returned empty (unexpected)");
}

const out: string[] = [];
out.push("COMMAND");
out.push("node --import tsx scripts/explain-metadata-join-queries.ts");
out.push("");
out.push("DATASET");
out.push(
  `passports=${N} documents=${N} consignments=${consignmentCount} namespaces=[${HUB},${SVM}] svm_share=10% vin_dup_every=50 makes={Honda,Toyota,Ford} page=${PAGE}`,
);
out.push("");
out.push("SQL_SOURCE");
out.push(
  "passport_list / make_filter_*: buildPassportEntityUnionSubquery (src/lib/ponder-passport-entity.ts) + passportDocumentJoinSql / passportDocumentSelectSql (src/lib/ponder-metadata-join.ts)",
);
out.push(
  "passport_list_vin_counts: buildVinCheckCountSql (same owner as attachVinChecks)",
);
out.push(
  "consignment_browse: buildConsignmentBrowseListQuery (src/lib/passport-entity-browse-sql.ts) active open lots",
);
out.push("");

async function measure(
  name: string,
  sql: string,
  params: unknown[],
): Promise<void> {
  out.push(`===== ${name} =====`);
  out.push("COMMAND:");
  out.push(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`);
  out.push(`PARAMS: ${JSON.stringify(params)}`);
  // Warm the buffers once so ANALYZE measures the steady plan, not cold I/O.
  await pool.query(sql, params);
  const planRes = await pool.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
  const plan = planRes.rows.map((r) => r["QUERY PLAN"]).join("\n");
  out.push(plan);
  const m = /Execution Time: ([0-9.]+) ms/.exec(plan);
  const ms = m ? Number(m[1]) : NaN;
  const data = await pool.query(sql, params);
  const rows =
    name === "make_filter_count"
      ? Number((data.rows[0] as { total: number }).total)
      : data.rowCount ?? data.rows.length;
  const pass = Number.isFinite(ms) && ms < 100 && rows > 0;
  out.push(
    `RESULT ${name}: ${ms} ms rows=${rows} ${pass ? "PASS" : "FAIL"}`,
  );
  out.push("");
  console.log(`RESULT ${name}: ${ms} ms rows=${rows} ${pass ? "PASS" : "FAIL"}`);
}

const page = await pool.query(listSql, [namespaces]);
const vins = [
  ...new Set(
    page.rows
      .map((r) => String((r as { vin?: string }).vin ?? ""))
      .filter((v) => v.length > 0),
  ),
];

console.log(
  `DATASET passports=${N} documents=${N} consignments=${consignmentCount} namespaces=[${HUB},${SVM}] svm_share=10% vin_dup_every=50 makes={Honda,Toyota,Ford} page=${PAGE}`,
);
console.log(`NON_EVM_NAMESPACE_MIN=${NON_EVM_NAMESPACE_MIN}`);

await measure("passport_list", listSql, [namespaces]);
await measure("passport_list_vin_counts", vinCountSql, [namespaces, vins]);
await measure("make_filter_list", makeFilterSql, [namespaces, "Honda"]);
await measure("make_filter_count", makeCountSql, [namespaces, "Honda"]);
await measure("consignment_browse", browse.sql, browse.params);

const summary = out.filter(
  (l) =>
    l.startsWith("RESULT") ||
    l.startsWith("DATASET") ||
    l.startsWith("passports=") ||
    l.startsWith("COMMAND") ||
    l.startsWith("node --import"),
);
console.log(summary.join("\n"));
console.log("--- full plan ---");
console.log(out.join("\n"));

await pool.end();
cleanup();
process.exit(0);
