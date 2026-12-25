/**
 * Listing-state owner — "Not currently listed" only for a known not-listed lot.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveCommerceMode } from "../lib/commerce/mode.ts";
import {
  LISTING_CHECKING,
  LISTING_NOT_CURRENTLY_LISTED,
  listingStateCopy,
  resolveListingState,
} from "../lib/marketplace/listing-state.ts";
import { commerceFactKnown, commerceFactPending, commerceFactRefused } from "../lib/passport/commerce-fact.ts";
import { surfaceSupportCauseCopy } from "../lib/web3/surface-support.ts";

const BASE = 84532;
const SOLANA = 2_000_040_168;

describe("resolveListingState", () => {
  it("EVM chain success with no row is not listed", () => {
    const state = resolveListingState({
      mode: resolveCommerceMode("fixedPrice", BASE),
      evmChainReadsPlanned: true,
      chainRead: "success",
      chainRow: null,
      ponderListing: null,
      live: commerceFactKnown(false),
    });
    assert.equal(state.status, "not_listed");
    assert.equal(listingStateCopy(state), LISTING_NOT_CURRENTLY_LISTED);
  });

  it("EVM pending chain read is not Not currently listed", () => {
    const state = resolveListingState({
      mode: resolveCommerceMode("fixedPrice", BASE),
      evmChainReadsPlanned: true,
      chainRead: "pending",
      chainRow: null,
      ponderListing: null,
      live: commerceFactPending(),
    });
    assert.equal(state.status, "pending");
    assert.equal(listingStateCopy(state), LISTING_CHECKING);
    assert.notEqual(listingStateCopy(state), LISTING_NOT_CURRENTLY_LISTED);
  });

  it("EVM refused chain read is not Not currently listed", () => {
    const state = resolveListingState({
      mode: resolveCommerceMode("fixedPrice", BASE),
      evmChainReadsPlanned: true,
      chainRead: "failure",
      chainRow: null,
      ponderListing: null,
      live: commerceFactRefused("evm_call_failed"),
    });
    assert.equal(state.status, "refused");
    assert.notEqual(listingStateCopy(state), LISTING_NOT_CURRENTLY_LISTED);
  });

  it("Solana offered lot is listed with a named unread-details cause", () => {
    const state = resolveListingState({
      mode: resolveCommerceMode("fixedPrice", SOLANA),
      evmChainReadsPlanned: false,
      chainRead: "pending",
      chainRow: null,
      ponderListing: null,
      live: commerceFactKnown(true),
    });
    assert.equal(state.status, "listed_details_unreadable");
    const copy = listingStateCopy(state);
    assert.match(copy, /^This lot is listed\./);
    assert.ok(copy.includes(surfaceSupportCauseCopy("product_owner_owed")));
    assert.notEqual(copy, LISTING_NOT_CURRENTLY_LISTED);
  });

  it("Solana live false is not listed", () => {
    const state = resolveListingState({
      mode: resolveCommerceMode("fixedPrice", SOLANA),
      evmChainReadsPlanned: false,
      chainRead: "pending",
      chainRow: null,
      ponderListing: null,
      live: commerceFactKnown(false),
    });
    assert.equal(state.status, "not_listed");
    assert.equal(listingStateCopy(state), LISTING_NOT_CURRENTLY_LISTED);
  });

  it("mode absent names the mode cause", () => {
    const state = resolveListingState({
      mode: resolveCommerceMode("fixedPrice", null),
      evmChainReadsPlanned: false,
      chainRead: "pending",
      chainRow: null,
      ponderListing: null,
      live: commerceFactPending(),
    });
    assert.equal(state.status, "mode_absent");
    assert.notEqual(listingStateCopy(state), LISTING_NOT_CURRENTLY_LISTED);
  });
});
