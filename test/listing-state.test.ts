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

  it("Solana offered lot with decoded details is listed with details", () => {
    const listing = {
      active: true as const,
      seller: "SellerPubkey1111111111111111111111111111111",
      price: "1000000000",
      denominationKind: 0 as const,
      asset: "11111111111111111111111111111111",
      currencyCode: "",
      fiatCurrency: 0,
      platformFeeBps: 250,
    };
    const state = resolveListingState({
      mode: resolveCommerceMode("fixedPrice", SOLANA),
      evmChainReadsPlanned: false,
      chainRead: "pending",
      chainRow: null,
      ponderListing: null,
      live: commerceFactKnown(true),
      svmLot: commerceFactKnown(listing),
    });
    assert.equal(state.status, "listed_with_details");
    if (state.status !== "listed_with_details") return;
    assert.equal(state.listing.seller, listing.seller);
    assert.equal(state.listing.asset, listing.asset);
    assert.equal(listingStateCopy(state), "");
  });

  it("Solana offered lot with unread details names the lot cause", () => {
    const state = resolveListingState({
      mode: resolveCommerceMode("fixedPrice", SOLANA),
      evmChainReadsPlanned: false,
      chainRead: "pending",
      chainRow: null,
      ponderListing: null,
      live: commerceFactKnown(true),
      svmLot: commerceFactRefused("rpc_unavailable"),
    });
    assert.equal(state.status, "listed_details_unreadable");
    const copy = listingStateCopy(state);
    assert.match(copy, /^This lot is listed\./);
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
