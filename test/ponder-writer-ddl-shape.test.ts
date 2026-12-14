/**
 * ADR 0021 / #133: recorded writer DDL compared by shape, not text.
 * #131 re-records post with the script and runs this check against the
 * committed post fixture (column names, types, defaults, nullability, PK).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  parseWriterDdlShape,
  plantMissingColumn,
  plantNullable,
  plantWrongDefault,
  plantWrongType,
  shapeMismatches,
  shapesEqual,
} from "./helpers/ponder-writer-ddl-shape.ts";

const FIXTURE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures/ponder-writer-ddl",
);

function load(name: string): string {
  return readFileSync(path.join(FIXTURE_DIR, name), "utf8");
}

describe("ponder writer DDL shape", () => {
  const pre = parseWriterDdlShape(load("pre-0021-passport-verifier.sql"));
  const post = parseWriterDdlShape(load("post-0021-passport-verifier.sql"));

  it("passport shape agrees between pre and post fixtures", () => {
    const prePass = pre.filter((t) => t.name === "passport");
    const postPass = post.filter((t) => t.name === "passport");
    assert.deepEqual(
      shapeMismatches(prePass, postPass),
      [],
      "passport must match across pre/post",
    );
    assert.equal(shapesEqual(prePass, postPass), true);
  });

  it("post verifier adds last_metadata_change_at with passport's type", () => {
    const preV = pre.find((t) => t.name === "verifier");
    const postV = post.find((t) => t.name === "verifier");
    const pass = post.find((t) => t.name === "passport");
    assert.ok(preV && postV && pass);
    const passTime = pass.columns.find((c) => c.name === "last_metadata_change_at");
    const postTime = postV.columns.find((c) => c.name === "last_metadata_change_at");
    assert.ok(passTime);
    assert.ok(postTime, "post verifier must have last_metadata_change_at");
    assert.equal(postTime.type, passTime.type);
    assert.equal(postTime.notNull, true);
    assert.equal(postTime.defaultExpr, "0");
    assert.equal(
      preV.columns.some((c) => c.name === "last_metadata_change_at"),
      false,
    );
  });

  it("planted missing column is red", () => {
    const planted = plantMissingColumn(
      post,
      "verifier",
      "last_metadata_change_at",
    );
    const mismatches = shapeMismatches(post, planted);
    assert.ok(
      mismatches.some((m) => m.includes("missing column")),
      mismatches.join("; "),
    );
  });

  it("planted wrong type is red", () => {
    const planted = plantWrongType(
      post,
      "verifier",
      "last_metadata_change_at",
      "bigint",
    );
    const mismatches = shapeMismatches(post, planted);
    assert.ok(
      mismatches.some((m) => m.includes("type expected")),
      mismatches.join("; "),
    );
  });

  it("planted wrong default is red", () => {
    const planted = plantWrongDefault(
      post,
      "verifier",
      "last_metadata_change_at",
      "1",
    );
    const mismatches = shapeMismatches(post, planted);
    assert.ok(
      mismatches.some((m) => m.includes("default expected")),
      mismatches.join("; "),
    );
  });

  it("planted nullable column is red", () => {
    const planted = plantNullable(post, "verifier", "last_metadata_change_at");
    const mismatches = shapeMismatches(post, planted);
    assert.ok(
      mismatches.some((m) => m.includes("nullability")),
      mismatches.join("; "),
    );
  });
});
