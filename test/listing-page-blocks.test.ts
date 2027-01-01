/**
 * Passport and manage-page blocks for four viewers on a Solana lot.
 * Inputs are the lot and the accounts — not hand-set flags.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SVM_NATIVE_SETTLEMENT_ASSET } from "../lib/commerce/listing-settlement-display.ts";
import { hasListingAgent } from "../lib/marketplace/listing-agent.ts";
import {
  listingManageBlocks,
  listingPageViewer,
  listingPassportBlocks,
  type ListingPassportBlockInput,
} from "../lib/marketplace/listing-page-blocks.ts";
import { DISCONNECTED_ACCOUNT } from "../lib/web3/active-account.ts";
import { commercialSvmNamespaceIds } from "../lib/web3/commercial-active.ts";
import { mintKargainNamespace } from "../lib/web3/kargain-namespace.ts";

const SOLANA = commercialSvmNamespaceIds()[0]!;
const SELLER = "65Qmw9zhpkjxJApmFngx3dxmGo2KiZ4kyJycLsWh4gU9";
const BUYER = "D87okZNVcTr7AAb9mnH6mBTwS9HRryhaq7XNLzUwxKCb";
const EVM_ON_SVM = "0x1111111111111111111111111111111111111111";

const solanaLot: ListingPassportBlockInput = {
  chainId: SOLANA,
  account: DISCONNECTED_ACCOUNT,
  listingActive: true,
  seller: SELLER,
  agent: SVM_NATIVE_SETTLEMENT_ASSET,
  passportOwner: SELLER,
  settlementNote: "",
  paused: false,
  locationBlocksWrites: false,
  sellerNostrPubkey: null,
  isPassportHolder: false,
  compensationFormKnown: false,
  floorUnitsKnown: false,
};

const buyerAccount = {
  status: "connected" as const,
  vm: "svm" as const,
  address: BUYER,
};
const sellerAccount = {
  status: "connected" as const,
  vm: "svm" as const,
  address: SELLER,
};
const evmAccount = {
  status: "connected" as const,
  vm: "evm" as const,
  address: EVM_ON_SVM as `0x${string}`,
  namespace: mintKargainNamespace(84532),
  chainId: 84532,
};

describe("listing page blocks", () => {
  it("resolves four viewers without a component VM fork", () => {
    assert.equal(
      listingPageViewer({
        account: DISCONNECTED_ACCOUNT,
        chainId: SOLANA,
        isSeller: false,
      }),
      "guest",
    );
    assert.equal(
      listingPageViewer({
        account: buyerAccount,
        chainId: SOLANA,
        isSeller: false,
      }),
      "buyer",
    );
    assert.equal(
      listingPageViewer({
        account: sellerAccount,
        chainId: SOLANA,
        isSeller: true,
      }),
      "seller",
    );
    assert.equal(
      listingPageViewer({
        account: evmAccount,
        chainId: SOLANA,
        isSeller: false,
      }),
      "evm_on_svm",
    );
  });

  it("a base58 agent is an agent", () => {
    assert.equal(hasListingAgent(BUYER), true);
    assert.equal(hasListingAgent(SVM_NATIVE_SETTLEMENT_ASSET), false);
  });

  it("Solana lot × four accounts: message seller states its reason; offers, floor and recall are absent", () => {
    const guest = listingPassportBlocks(solanaLot);
    const buyer = listingPassportBlocks({ ...solanaLot, account: buyerAccount });
    const seller = listingPassportBlocks({
      ...solanaLot,
      account: sellerAccount,
      isPassportHolder: true,
    });
    const evm = listingPassportBlocks({ ...solanaLot, account: evmAccount });

    assert.equal(guest.buy, "present");
    assert.equal(buyer.buy, "present");
    assert.equal(seller.buy, "absent");
    assert.equal(seller.sellerCopy, "present");
    assert.equal(evm.buy, "reason");
    assert.equal(seller.manage, "present");
    assert.equal(guest.manage, "absent");

    assert.equal(guest.pause, "absent");
    assert.equal(
      listingPassportBlocks({ ...solanaLot, paused: true }).pause,
      "reason",
    );
    assert.equal(guest.directPayment, "absent");
    assert.equal(
      listingPassportBlocks({
        ...solanaLot,
        settlementNote: "pay the seller",
      }).directPayment,
      "present",
    );

    assert.equal(guest.messageSeller, "reason");
    assert.equal(buyer.messageSeller, "reason");
    assert.equal(seller.messageSeller, "absent");
    assert.equal(evm.messageSeller, "reason");

    assert.equal(guest.sellerMessaging, "absent");
    assert.equal(buyer.sellerMessaging, "absent");
    assert.equal(seller.sellerMessaging, "reason");
    assert.equal(evm.sellerMessaging, "absent");

    assert.equal(guest.offers, "absent");
    assert.equal(buyer.offers, "absent");
    assert.equal(seller.offers, "absent");
    assert.equal(evm.offers, "absent");

    assert.equal(guest.agent, "absent");
    assert.equal(seller.agent, "absent");
    assert.equal(guest.floor, "absent");
    assert.equal(seller.floor, "absent");
    assert.equal(guest.recall, "absent");
    assert.equal(seller.recall, "absent");
    assert.equal(guest.makeOffer, "absent");
    assert.equal(seller.auctionHint, "present");
    assert.equal(guest.auctionHint, "absent");
  });

  it("manage page: seller delist works; price and note state the SVM reason; owner lists when unlisted", () => {
    const seller = listingManageBlocks({
      chainId: SOLANA,
      account: sellerAccount,
      listingActive: true,
      notListed: false,
      isSeller: true,
      isOwner: true,
      canDelist: true,
      delistAdmissionRefusal: false,
      packedPrice: false,
      packedNote: false,
      ascendingConfigured: true,
    });
    assert.equal(seller.sellerMessaging, "reason");
    assert.equal(seller.delist, "present");
    assert.equal(seller.auctionHint, "present");
    assert.equal(seller.priceChange, "reason");
    assert.equal(seller.paymentNote, "reason");
    assert.equal(seller.listForSale, "absent");

    const refused = listingManageBlocks({
      chainId: SOLANA,
      account: sellerAccount,
      listingActive: true,
      notListed: false,
      isSeller: true,
      isOwner: true,
      canDelist: false,
      delistAdmissionRefusal: true,
      packedPrice: true,
      packedNote: true,
      ascendingConfigured: false,
    });
    assert.equal(refused.delist, "absent");
    assert.equal(refused.delistRefusal, "present");
    assert.equal(refused.priceChange, "present");
    assert.equal(refused.paymentNote, "present");

    const owner = listingManageBlocks({
      chainId: SOLANA,
      account: buyerAccount,
      listingActive: false,
      notListed: true,
      isSeller: false,
      isOwner: true,
      canDelist: false,
      delistAdmissionRefusal: false,
      packedPrice: false,
      packedNote: false,
      ascendingConfigured: true,
    });
    assert.equal(owner.listForSale, "present");
    assert.equal(owner.delist, "absent");
    assert.equal(owner.priceChange, "absent");

    const guest = listingManageBlocks({
      chainId: SOLANA,
      account: DISCONNECTED_ACCOUNT,
      listingActive: true,
      notListed: false,
      isSeller: false,
      isOwner: false,
      canDelist: false,
      delistAdmissionRefusal: false,
      packedPrice: false,
      packedNote: false,
      ascendingConfigured: true,
    });
    assert.equal(guest.delist, "absent");
    assert.equal(guest.listForSale, "absent");
  });
});
