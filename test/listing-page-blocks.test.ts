/**
 * Passport and manage-page blocks for four viewers. Tests read the same
 * owner the listing island and edit client call.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  listingManageBlocks,
  listingPageViewer,
  listingPassportBlocks,
  type ListingPassportBlockInput,
} from "../lib/marketplace/listing-page-blocks.ts";
import { DISCONNECTED_ACCOUNT } from "../lib/web3/active-account.ts";
import { mintKargainNamespace } from "../lib/web3/kargain-namespace.ts";

const listedBuyer: ListingPassportBlockInput = {
  listingActive: true,
  viewer: "buyer",
  paused: false,
  hasDirectPayment: true,
  listingHasAgent: true,
  locationBlocksWrites: false,
  isOwner: false,
  canManageListing: false,
  showOwnerFloor: false,
  showRecallFlow: false,
  showDelistBeforeAuctionHint: false,
  messageSeller: true,
  offers: false,
  agentAttribution: true,
  makeOffer: true,
};

const SOLANA = 2_000_040_168;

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
        account: {
          status: "connected",
          vm: "svm",
          address: "D87okZNVcTr7AAb9mnH6mBTwS9HRryhaq7XNLzUwxKCb",
        },
        chainId: SOLANA,
        isSeller: false,
      }),
      "buyer",
    );
    assert.equal(
      listingPageViewer({
        account: {
          status: "connected",
          vm: "svm",
          address: "65Qmw9zhpkjxJApmFngx3dxmGo2KiZ4kyJycLsWh4gU9",
        },
        chainId: SOLANA,
        isSeller: true,
      }),
      "seller",
    );
    assert.equal(
      listingPageViewer({
        account: {
          status: "connected",
          vm: "evm",
          address: "0x1111111111111111111111111111111111111111",
          namespace: mintKargainNamespace(84532),
          chainId: 84532,
        },
        chainId: SOLANA,
        isSeller: false,
      }),
      "evm_on_svm",
    );
  });

  it("guest and buyer receive the buy block; seller receives seller copy and manage", () => {
    const guest = listingPassportBlocks({ ...listedBuyer, viewer: "guest" });
    const buyer = listingPassportBlocks(listedBuyer);
    const seller = listingPassportBlocks({
      ...listedBuyer,
      viewer: "seller",
      isOwner: true,
      canManageListing: true,
      showOwnerFloor: true,
      showRecallFlow: true,
      showDelistBeforeAuctionHint: true,
      messageSeller: false,
      offers: true,
      makeOffer: false,
    });
    const evm = listingPassportBlocks({ ...listedBuyer, viewer: "evm_on_svm" });

    assert.equal(guest.buy, "present");
    assert.equal(buyer.buy, "present");
    assert.equal(guest.sellerCopy, "absent");
    assert.equal(seller.buy, "absent");
    assert.equal(seller.sellerCopy, "present");
    assert.equal(seller.manage, "present");
    assert.equal(guest.manage, "absent");
    assert.equal(evm.buy, "reason");
    assert.equal(evm.sellerCopy, "absent");

    assert.equal(guest.directPayment, "present");
    assert.equal(guest.messageSeller, "present");
    assert.equal(guest.agent, "present");
    assert.equal(guest.makeOffer, "present");
    assert.equal(guest.pause, "absent");
    assert.equal(
      listingPassportBlocks({ ...listedBuyer, paused: true }).pause,
      "reason",
    );
    assert.equal(seller.sellerMessaging, "present");
    assert.equal(seller.offers, "present");
    assert.equal(seller.floor, "present");
    assert.equal(seller.recall, "present");
    assert.equal(seller.auctionHint, "present");
    assert.equal(guest.sellerMessaging, "absent");
    assert.equal(guest.floor, "absent");
    assert.equal(guest.recall, "absent");
  });

  it("manage page: seller delist works; price and note state the SVM reason; owner lists when unlisted", () => {
    const seller = listingManageBlocks({
      listingActive: true,
      notListed: false,
      viewer: "seller",
      isSeller: true,
      isOwner: true,
      canDelist: true,
      delistAdmissionRefusal: false,
      packedPrice: false,
      packedNote: false,
      ascendingConfigured: true,
    });
    assert.equal(seller.sellerMessaging, "present");
    assert.equal(seller.delist, "present");
    assert.equal(seller.auctionHint, "present");
    assert.equal(seller.priceChange, "reason");
    assert.equal(seller.paymentNote, "reason");
    assert.equal(seller.listForSale, "absent");

    const refused = listingManageBlocks({
      listingActive: true,
      notListed: false,
      viewer: "seller",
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
      listingActive: false,
      notListed: true,
      viewer: "buyer",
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
      listingActive: true,
      notListed: false,
      viewer: "guest",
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
