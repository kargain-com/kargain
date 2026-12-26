/**
 * Auction-lot owner — "Checking auction…" only for pending.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AUCTION_CHECKING,
  auctionLotStateCopy,
  resolveAuctionLotState,
} from "../lib/auction/auction-lot-state.ts";
import { resolveCommerceMode } from "../lib/commerce/mode.ts";
import {
  commerceFactKnown,
  commerceFactPending,
  commerceFactRefused,
} from "../lib/passport/commerce-fact.ts";
import { surfaceSupportCauseCopy } from "../lib/web3/surface-support.ts";

const BASE = 84532;
const SOLANA = 2_000_040_168;

describe("resolveAuctionLotState", () => {
  it("EVM chain success with no auction is no auction", () => {
    const state = resolveAuctionLotState({
      mode: resolveCommerceMode("ascending", BASE),
      evmChainReadsPlanned: true,
      chainRead: "success",
      chainHasAuction: false,
      ponderHasAuction: false,
      live: commerceFactKnown(false),
    });
    assert.equal(state.status, "no_auction");
    assert.equal(auctionLotStateCopy(state), "");
    assert.notEqual(auctionLotStateCopy(state), AUCTION_CHECKING);
  });

  it("EVM pending chain read is Checking auction", () => {
    const state = resolveAuctionLotState({
      mode: resolveCommerceMode("ascending", BASE),
      evmChainReadsPlanned: true,
      chainRead: "pending",
      chainHasAuction: false,
      ponderHasAuction: false,
      live: commerceFactPending(),
    });
    assert.equal(state.status, "pending");
    assert.equal(auctionLotStateCopy(state), AUCTION_CHECKING);
  });

  it("EVM refused chain read is not Checking auction", () => {
    const state = resolveAuctionLotState({
      mode: resolveCommerceMode("ascending", BASE),
      evmChainReadsPlanned: true,
      chainRead: "failure",
      chainHasAuction: false,
      ponderHasAuction: false,
      live: commerceFactRefused("evm_call_failed"),
    });
    assert.equal(state.status, "refused");
    assert.notEqual(auctionLotStateCopy(state), AUCTION_CHECKING);
  });

  it("Solana live false is not Checking auction", () => {
    const state = resolveAuctionLotState({
      mode: resolveCommerceMode("ascending", SOLANA),
      evmChainReadsPlanned: false,
      chainRead: "pending",
      chainHasAuction: false,
      ponderHasAuction: false,
      live: commerceFactKnown(false),
    });
    assert.equal(state.status, "no_auction");
    assert.notEqual(auctionLotStateCopy(state), AUCTION_CHECKING);
  });

  it("Solana live true names the unread-details cause", () => {
    const state = resolveAuctionLotState({
      mode: resolveCommerceMode("ascending", SOLANA),
      evmChainReadsPlanned: false,
      chainRead: "pending",
      chainHasAuction: false,
      ponderHasAuction: false,
      live: commerceFactKnown(true),
    });
    assert.equal(state.status, "open_details_unreadable");
    const copy = auctionLotStateCopy(state);
    assert.match(copy, /^This auction is open\./);
    assert.ok(copy.includes(surfaceSupportCauseCopy("product_owner_owed")));
    assert.notEqual(copy, AUCTION_CHECKING);
  });

  it("mode absent names the mode cause", () => {
    const state = resolveAuctionLotState({
      mode: resolveCommerceMode("ascending", null),
      evmChainReadsPlanned: false,
      chainRead: "pending",
      chainHasAuction: false,
      ponderHasAuction: false,
      live: commerceFactPending(),
    });
    assert.equal(state.status, "mode_absent");
    assert.notEqual(auctionLotStateCopy(state), AUCTION_CHECKING);
  });
});
