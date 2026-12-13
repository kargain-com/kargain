/**
 * Product check (ADR 0020 §d): the vinCheck the loaders attach and the buy-risk
 * rule that reads it. One scenario set, one property check; the production
 * chain is green, and each planted defect, run in the product's place through
 * the same check, is red on the scenario it exists to catch.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

import {
  buildVinCheckFixture,
  judgeVinCheckProduct,
  PRODUCT,
  plantedBuyRiskIgnoresUnknown,
  plantedEvmScopeNarrowed,
  plantedSelfCounted,
  plantedUnknownAsNoDuplicate,
  plantedVmScopeDropped,
  type VinCheckFixture,
  type VinCheckProduct,
} from "./helpers/metadata-capture-product.ts";

describe("metadata capture product: vinCheck and buy-risk", () => {
  let fixture: VinCheckFixture;

  before(async () => {
    fixture = await buildVinCheckFixture();
  });

  it("production attachVinChecks and buy-risk hold on every scenario", async () => {
    assert.deepEqual(await judgeVinCheckProduct(PRODUCT, fixture), []);
  });

  const plants: ReadonlyArray<{
    name: string;
    product: VinCheckProduct;
    redOn: readonly string[];
  }> = [
    {
      name: "unknown read as no duplicate",
      product: plantedUnknownAsNoDuplicate,
      redOn: ["no-doc", "no-vin"],
    },
    {
      name: "buy-risk ignores unknown",
      product: plantedBuyRiskIgnoresUnknown,
      redOn: ["no-doc", "no-vin"],
    },
    {
      name: "VM scope dropped",
      product: plantedVmScopeDropped,
      redOn: ["svm-same-vin"],
    },
    {
      name: "self counted as duplicate",
      product: plantedSelfCounted,
      redOn: ["single"],
    },
    {
      name: "EVM scope narrowed to one namespace",
      product: plantedEvmScopeNarrowed,
      redOn: ["hub-cross", "spoke-cross"],
    },
  ];

  for (const plant of plants) {
    it(`planted: ${plant.name} turns the same check red`, async () => {
      const violations = await judgeVinCheckProduct(plant.product, fixture);
      for (const id of plant.redOn) {
        assert.ok(
          violations.some((v) => v.startsWith(`${id}:`)),
          `${plant.name}: expected a violation on ${id}, got ${JSON.stringify(violations)}`,
        );
      }
    });
  }
});
