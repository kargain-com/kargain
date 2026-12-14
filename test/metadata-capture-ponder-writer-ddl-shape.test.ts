/**
 * ADR 0021 / #133: recorded writer DDL compared via the Postgres catalog.
 * Member of test:metadata-capture (real SQL on harness Postgres).
 *
 * #131: record live post to live-post-from-ponder.sql (does not overwrite the
 * derived fixture), then compare that file to post-0021-passport-verifier.sql
 * through the same catalog check.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import pg from "pg";

import {
  applyWriterDdlFixture,
  compareAppliedWriterDdl,
  dropScratchSchema,
  plantChangedPrimaryKey,
  plantExtraColumn,
  plantMissingColumn,
  plantNullable,
  plantWrongDefault,
  plantWrongType,
  readWriterDdlShapeFromCatalog,
  shapeMismatches,
  shapesEqual,
} from "./helpers/ponder-writer-ddl-shape.ts";

const DATABASE_URL =
  process.env.METADATA_CAPTURE_DATABASE_URL?.trim() ||
  "postgresql://test:test@127.0.0.1:55434/kargain_test";

const FIXTURE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures/ponder-writer-ddl",
);

/** Path #131's `--shape post` recording writes to (gitignored). */
export const LIVE_POST_DDL_PATH = path.join(
  FIXTURE_DIR,
  "live-post-from-ponder.sql",
);

const DERIVED_POST = "post-0021-passport-verifier.sql";

function loadFixture(name: string): string {
  return readFileSync(path.join(FIXTURE_DIR, name), "utf8");
}

async function canConnect(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    try {
      await client.end();
    } catch {
      /* ignore */
    }
    return false;
  }
}

describe("ponder writer DDL catalog shape", async () => {
  const reachable = await canConnect(DATABASE_URL);
  if (!reachable) {
    it("SKIP — no Postgres at METADATA_CAPTURE_DATABASE_URL / 127.0.0.1:55434", () => {
      assert.fail(
        "DDL shape check requires Postgres (scripts/metadata-capture-harness.sh)",
      );
    });
    return;
  }

  let pool: pg.Pool;
  const expectedSql = loadFixture(DERIVED_POST);

  before(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
  });

  after(async () => {
    await pool.end();
  });

  it("derived post against itself is green (whole shape)", async () => {
    const mismatches = await compareAppliedWriterDdl(
      pool,
      expectedSql,
      expectedSql,
      "ddl_self",
    );
    assert.deepEqual(mismatches, [], mismatches.join("; "));
  });

  it("#131 live recording matches derived post when present", async () => {
    if (!existsSync(LIVE_POST_DDL_PATH)) {
      // Harness PR: no live dump yet. #131 records --shape post then this check runs.
      return;
    }
    const liveSql = readFileSync(LIVE_POST_DDL_PATH, "utf8");
    const mismatches = await compareAppliedWriterDdl(
      pool,
      expectedSql,
      liveSql,
      "ddl_live",
    );
    assert.deepEqual(
      mismatches,
      [],
      `live-post-from-ponder.sql vs ${DERIVED_POST}: ${mismatches.join("; ")}`,
    );
  });

  it("empty catalog side is red", async () => {
    const schema = "ddl_empty_side";
    try {
      await dropScratchSchema(pool, schema);
      await pool.query(`CREATE SCHEMA ${schema}`);
      await assert.rejects(
        () => readWriterDdlShapeFromCatalog(pool, schema),
        /absent from schema/,
      );
      assert.equal(shapesEqual([], []), false);
      assert.ok(
        shapeMismatches([], []).some((m) => m.includes("no tables")),
      );
    } finally {
      await dropScratchSchema(pool, schema);
    }
  });

  async function plantAndExpectRed(
    label: string,
    plant: (schema: string) => Promise<void>,
    expectNeedle: string,
  ): Promise<void> {
    const good = `ddl_plant_good_${label}`;
    const bad = `ddl_plant_bad_${label}`;
    try {
      await applyWriterDdlFixture(pool, good, expectedSql);
      await applyWriterDdlFixture(pool, bad, expectedSql);
      await plant(bad);
      const e = await readWriterDdlShapeFromCatalog(pool, good);
      const a = await readWriterDdlShapeFromCatalog(pool, bad);
      const mismatches = shapeMismatches(e, a);
      assert.ok(
        mismatches.some((m) => m.includes(expectNeedle)),
        `${label}: expected needle ${expectNeedle}; got: ${mismatches.join("; ")}`,
      );
    } finally {
      await dropScratchSchema(pool, good);
      await dropScratchSchema(pool, bad);
    }
  }

  it("planted missing column is red", async () => {
    await plantAndExpectRed(
      "missing",
      (s) => plantMissingColumn(pool, s, "verifier", "last_metadata_change_at"),
      "missing column",
    );
  });

  it("planted extra column is red", async () => {
    await plantAndExpectRed(
      "extra",
      (s) => plantExtraColumn(pool, s, "verifier", "planted_extra"),
      "unexpected column",
    );
  });

  it("planted wrong type is red", async () => {
    await plantAndExpectRed(
      "type",
      (s) =>
        plantWrongType(pool, s, "verifier", "last_metadata_change_at", "bigint"),
      "type expected",
    );
  });

  it("planted wrong default is red", async () => {
    await plantAndExpectRed(
      "default",
      (s) =>
        plantWrongDefault(pool, s, "verifier", "last_metadata_change_at", "1"),
      "default expected",
    );
  });

  it("planted nullable column is red", async () => {
    await plantAndExpectRed(
      "nullable",
      (s) => plantNullable(pool, s, "verifier", "last_metadata_change_at"),
      "nullability",
    );
  });

  it("planted changed primary key is red", async () => {
    await plantAndExpectRed(
      "pk",
      (s) => plantChangedPrimaryKey(pool, s, "verifier", ["id", "chain_id"]),
      "primary key",
    );
  });
});
