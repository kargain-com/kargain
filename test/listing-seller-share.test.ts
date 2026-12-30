/**
 * Seller share of a direct fixed-price lot comes from the lot fee snapshot.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  sellerShareFromLotFee,
  SELLER_RECEIVES_AFTER_FEES,
  SELLER_RECEIVES_BEFORE_FEES,
} from "../lib/commerce/listing-seller-share.ts";

describe("listing seller share", () => {
  it("uses the lot fee snapshot: platform floor, seller remainder", () => {
    const share = sellerShareFromLotFee({ price: 1_000n, platformFeeBps: 250 });
    assert.equal(share.status, "known");
    if (share.status !== "known") return;
    assert.equal(share.amount, 975n);
  });

  it("labels the asking amount as before fees when the lot fee is absent", () => {
    const share = sellerShareFromLotFee({ price: 1_000n, platformFeeBps: null });
    assert.equal(share.status, "before_fees");
    if (share.status !== "before_fees") return;
    assert.equal(share.amount, 1_000n);
    assert.match(SELLER_RECEIVES_BEFORE_FEES, /before fees/);
    assert.match(SELLER_RECEIVES_AFTER_FEES, /snapshotted/);
  });
});
