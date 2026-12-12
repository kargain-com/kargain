/**
 * Product check: unknown VIN reads unknown and requires buy-risk ack (ADR §d).
 * Planted: unknown shown as "no duplicate".
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { vinCheckFromDocument } from "../lib/passport/vin-check.ts";
import { needsBuyRiskAck } from "../lib/passport/trust-signals.ts";
import {
  plantedBuyRiskIgnoresUnknown,
  plantedUnknownAsNoDuplicate,
} from "./helpers/metadata-capture-product.ts";

describe("metadata capture product: vinCheck and buy-risk", () => {
  it("passport without a document reads unknown", () => {
    assert.equal(
      vinCheckFromDocument({
        hasDocument: false,
        vin: null,
        otherWithSameVin: 0,
      }),
      "unknown",
    );
  });

  it("document without a VIN reads unknown", () => {
    assert.equal(
      vinCheckFromDocument({
        hasDocument: true,
        vin: null,
        otherWithSameVin: 0,
      }),
      "unknown",
    );
    assert.equal(
      vinCheckFromDocument({
        hasDocument: true,
        vin: "",
        otherWithSameVin: 0,
      }),
      "unknown",
    );
  });

  it("unknown requires the buy-risk acknowledgment", () => {
    assert.equal(
      needsBuyRiskAck({
        passportStatus: "VERIFIED",
        vinCheck: "unknown",
      }),
      true,
    );
  });

  it("no_duplicate_found does not alone require buy-risk when verified", () => {
    assert.equal(
      needsBuyRiskAck({
        passportStatus: "VERIFIED",
        vinCheck: "no_duplicate_found",
      }),
      false,
    );
  });

  it("planted: unknown metadata shown as no duplicate → buy-risk skipped", () => {
    const planted = plantedUnknownAsNoDuplicate({
      hasDocument: false,
      vin: null,
      otherWithSameVin: 0,
    });
    assert.equal(planted, "no_duplicate_found");
    assert.equal(
      plantedBuyRiskIgnoresUnknown({
        passportStatus: "VERIFIED",
        vinCheck: planted,
      }),
      false,
      "planted unknown-as-no-duplicate must turn buy-risk red for VERIFIED",
    );
    // Reference stays green:
    assert.equal(
      needsBuyRiskAck({
        passportStatus: "VERIFIED",
        vinCheck: "unknown",
      }),
      true,
    );
  });
});
