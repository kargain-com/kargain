/**
 * Sole owner of which passport and manage-page blocks a viewer receives
 * for a listed lot. Components mount from this state; tests read the same
 * state. A block works, states its reason, or is correctly absent.
 *
 * Inputs are the lot and the connected account. Flags such as "message
 * seller" are derived here, never hand-set by a caller.
 */

import { hasCommerceMode } from "@/lib/commerce/mode";
import { hasListingAgent } from "@/lib/marketplace/listing-agent";
import { isOnChainNftOwner } from "@/lib/passport/passport-holder";
import { isEvmHexAddress } from "@/lib/passport/passport-owner";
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
  chainId: number;
  account: ActiveAccount;
  listingActive: boolean;
  seller: string | null;
  agent: string | null | undefined;
  passportOwner: string | null;
  settlementNote: string;
  paused: boolean;
  locationBlocksWrites: boolean;
  sellerNostrPubkey: string | null;
  isPassportHolder: boolean;
  compensationFormKnown: boolean;
  floorUnitsKnown: boolean;
};

export type ListingManageBlockInput = {
  chainId: number;
  account: ActiveAccount;
  listingActive: boolean;
  notListed: boolean;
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

function connectedAddressOf(account: ActiveAccount): string | undefined {
  return account.status === "connected" ? account.address : undefined;
}

/** Messaging needs an Ethereum session and an EVM hex peer. */
function messagingStatesReason(input: {
  chainId: number;
  peer: string | null;
}): boolean {
  const stack = commercialActive(input.chainId);
  if (stack?.vm === "svm") return true;
  return input.peer != null && !isEvmHexAddress(input.peer);
}

function sellerMessagingState(input: {
  listingActive: boolean;
  isSeller: boolean;
  chainId: number;
  account: ActiveAccount;
}): ListingBlockState {
  if (!input.listingActive || !input.isSeller) return "absent";
  const stack = commercialActive(input.chainId);
  if (stack?.vm === "svm" || input.account.status !== "connected") {
    return stack?.vm === "svm" ? "reason" : "present";
  }
  if (input.account.vm === "svm") return "reason";
  return "present";
}

export function listingPassportBlocks(
  input: ListingPassportBlockInput,
): ListingPassportBlocks {
  const address = connectedAddressOf(input.account);
  const isSeller = Boolean(
    input.listingActive &&
      isOnChainNftOwner(address, input.seller, input.chainId),
  );
  const viewer = listingPageViewer({
    account: input.account,
    chainId: input.chainId,
    isSeller,
  });
  const listingHasAgent = hasListingAgent(input.agent);
  const isAgent = Boolean(
    listingHasAgent &&
      isOnChainNftOwner(address, input.agent, input.chainId),
  );
  const isOwner = isOnChainNftOwner(
    address,
    input.passportOwner,
    input.chainId,
  );
  const hasDirectPayment = input.settlementNote.length > 0;
  const contactPeer = input.listingActive ? input.seller : input.passportOwner;
  const showMessageSeller = Boolean(
    contactPeer && !input.isPassportHolder && !isSeller,
  );
  const messageNeedsReason = messagingStatesReason({
    chainId: input.chainId,
    peer: contactPeer,
  });
  const sellerIsEvm = input.seller != null && isEvmHexAddress(input.seller);
  const agentIsEvm = input.agent != null && isEvmHexAddress(input.agent);
  const buyListed = input.listingActive && !isSeller;

  return {
    buy: !buyListed
      ? "absent"
      : viewer === "evm_on_svm"
        ? "reason"
        : "present",
    sellerCopy: present(input.listingActive && isSeller),
    manage: present(
      Boolean(address) && input.listingActive && isSeller && !input.locationBlocksWrites,
    ),
    pause: input.listingActive && input.paused ? "reason" : "absent",
    directPayment: present(input.listingActive && hasDirectPayment),
    sellerMessaging: sellerMessagingState({
      listingActive: input.listingActive,
      isSeller,
      chainId: input.chainId,
      account: input.account,
    }),
    messageSeller: !showMessageSeller
      ? "absent"
      : messageNeedsReason
        ? "reason"
        : "present",
    offers: present(
      !input.locationBlocksWrites &&
        input.listingActive &&
        hasDirectPayment &&
        (isSeller || isAgent) &&
        Boolean(input.sellerNostrPubkey) &&
        sellerIsEvm,
    ),
    agent: present(
      input.listingActive && listingHasAgent && Boolean(input.agent) && agentIsEvm,
    ),
    floor: present(
      isOwner &&
        input.listingActive &&
        listingHasAgent &&
        input.compensationFormKnown &&
        input.floorUnitsKnown &&
        !input.locationBlocksWrites,
    ),
    recall: present(
      isOwner &&
        input.listingActive &&
        listingHasAgent &&
        !input.locationBlocksWrites,
    ),
    auctionHint: present(
      input.listingActive &&
        isSeller &&
        hasCommerceMode("ascending", input.chainId),
    ),
    makeOffer: present(
      !input.locationBlocksWrites &&
        input.listingActive &&
        hasDirectPayment &&
        sellerIsEvm,
    ),
  };
}

export function listingManageBlocks(
  input: ListingManageBlockInput,
): ListingManageBlocks {
  const sellerListed = input.listingActive && input.isSeller;
  return {
    sellerMessaging: sellerMessagingState({
      listingActive: input.listingActive,
      isSeller: input.isSeller,
      chainId: input.chainId,
      account: input.account,
    }),
    delist: present(sellerListed && input.canDelist),
    delistRefusal: present(
      sellerListed && !input.canDelist && input.delistAdmissionRefusal,
    ),
    priceChange: sellerListed ? (input.packedPrice ? "present" : "reason") : "absent",
    paymentNote: sellerListed ? (input.packedNote ? "present" : "reason") : "absent",
    listForSale: present(input.notListed && input.isOwner),
    auctionHint: present(
      sellerListed && input.canDelist && input.ascendingConfigured,
    ),
  };
}
