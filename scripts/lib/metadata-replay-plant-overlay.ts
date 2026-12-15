/**
 * Scratch overlay for planted ADR 0020 indexing defects.
 * Copies the indexing tree into os.tmpdir(), applies one plant, and prints
 * OVERLAY_DIR=… for the harness. The product tree is never modified.
 *
 * Usage:
 *   node --import tsx scripts/lib/metadata-replay-plant-overlay.ts --plant=fetch
 *   node --import tsx scripts/lib/metadata-replay-plant-overlay.ts --plant=store_read
 *
 * fetch: handlers fetch metadata during index and the reader prefers denorm
 *   columns over the store join — P1 (gateway vs blocked) turns red.
 * store_read: handlers copy kargain_metadata into denorm columns during index —
 *   writer-schema rows diverge when the store is absent (index-equality red).
 */

import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

const TOP_LINKS = [
  "node_modules",
  "package.json",
  "pnpm-lock.yaml",
  "ponder.config.ts",
  "tsconfig.json",
  "tsconfig.ponder.json",
  "hardhat.config.ts",
  "deployments",
  "lib",
  "scripts",
  "abis",
  "contracts",
  "artifacts",
  ".node-version",
] as const;

function argValue(flag: string): string | null {
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const i = process.argv.indexOf(flag);
  if (i < 0) return null;
  return process.argv[i + 1] ?? null;
}

function replaceOnce(src: string, from: string, to: string): string {
  const i = src.indexOf(from);
  if (i < 0) {
    throw new Error(`plant overlay: anchor not found: ${from.slice(0, 80)}`);
  }
  if (src.indexOf(from, i + 1) >= 0) {
    throw new Error(
      `plant overlay: anchor matched more than once: ${from.slice(0, 80)}`,
    );
  }
  return src.slice(0, i) + to + src.slice(i + from.length);
}

const plant = (argValue("--plant") ?? "").trim();
if (plant !== "fetch" && plant !== "store_read") {
  console.error(
    "metadata-replay-plant-overlay: --plant=fetch|store_read required",
  );
  process.exit(2);
}

const SCHEMA_PASSPORT_ANCHOR = `    tokenUri: t.text().notNull().default(""),
    lastDisputer: t.text().notNull().default(""),`;

const SCHEMA_PASSPORT_DENORM = `    tokenUri: t.text().notNull().default(""),
    // planted denorm — not in the product schema
    make: t.text().notNull().default(""),
    vin: t.text().notNull().default(""),
    model: t.text().notNull().default(""),
    year: t.integer().notNull().default(0),
    lastDisputer: t.text().notNull().default(""),`;

const MINT_ANCHOR = `  await context.db.insert(passport).values({
    id: tokenId,
    chainId: origin,
    entityOrigin: "minted",
    owner: getAddress(event.args.to),
    status: "UNVERIFIED",
    verifier: "",
    verifiedAt: 0n,
    tokenUri: uri,
    lastMetadataChangeAt: uriBecameCurrentAt(null, 0n, uri, ts),
    ...passportMintTrustFields(ts),
  });`;

const FETCH_MINT = `  let plantedMake = "";
  let plantedVin = "";
  let plantedModel = "";
  let plantedYear = 0;
  {
    // planted fetch_inside_handler: network fetch during index
    const id = uri.startsWith("ar://") ? uri.slice("ar://".length) : uri;
    const base = (process.env.ARWEAVE_GATEWAY ?? "").replace(/\\/$/, "");
    if (base !== "") {
      try {
        const res = await fetch(\`\${base}/\${id}\`);
        if (res.ok) {
          const body = (await res.json()) as {
            make?: string;
            vin?: string;
            model?: string;
            year?: number;
          };
          plantedMake = body.make ?? "";
          plantedVin = body.vin ?? "";
          plantedModel = body.model ?? "";
          plantedYear = body.year ?? 0;
        }
      } catch {
        // blocked network → leave denorm empty
      }
    }
  }
  await context.db.insert(passport).values({
    id: tokenId,
    chainId: origin,
    entityOrigin: "minted",
    owner: getAddress(event.args.to),
    status: "UNVERIFIED",
    verifier: "",
    verifiedAt: 0n,
    tokenUri: uri,
    make: plantedMake,
    vin: plantedVin,
    model: plantedModel,
    year: plantedYear,
    lastMetadataChangeAt: uriBecameCurrentAt(null, 0n, uri, ts),
    ...passportMintTrustFields(ts),
  });`;

const STORE_READ_MINT = `  let plantedMake = "";
  let plantedVin = "";
  let plantedModel = "";
  let plantedYear = 0;
  {
    // planted handler_reads_stored_document: read store during index
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const r = await pool.query(
        \`SELECT vin, make, model, year
         FROM kargain_metadata.passport_document
         WHERE namespace = $1 AND uri = $2\`,
        [origin, uri],
      );
      const row = r.rows[0] as
        | { vin: string | null; make: string | null; model: string | null; year: number | null }
        | undefined;
      if (row) {
        plantedMake = row.make ?? "";
        plantedVin = row.vin ?? "";
        plantedModel = row.model ?? "";
        plantedYear = row.year ?? 0;
      }
    } finally {
      await pool.end();
    }
  }
  await context.db.insert(passport).values({
    id: tokenId,
    chainId: origin,
    entityOrigin: "minted",
    owner: getAddress(event.args.to),
    status: "UNVERIFIED",
    verifier: "",
    verifiedAt: 0n,
    tokenUri: uri,
    make: plantedMake,
    vin: plantedVin,
    model: plantedModel,
    year: plantedYear,
    lastMetadataChangeAt: uriBecameCurrentAt(null, 0n, uri, ts),
    ...passportMintTrustFields(ts),
  });`;

/** Prefer denorm columns on the passport table; skip the store join. */
const ENTITY_JOIN_ANCHOR = `  return \`(SELECT passport_chain.*,
    \${passportDocumentSelectSql()}
  FROM \${chain} AS passport_chain
  \${passportDocumentJoinSql({ passportAlias: "passport_chain" })})\`;`;

// Built so the overlay source contains real ${chain} for the entity template.
const ENTITY_DENORM_SELECT =
  "  return `(SELECT passport_chain.id, passport_chain.chain_id, passport_chain.entity_origin,\n" +
  "    passport_chain.owner, passport_chain.status, passport_chain.verifier,\n" +
  "    passport_chain.verified_at, passport_chain.token_uri,\n" +
  "    passport_chain.last_disputer, passport_chain.dispute_reason,\n" +
  "    passport_chain.dispute_withdrawn_at, passport_chain.last_verification_reset_at,\n" +
  "    passport_chain.last_metadata_change_at, passport_chain.verification_reset_count,\n" +
  "    passport_chain.had_dispute, passport_chain.last_dispute_resolved_at,\n" +
  "    passport_chain.last_dispute_terminal, passport_chain.dispute_opened_at,\n" +
  "    passport_chain.dispute_deposit, passport_chain.created_at, passport_chain.updated_at,\n" +
  "    (passport_chain.make <> '') AS has_document,\n" +
  "    passport_chain.vin AS vin,\n" +
  "    passport_chain.make AS make,\n" +
  "    passport_chain.model AS model,\n" +
  "    passport_chain.year AS year,\n" +
  "    '' AS cover_photo_uri,\n" +
  "    '' AS location_label,\n" +
  "    0 AS mileage_km,\n" +
  "    '' AS fuel_type,\n" +
  "    '' AS body_type,\n" +
  "    '' AS transmission,\n" +
  "    '' AS condition,\n" +
  "    '' AS vehicle_type,\n" +
  "    '' AS colour,\n" +
  "    '' AS location_place_id,\n" +
  "    '' AS location_country_code\n" +
  "  FROM ${chain} AS passport_chain)`;";

const SELECT_LIST_ANCHOR = `const PASSPORT_ENTITY_SELECT_LIST = \`id,
  chain_id,
  entity_origin,
  owner,
  status,
  verifier,
  verified_at,
  token_uri,
  last_disputer,`;

const SELECT_LIST_DENORM = `const PASSPORT_ENTITY_SELECT_LIST = \`id,
  chain_id,
  entity_origin,
  owner,
  status,
  verifier,
  verified_at,
  token_uri,
  make,
  vin,
  model,
  year,
  last_disputer,`;

const overlay = mkdtempSync(join(tmpdir(), "kargain-metadata-replay-plant-"));
try {
  for (const name of TOP_LINKS) {
    const target = join(ROOT, name);
    if (!existsSync(target)) continue;
    symlinkSync(target, join(overlay, name));
  }
  cpSync(join(ROOT, "src"), join(overlay, "src"), { recursive: true });
  cpSync(join(ROOT, "ponder.schema.ts"), join(overlay, "ponder.schema.ts"));

  writeFileSync(
    join(overlay, "ponder.schema.ts"),
    replaceOnce(
      readFileSync(join(overlay, "ponder.schema.ts"), "utf8"),
      SCHEMA_PASSPORT_ANCHOR,
      SCHEMA_PASSPORT_DENORM,
    ),
  );

  const indexPath = join(overlay, "src/index.ts");
  writeFileSync(
    indexPath,
    replaceOnce(
      readFileSync(indexPath, "utf8"),
      MINT_ANCHOR,
      plant === "fetch" ? FETCH_MINT : STORE_READ_MINT,
    ),
  );

  const entityPath = join(overlay, "src/lib/ponder-passport-entity.ts");
  let entitySrc = readFileSync(entityPath, "utf8");
  entitySrc = replaceOnce(entitySrc, ENTITY_JOIN_ANCHOR, ENTITY_DENORM_SELECT);
  entitySrc = replaceOnce(entitySrc, SELECT_LIST_ANCHOR, SELECT_LIST_DENORM);
  writeFileSync(entityPath, entitySrc);

  console.log(`OVERLAY_DIR=${overlay}`);
} catch (err) {
  rmSync(overlay, { recursive: true, force: true });
  throw err;
}
