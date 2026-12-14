/**
 * ADR 0021 rule port: URI-became-current owner.
 * Reference green; planted Acceptance defects red; today's builders red on
 * ADR-changing checks (implementation PR #131 flips those to green).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  NAMED_URI_BECAME_CHECKS,
  PLANTED_URI_BECAME_DEFECTS,
  PRODUCT_RED_CHECK_KEYS,
} from "./helpers/uri-became-current-defects.ts";
import {
  legalPassportSequences,
  legalVerifierSequences,
} from "./helpers/uri-became-current-enumerate.ts";
import {
  oracleFoldPassport,
  oracleFoldVerifier,
} from "./helpers/uri-became-current-oracle.ts";
import {
  foldPassport,
  foldVerifier,
} from "./helpers/uri-became-current-port.ts";
import { productUriBecameCurrent } from "./helpers/uri-became-current-product.ts";
import { referenceUriBecameCurrent } from "./helpers/uri-became-current-reference.ts";

describe("ADR 0021 URI-became-current rule port", () => {
  it("Acceptance planted keys are complete", () => {
    const keys = PLANTED_URI_BECAME_DEFECTS.map((d) => d.key).sort();
    assert.deepEqual(keys, [
      "burn_or_leave_changes_time",
      "fixed_after_dispute_after_plain_crossing",
      "passport_arrival_same_uri_restamps",
      "passport_uri_update_new_keeps_old",
      "profile_same_uri_moves_time",
      "remint_new_uri_keeps_old_time",
      "remint_same_uri_restamps",
      "time_from_joined_at",
    ]);
  });

  it("reference is green on every named check", () => {
    for (const check of NAMED_URI_BECAME_CHECKS) {
      assert.equal(
        check.violates(referenceUriBecameCurrent),
        false,
        `reference must not violate ${check.key}: ${check.doc}`,
      );
    }
  });

  it("each planted defect turns its named check red", () => {
    for (const defect of PLANTED_URI_BECAME_DEFECTS) {
      assert.equal(
        defect.violates(defect.port),
        true,
        `${defect.key}: plant must violate — ${defect.doc}`,
      );
      assert.equal(
        defect.violates(referenceUriBecameCurrent),
        false,
        `${defect.key}: reference must stay green`,
      );
    }
  });

  it("named literal cases: banner stays off after unchanged-URI crossing", () => {
    const check = NAMED_URI_BECAME_CHECKS.find(
      (c) => c.key === "fixed_after_dispute_after_plain_crossing",
    );
    assert.ok(check);
    assert.equal(check.violates(referenceUriBecameCurrent), false);
  });

  it("enumeration: reference matches oracle on every verifier suffix window", () => {
    let runs = 0;
    for (const seq of legalVerifierSequences(3)) {
      for (let start = 0; start <= seq.length; start++) {
        const window = seq.slice(start);
        const expected = oracleFoldVerifier(null, window);
        const actual = foldVerifier(referenceUriBecameCurrent, null, window);
        assert.deepEqual(
          actual,
          expected,
          `verifier start=${start} len=${seq.length}`,
        );
        runs += 1;
      }
    }
    assert.ok(runs > 1000, `expected a dense enumeration, got ${runs}`);
  });

  it("enumeration: reference matches oracle on every passport suffix window", () => {
    let runs = 0;
    for (const seq of legalPassportSequences(3)) {
      for (let start = 0; start <= seq.length; start++) {
        const window = seq.slice(start);
        const expected = oracleFoldPassport(null, window);
        const actual = foldPassport(referenceUriBecameCurrent, null, window);
        assert.deepEqual(
          actual,
          expected,
          `passport start=${start} len=${seq.length}`,
        );
        runs += 1;
      }
    }
    assert.ok(runs > 100, `expected passport enumeration, got ${runs}`);
  });

  it("today's builders are red on ADR-changing checks", () => {
    const red: string[] = [];
    for (const check of NAMED_URI_BECAME_CHECKS) {
      if (check.violates(productUriBecameCurrent)) red.push(check.key);
    }
    for (const key of PRODUCT_RED_CHECK_KEYS) {
      assert.ok(
        red.includes(key),
        `expected product red on ${key}; red=[${red.join(", ")}]`,
      );
    }
    // Evidence aid: print which named checks are red on today's builders.
    console.log(
      "ADR 0021 product-bound red checks:",
      red.join(", "),
    );
  });
});
