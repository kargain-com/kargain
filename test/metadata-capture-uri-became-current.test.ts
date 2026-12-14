/**
 * ADR 0021 reader port: pending URI times + capture-health aging.
 * Every property is a named port check on reference, plants and today's reader.
 * Requires Postgres — METADATA_CAPTURE_DATABASE_URL or harness on :55434.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import {
  NAMED_READER_CHECKS,
  PLANTED_READER_DEFECTS,
  PRODUCT_READER_RED_KEYS,
} from "./helpers/metadata-capture-uri-became-defects.ts";
import { productUriBecameReader } from "./helpers/metadata-capture-uri-became-product.ts";
import { referenceUriBecameReader } from "./helpers/metadata-capture-uri-became-reference.ts";
import { wipeAndBuildWorld } from "./helpers/metadata-capture-uri-became-world.ts";

const DATABASE_URL =
  process.env.METADATA_CAPTURE_DATABASE_URL?.trim() ||
  "postgresql://test:test@127.0.0.1:55434/kargain_test";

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

describe("ADR 0021 URI-became-current reader port", async () => {
  const reachable = await canConnect(DATABASE_URL);
  if (!reachable) {
    it("SKIP — no Postgres at METADATA_CAPTURE_DATABASE_URL / 127.0.0.1:55434", () => {
      assert.fail(
        "URI-became-current reader requires Postgres (scripts/metadata-capture-harness.sh)",
      );
    });
    return;
  }

  let pool: pg.Pool;

  before(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
  });

  after(async () => {
    await wipeAndBuildWorld(pool, "old_only").catch(() => undefined);
    await pool.end();
  });

  it("Acceptance planted reader keys are complete", () => {
    const keys = PLANTED_READER_DEFECTS.map((d) => d.key).sort();
    assert.deepEqual(keys, [
      "ar_filter_unchanged",
      "first_row_wins_merge",
      "kar_pro_ages_like_passport",
      "kar_pro_refused_by_aging",
      "kar_pro_without_time_unaged",
      "latest_known_time_wins_merge",
      "listing_never_errors",
      "missing_time_overrides_known",
      "new_shape_verifier_uris_carry_time",
      "old_shape_verifier_unaged",
      "reader_names_column_without_it",
    ]);
  });

  it("reference is green on every named reader check", async () => {
    for (const check of NAMED_READER_CHECKS) {
      assert.equal(
        await check.violates(referenceUriBecameReader, pool),
        false,
        `reference must not violate ${check.key}: ${check.doc}`,
      );
    }
  });

  it("each planted reader defect turns its named check red", async () => {
    for (const defect of PLANTED_READER_DEFECTS) {
      await defect.prepare(pool);
      assert.equal(
        await defect.violates(defect.port, pool),
        true,
        `${defect.key}: plant must violate — ${defect.doc}`,
      );
      await defect.prepare(pool);
      assert.equal(
        await defect.violates(referenceUriBecameReader, pool),
        false,
        `${defect.key}: reference must stay green`,
      );
    }
  });

  it("today's reader is red on ADR-changing checks", async () => {
    const red: string[] = [];
    for (const check of NAMED_READER_CHECKS) {
      if (await check.violates(productUriBecameReader, pool)) {
        red.push(check.key);
      }
    }
    for (const key of PRODUCT_READER_RED_KEYS) {
      assert.ok(
        red.includes(key),
        `expected product red on ${key}; red=[${red.join(", ")}]`,
      );
    }
    assert.equal(
      red.includes("reader_names_column_without_it"),
      false,
      "today's reader must not name the missing column",
    );
    assert.equal(
      red.includes("listing_never_errors"),
      false,
      "today's reader must list without error",
    );
    console.log("ADR 0021 product-bound reader red checks:", red.join(", "));
  });
});
