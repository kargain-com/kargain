/**
 * Sole owner of which passport and manage-page blocks a viewer receives
 * for a listed lot. Components mount from this state; tests read the same
 * state. A block works, states its reason, or is correctly absent.
 */

import type { ActiveAccount } from "@/lib/web3/active-account";
import { commercialActive } from "@/lib/web3/commercial-active";

export type ListingPageViewer = "guest" | "buyer" | "seller" | "evm_on_svm";

export function listingPageViewer(input: {
  account: ActiveAccount;
  chainId: number;
  isSeller: boolean;
}): ListingPageViewer {
  if (input.account.status !== "connected") return "guest";
  const stack = commercialActive(input.chainId);
  if (input.account.vm === "evm" && stack?.vm === "svm") return "evm_on_svm";
  return input.isSeller ? "seller" : "buyer";
}

export type ListingBlockState = "present" | "absent" | "reason";

export type ListingPassportBlocks = {
  buy: ListingBlockState;
  sellerCopy: ListingBlockState;
  manage: ListingBlockState;
  pause: ListingBlockState;
  directPayment: ListingBlockState;
  sellerMessaging: ListingBlockState;
  messageSeller: ListingBlockState;
  offers: ListingBlockState;
  agent: ListingBlockState;
  floor: ListingBlockState;
  recall: ListingBlockState;
  auctionHint: ListingBlockState;
  makeOffer: ListingBlockState;
};

export type ListingManageBlocks = {
  sellerMessaging: ListingBlockState;
  delist: ListingBlockState;
  delistRefusal: ListingBlockState;
  priceChange: ListingBlockState;
  paymentNote: ListingBlockState;
  listForSale: ListingBlockState;
  auctionHint: ListingBlockState;
};

export type ListingPassportBlockInput = {
  listingActive: boolean;
  viewer: ListingPageViewer;
  paused: boolean;
  hasDirectPayment: boolean;
  listingHasAgent: boolean;
  locationBlocksWrites: boolean;
  isOwner: boolean;
  canManageListing: boolean;
  showOwnerFloor: boolean;
  showRecallFlow: boolean;
  showDelistBeforeAuctionHint: boolean;
  messageSeller: boolean;
  offers: boolean;
  agentAttribution: boolean;
  makeOffer: boolean;
};

export type ListingManageBlockInput = {
  listingActive: boolean;
  notListed: boolean;
  viewer: ListingPageViewer;
  isSeller: boolean;
  isOwner: boolean;
  canDelist: boolean;
  delistAdmissionRefusal: boolean;
  packedPrice: boolean;
  packedNote: boolean;
  ascendingConfigured: boolean;
};

function present(flag: boolean): ListingBlockState {
  return flag ? "present" : "absent";
}

export function listingPassportBlocks(
  input: ListingPassportBlockInput,
): ListingPassportBlocks {
  const isSeller = input.viewer === "seller";
  const buyListed = input.listingActive && !isSeller;
  return {
    buy: !buyListed
      ? "absent"
      : input.viewer === "evm_on_svm"
        ? "reason"
        : "present",
    sellerCopy: present(input.listingActive && isSeller),
    manage: present(input.canManageListing && !input.locationBlocksWrites),
    pause: input.listingActive && input.paused ? "reason" : "absent",
    directPayment: present(input.listingActive && input.hasDirectPayment),
    sellerMessaging: present(input.listingActive && isSeller),
    messageSeller: present(input.messageSeller),
    offers: present(input.offers),
    agent: present(input.agentAttribution),
    floor: present(input.showOwnerFloor && !input.locationBlocksWrites),
    recall: present(input.showRecallFlow && !input.locationBlocksWrites),
    auctionHint: present(input.showDelistBeforeAuctionHint),
    makeOffer: present(input.makeOffer),
  };
}

export function listingManageBlocks(
  input: ListingManageBlockInput,
): ListingManageBlocks {
  const sellerListed = input.listingActive && input.isSeller;
  return {
    sellerMessaging: present(sellerListed),
    delist: present(sellerListed && input.canDelist),
    delistRefusal: present(sellerListed && !input.canDelist && input.delistAdmissionRefusal),
    priceChange: sellerListed ? (input.packedPrice ? "present" : "reason") : "absent",
    paymentNote: sellerListed ? (input.packedNote ? "present" : "reason") : "absent",
    listForSale: present(input.notListed && input.isOwner),
    auctionHint: present(sellerListed && input.canDelist && input.ascendingConfigured),
  };
}
