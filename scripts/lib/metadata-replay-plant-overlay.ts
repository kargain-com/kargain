/**
 * Scratch overlay for the planted `handler_reads_stored_document` case.
 * Copies the indexing tree into os.tmpdir(), patches passport + KarPro
 * metadata owners to read `kargain_metadata.*_document` instead of fetching,
 * and prints OVERLAY_DIR=… for the harness. Product tree is never modified.
 *
 * Usage: node --import tsx scripts/lib/metadata-replay-plant-overlay.ts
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
  "ponder.schema.ts",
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

function replaceOnce(src: string, from: string, to: string): string {
  const i = src.indexOf(from);
  if (i < 0) {
    throw new Error(
      `plant overlay: anchor not found: ${from.slice(0, 80)}`,
    );
  }
  if (src.indexOf(from, i + 1) >= 0) {
    throw new Error(
      `plant overlay: anchor matched more than once: ${from.slice(0, 80)}`,
    );
  }
  return src.slice(0, i) + to + src.slice(i + from.length);
}

const PASSPORT_FETCH = `  const indexed = await fetchMetadataFromUri(tokenUri, namespace);`;

const PASSPORT_STORE_READ = `  // planted handler_reads_stored_document: read store, never fetch
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let indexed: import("../../lib/passport/index-passport-metadata").IndexedPassportMetadata | null =
    null;
  try {
    const r = await pool.query(
      \`SELECT vin, make, model, year
       FROM kargain_metadata.passport_document
       WHERE namespace = $1 AND uri = $2\`,
      [namespace, tokenUri],
    );
    const row = r.rows[0] as
      | { vin: string | null; make: string | null; model: string | null; year: number | null }
      | undefined;
    if (row) {
      indexed = {
        vin: row.vin ?? "",
        make: row.make ?? "",
        model: row.model ?? "",
        year: row.year ?? 0,
        mileageKm: 0,
        fuelType: "",
        bodyType: "",
        transmission: "",
        condition: "",
        vehicleType: "",
        colour: "",
        locationLabel: "",
        locationPlaceId: "",
        locationCountryCode: "",
        coverPhotoUri: "",
      };
    }
  } finally {
    await pool.end();
  }`;

const KAR_PRO_FETCH = `    const text = await readMetadataDocument(metadataURI, namespace);
    if (text == null) return { ...EMPTY_INDEXED_KAR_PRO_METADATA };

    const metadata = parseKarProMetadataJson(text);
    const location = metadata?.location;
    return {
      slug: metadata?.slug ?? "",
      locationLabel: location?.label ?? "",
      locationPlaceId: location?.placeId ?? "",
      locationCountryCode: location?.countryCode ?? "",
    };`;

const KAR_PRO_STORE_READ = `    // planted handler_reads_stored_document: read store, never fetch
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const r = await pool.query(
        \`SELECT slug FROM kargain_metadata.kar_pro_document
         WHERE namespace = $1 AND uri = $2\`,
        [namespace, metadataURI],
      );
      const row = r.rows[0] as { slug: string | null } | undefined;
      if (!row) return { ...EMPTY_INDEXED_KAR_PRO_METADATA };
      return {
        slug: row.slug ?? "",
        locationLabel: "",
        locationPlaceId: "",
        locationCountryCode: "",
      };
    } finally {
      await pool.end();
    }`;

const overlay = mkdtempSync(join(tmpdir(), "kargain-metadata-replay-plant-"));
try {
  for (const name of TOP_LINKS) {
    const target = join(ROOT, name);
    if (!existsSync(target)) continue;
    symlinkSync(target, join(overlay, name));
  }
  // Real copy of src so we can patch owners without touching the product tree.
  cpSync(join(ROOT, "src"), join(overlay, "src"), { recursive: true });

  const passportPath = join(overlay, "src/lib/ponder-passport-metadata.ts");
  writeFileSync(
    passportPath,
    replaceOnce(readFileSync(passportPath, "utf8"), PASSPORT_FETCH, PASSPORT_STORE_READ),
  );

  const karProPath = join(overlay, "src/lib/ponder-kar-pro-metadata.ts");
  writeFileSync(
    karProPath,
    replaceOnce(readFileSync(karProPath, "utf8"), KAR_PRO_FETCH, KAR_PRO_STORE_READ),
  );

  console.log(`OVERLAY_DIR=${overlay}`);
} catch (err) {
  rmSync(overlay, { recursive: true, force: true });
  throw err;
}
