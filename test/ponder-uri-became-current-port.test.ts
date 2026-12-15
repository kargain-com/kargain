/**
 * ADR 0021 rule port: URI-became-current owner.
 * Reference green; planted Acceptance defects red; product green on every
 * named check with zero enumeration failures.
 * Enumeration compares every port to an independent raw-sequence oracle.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  NAMED_URI_BECAME_CHECKS,
  PLANTED_URI_BECAME_DEFECTS,
} from "./helpers/uri-became-current-defects.ts";
import {
  legalPassportSequences,
  legalVerifierSequences,
} from "./helpers/uri-became-current-enumerate.ts";
import {
  oraclePassportUriTime,
  oracleVerifierUriTime,
} from "./helpers/uri-became-current-oracle.ts";
import {
  foldPassport,
  foldVerifier,
  type UriBecameCurrentPort,
} from "./helpers/uri-became-current-port.ts";
import { productUriBecameCurrent } from "./helpers/uri-became-current-product.ts";
import { referenceUriBecameCurrent } from "./helpers/uri-became-current-reference.ts";

function verifierMatchesOracle(
  port: UriBecameCurrentPort,
  window: Parameters<typeof foldVerifier>[2],
): boolean {
  const expected = oracleVerifierUriTime(window);
  const actual = foldVerifier(port, null, window);
  if (expected.lastMetadataChangeAt == null) {
    return actual == null || actual.lastMetadataChangeAt === 0n;
  }
  if (actual == null) return false;
  return (
    actual.metadataURI === expected.uri &&
    actual.lastMetadataChangeAt === expected.lastMetadataChangeAt
  );
}

function passportMatchesOracle(
  port: UriBecameCurrentPort,
  window: Parameters<typeof foldPassport>[2],
): boolean {
  const expected = oraclePassportUriTime(window);
  const actual = foldPassport(port, null, window);
  if (expected.lastMetadataChangeAt == null) {
    return actual == null || actual.lastMetadataChangeAt === 0n;
  }
  if (actual == null) return false;
  return (
    actual.tokenUri === expected.uri &&
    actual.lastMetadataChangeAt === expected.lastMetadataChangeAt
  );
}

describe("ADR 0021 URI-became-current rule port", () => {
  it("Acceptance planted keys are complete", () => {
    const keys = PLANTED_URI_BECAME_DEFECTS.map((d) => d.key).sort();
    assert.deepEqual(keys, [
      "burn_or_leave_changes_time",
      "fixed_after_dispute_after_plain_crossing",
      "passport_arrival_same_uri_restamps",
      "passport_mint_same_uri_into_row_restamps",
      "passport_uri_update_new_keeps_old",
      "profile_new_uri_stamps_time",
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

  it("enumeration: reference and product match oracle; plants stay red", () => {
    let verifierRuns = 0;
    let passportRuns = 0;
    const plantFailCounts = new Map<string, number>();
    for (const d of PLANTED_URI_BECAME_DEFECTS) plantFailCounts.set(d.key, 0);
    let productVerifierFails = 0;
    let productPassportFails = 0;

    for (const seq of legalVerifierSequences(6)) {
      for (let start = 0; start <= seq.length; start++) {
        const window = seq.slice(start);
        verifierRuns += 1;
        assert.equal(
          verifierMatchesOracle(referenceUriBecameCurrent, window),
          true,
          `reference verifier start=${start} len=${seq.length}`,
        );
        for (const defect of PLANTED_URI_BECAME_DEFECTS) {
          if (!verifierMatchesOracle(defect.port, window)) {
            plantFailCounts.set(
              defect.key,
              (plantFailCounts.get(defect.key) ?? 0) + 1,
            );
          }
        }
        if (!verifierMatchesOracle(productUriBecameCurrent, window)) {
          productVerifierFails += 1;
        }
      }
    }

    for (const seq of legalPassportSequences(6)) {
      for (let start = 0; start <= seq.length; start++) {
        const window = seq.slice(start);
        passportRuns += 1;
        assert.equal(
          passportMatchesOracle(referenceUriBecameCurrent, window),
          true,
          `reference passport start=${start} len=${seq.length}`,
        );
        for (const defect of PLANTED_URI_BECAME_DEFECTS) {
          if (!passportMatchesOracle(defect.port, window)) {
            plantFailCounts.set(
              defect.key,
              (plantFailCounts.get(defect.key) ?? 0) + 1,
            );
          }
        }
        if (!passportMatchesOracle(productUriBecameCurrent, window)) {
          productPassportFails += 1;
        }
      }
    }

    assert.ok(
      verifierRuns > 1000,
      `expected dense verifier enumeration, got ${verifierRuns}`,
    );
    assert.ok(
      passportRuns > 1000,
      `expected dense passport enumeration, got ${passportRuns}`,
    );

    for (const defect of PLANTED_URI_BECAME_DEFECTS) {
      const n = plantFailCounts.get(defect.key) ?? 0;
      assert.ok(
        n > 0,
        `${defect.key}: plant must fail at least one enumeration run`,
      );
    }

    assert.equal(
      productVerifierFails,
      0,
      `product verifier enumeration fails=${productVerifierFails}`,
    );
    assert.equal(
      productPassportFails,
      0,
      `product passport enumeration fails=${productPassportFails}`,
    );

    console.log(
      `ADR 0021 enumeration runs: verifier=${verifierRuns} passport=${passportRuns}`,
    );
    console.log(
      "ADR 0021 plant enumeration fail counts:",
      [...plantFailCounts.entries()]
        .map(([k, v]) => `${k}=${v}`)
        .join(", "),
    );
    console.log(
      `ADR 0021 product enumeration fails: verifier=${productVerifierFails} passport=${productPassportFails}`,
    );
  });

  it("product is green on every named check", () => {
    for (const check of NAMED_URI_BECAME_CHECKS) {
      assert.equal(
        check.violates(productUriBecameCurrent),
        false,
        `product must not violate ${check.key}: ${check.doc}`,
      );
    }
    console.log(
      "ADR 0021 product-bound named checks green:",
      NAMED_URI_BECAME_CHECKS.length,
    );
  });
});
