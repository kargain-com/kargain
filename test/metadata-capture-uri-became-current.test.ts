/**
 * ADR 0021 reader port: pending URI times + capture-health aging.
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
import {
  NS,
  URI_A,
  URI_B,
  URI_BAD,
  URI_PASSPORT,
} from "./helpers/metadata-capture-uri-became-port.ts";
import { referenceUriBecameReader } from "./helpers/metadata-capture-uri-became-reference.ts";
import {
  seedMergeWorld,
  seedNewOnlyVerifier,
  seedOldOnlyVerifier,
  wipeAndBuildWorld,
} from "./helpers/metadata-capture-uri-became-world.ts";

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
      "first_row_wins_merge",
      "kar_pro_refused_by_aging",
      "latest_known_time_wins_merge",
      "missing_time_overrides_known",
      "reader_names_column_without_it",
    ]);
  });

  it("reference: listing never errors across worlds", async () => {
    for (const kind of ["old_only", "new_only", "both", "both_with_svm"] as const) {
      await wipeAndBuildWorld(pool, kind);
      await assert.doesNotReject(() =>
        referenceUriBecameReader.listPendingUris(pool),
      );
    }
  });

  it("reference: old-shape verifier URIs are unaged; new-shape carry time", async () => {
    await seedOldOnlyVerifier(pool);
    const oldList = await referenceUriBecameReader.listPendingUris(pool);
    const oldRow = oldList.find((p) => p.uri === URI_A);
    assert.ok(oldRow);
    assert.equal(oldRow.kind, "kar_pro");
    assert.equal(oldRow.becameCurrentAtSec, null);

    await seedNewOnlyVerifier(pool, 200n);
    const newList = await referenceUriBecameReader.listPendingUris(pool);
    const newRow = newList.find((p) => p.uri === URI_A);
    assert.ok(newRow);
    assert.equal(newRow.becameCurrentAtSec, 200);
  });

  it("reference: merge known beats none; earliest known wins; ar filter", async () => {
    await seedMergeWorld(pool);
    const list = await referenceUriBecameReader.listPendingUris(pool);
    assert.equal(
      list.some((p) => p.uri === URI_BAD),
      false,
      "non-ar URI must be filtered",
    );
    const pro = list.find((p) => p.uri === URI_A);
    assert.ok(pro);
    assert.equal(pro.becameCurrentAtSec, 200);
    const zero = list.find((p) => p.uri === URI_B);
    assert.ok(zero);
    assert.equal(zero.becameCurrentAtSec, null);
    const pass = list.find((p) => p.uri === URI_PASSPORT);
    assert.ok(pass);
    assert.equal(pass.becameCurrentAtSec, 100);
    assert.equal(pass.namespace, NS);
  });

  it("reference: kar_pro with a time ages; without time is unaged", async () => {
    await seedNewOnlyVerifier(pool, 100n);
    const timed = await referenceUriBecameReader.listPendingUris(pool);
    const healthTimed = referenceUriBecameReader.summarizeHealth(
      timed,
      Date.now(),
    );
    assert.equal(healthTimed.unagedPendingCount, 0);

    await seedNewOnlyVerifier(pool, 0n);
    const untimed = await referenceUriBecameReader.listPendingUris(pool);
    const healthUntimed = referenceUriBecameReader.summarizeHealth(
      untimed,
      Date.now(),
    );
    assert.ok(healthUntimed.unagedPendingCount >= 1);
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
    // Product must not error on old shape (it avoids naming the column).
    assert.equal(
      red.includes("reader_names_column_without_it"),
      false,
      "today's reader must not name the missing column",
    );
    console.log("ADR 0021 product-bound reader red checks:", red.join(", "));
  });
});
