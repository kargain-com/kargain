/**
 * Mounts PassportDataStrip on both VMs. Owner comes from the chain holder.
 * The index owner is not presented as confirmed while the chain has not answered.
 * Solana lots are not indexed: the seller comes from listing state.
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import { after, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { AuctionRow } from "../lib/auction/map-ponder-auction.ts";
import type { ListingState } from "../lib/marketplace/listing-state.ts";
import type { FixedPriceListingDetailProp } from "../lib/passport/fetch-passport-detail.ts";
import type { PassportHolder } from "../lib/passport/passport-holder.ts";
import { deriveSvmPda } from "../lib/svm/derive-pda.ts";
import {
  commercialActive,
  commercialSvmNamespaceIds,
} from "../lib/web3/commercial-active.ts";
import { mintProtocolOwner } from "../lib/web3/protocol-address.ts";
import { shortAddress } from "../lib/web3/wallet-display.ts";
import {
  installListingBuyPanelDom,
  type MiniDocument,
  type MiniElement,
} from "./listing-buy-panel-dom.ts";

const EVM_NS = 84532;
const evmStack = commercialActive(EVM_NS);
if (evmStack == null || evmStack.vm !== "evm") {
  throw new Error("EVM commercial stack missing");
}
const SVM_NS = commercialSvmNamespaceIds()[0]!;
const svmStack = commercialActive(SVM_NS);
if (svmStack == null || svmStack.vm !== "svm") {
  throw new Error("Solana commercial stack missing");
}

const EVM_SELLER = "0x1111111111111111111111111111111111111111";
const EVM_BUYER = "0x2222222222222222222222222222222222222222";
const SVM_SELLER = "65Qmw9zhpkjxJApmFngx3dxmGo2KiZ4kyJycLsWh4gU9";
const SVM_BUYER = "D87okZNVcTr7AAb9mnH6mBTwS9HRryhaq7XNLzUwxKCb";
const TOKEN = "1";
const PENDING_COPY = "Waiting for the chain to answer who owns this passport.";
const REFUSED_COPY = "The chain refused to answer who owns this passport.";
const TRANSIT_COPY = "This passport is in transit.";
const SALE_HOLDS_COPY = "A sale holds this passport.";

function requiredProgramId(
  value: string | undefined,
  name: string,
): string {
  if (value == null || value.length === 0) {
    throw new Error(`commercial stack missing ${name}`);
  }
  return value;
}

const EVM_FIXED_PRICE = requiredProgramId(
  evmStack.fixedPriceConsignment,
  "fixedPriceConsignment",
);
const EVM_ASCENDING = requiredProgramId(
  evmStack.ascendingConsignment,
  "ascendingConsignment",
);
const SVM_FIXED_PRICE = requiredProgramId(
  svmStack.fixedPriceConsignment,
  "fixedPriceConsignment",
);
const SVM_ASCENDING = requiredProgramId(
  svmStack.ascendingConsignment,
  "ascendingConsignment",
);

let holder: PassportHolder = { status: "pending" };
let listingState: ListingState = { status: "not_listed" };
let auctionRow: AuctionRow | null = null;

mock.module("next/link", {
  exports: {
    default: function Link({
      href,
      children,
      title,
      className,
    }: {
      href: string;
      children?: ReactNode;
      title?: string;
      className?: string;
    }) {
      return createElement("a", { href, title, className }, children);
    },
  },
});

mock.module("@/hooks/use-ens-profile", {
  exports: {
    ENS_CHAIN_ID: 1,
    useEnsProfile: (address: string | undefined) => ({
      displayName: address ? shortAddress(address) : "",
      avatarUrl: null,
      isLoading: false,
    }),
  },
});

mock.module("@/hooks/use-passport-holder", {
  exports: {
    usePassportHolder: () => ({
      holder,
      refetch() {},
    }),
  },
});

mock.module("@/hooks/use-listing-state", {
  exports: {
    useListingState: () => ({
      state: listingState,
      commerce: {},
      facts: {},
      paused: undefined,
    }),
  },
});

mock.module("@/hooks/use-auction-detail", {
  exports: {
    useAuctionDetail: () => ({
      auction: auctionRow,
      uiState: auctionRow?.active ? "BIDDING" : "NONE",
    }),
  },
});

mock.module("@/components/marketplace/listing-display-price", {
  exports: {
    ListingDisplayPrice: () => createElement("p", null, "price"),
  },
});

const doc: MiniDocument = installListingBuyPanelDom();
const { PassportDataStrip } = await import(
  "../components/passport/passport-data-strip.tsx"
);

function known(namespace: number, owner: string): PassportHolder {
  const minted = mintProtocolOwner(namespace, owner);
  if (minted == null) throw new Error(`unmintable owner ${owner}`);
  return { status: "known", owner: minted, source: "chain" };
}

function projection(
  namespace: number,
  owner: string,
  reason: "chain_pending" | "chain_refused" = "chain_pending",
): PassportHolder {
  const minted = mintProtocolOwner(namespace, owner);
  if (minted == null) throw new Error(`unmintable owner ${owner}`);
  return { status: "projection", owner: minted, reason };
}

function listed(seller: string): ListingState {
  return {
    status: "listed_with_details",
    listing: {
      active: true,
      seller,
      price: "1",
      denominationKind: 0,
      asset: "",
      currencyCode: "",
      fiatCurrency: 0,
    },
  };
}

function listing(seller: string): FixedPriceListingDetailProp {
  return {
    active: true,
    seller,
    price: "1",
    denominationKind: 0,
    asset: "",
    currencyCode: "",
    fiatCurrency: 0,
    fiatPrice1e8: "0",
  };
}

function auction(chainId: number, seller: string): AuctionRow {
  return {
    chainId,
    tokenId: TOKEN,
    seller: seller as `0x${string}`,
    agent: null,
    asset: "",
    assetLabel: "native",
    reserve: 0n,
    duration: 0n,
    agentFeeBps: 0,
    ownerMinAsset: 0n,
    startedAt: 0n,
    endsAt: 0n,
    highestBidder: null,
    highestBid: 0n,
    active: true,
    phase: "BIDDING",
    returnRequestedAt: null,
    createdAt: 0n,
    updatedAt: 0n,
    passportStatus: "UNVERIFIED",
    verifier: "",
    title: "",
    image: null,
    make: null,
    model: null,
    year: null,
    mileageKm: null,
    vinCheck: "unknown",
    settlement: null,
  };
}

describe("passport data strip", () => {
  let root: Root | null = null;
  let host: MiniElement | null = null;

  after(() => {
    root?.unmount();
  });

  async function mount(props: {
    chainId: number;
    projectionOwner: string;
    listing?: FixedPriceListingDetailProp | null;
    auction?: AuctionRow | null;
  }): Promise<string> {
    root?.unmount();
    doc.body.replaceChildren();
    host = doc.createElement("div");
    doc.body.appendChild(host);
    root = createRoot(host as unknown as HTMLElement);
    root.render(
      createElement(PassportDataStrip, {
        tokenId: TOKEN,
        listing: props.listing ?? null,
        auction: props.auction ?? null,
        chainId: props.chainId,
        holderNamespace: props.chainId,
        projectionOwner: props.projectionOwner,
        mileageKm: null,
        status: "UNVERIFIED",
        verifier: "",
      }),
    );
    const waiting =
      holder.status === "pending" ||
      (holder.status === "projection" && holder.reason === "chain_pending");
    const start = Date.now();
    while (Date.now() - start < 2_000) {
      const text = doc.body.textContent;
      if (text.includes("Owner") || text.includes("Seller")) {
        if (waiting && text.includes(PENDING_COPY)) return text;
        if (
          !waiting &&
          !text.includes(PENDING_COPY) &&
          (text.includes(REFUSED_COPY) ||
            text.includes(TRANSIT_COPY) ||
            text.includes(SALE_HOLDS_COPY) ||
            host.querySelector("a") != null)
        ) {
          return text;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return doc.body.textContent;
  }

  function resetSaleSources() {
    listingState = { status: "not_listed" };
    auctionRow = null;
  }

  it("shows the owner with one cell when there is no metadata and no lot", async () => {
    resetSaleSources();
    holder = known(EVM_NS, EVM_BUYER);
    const text = await mount({
      chainId: EVM_NS,
      projectionOwner: EVM_BUYER,
    });
    assert.match(text, /Owner/);
    assert.equal(host?.querySelector("a")?.getAttribute("title"), EVM_BUYER);
    assert.doesNotMatch(text, new RegExp(PENDING_COPY));
  });

  it("shows Seller for an open EVM lot from listing state", async () => {
    resetSaleSources();
    listingState = listed(EVM_SELLER);
    holder = known(EVM_NS, EVM_FIXED_PRICE);
    const text = await mount({
      chainId: EVM_NS,
      projectionOwner: EVM_FIXED_PRICE,
      listing: listing(EVM_SELLER),
    });
    assert.match(text, /Seller/);
    assert.equal(host?.querySelector("a")?.getAttribute("title"), EVM_SELLER);
    assert.equal(text.includes(EVM_FIXED_PRICE), false);
  });

  it("shows Seller for an EVM lot that is open on chain and not yet indexed", async () => {
    resetSaleSources();
    listingState = listed(EVM_SELLER);
    holder = known(EVM_NS, EVM_FIXED_PRICE);
    const text = await mount({
      chainId: EVM_NS,
      projectionOwner: EVM_FIXED_PRICE,
    });
    assert.match(text, /Seller/);
    assert.equal(host?.querySelector("a")?.getAttribute("title"), EVM_SELLER);
    assert.equal(text.includes(EVM_FIXED_PRICE), false);
  });

  it("shows Seller for an open EVM auction", async () => {
    resetSaleSources();
    auctionRow = auction(EVM_NS, EVM_SELLER);
    holder = known(EVM_NS, EVM_ASCENDING);
    const text = await mount({
      chainId: EVM_NS,
      projectionOwner: EVM_ASCENDING,
      auction: auctionRow,
    });
    assert.match(text, /Seller/);
    assert.equal(host?.querySelector("a")?.getAttribute("title"), EVM_SELLER);
    assert.equal(text.includes(EVM_ASCENDING), false);
  });

  it("shows the buyer after a sale while the index still names the seller", async () => {
    resetSaleSources();
    holder = known(EVM_NS, EVM_BUYER);
    const text = await mount({
      chainId: EVM_NS,
      projectionOwner: EVM_SELLER,
    });
    assert.equal(host?.querySelector("a")?.getAttribute("title"), EVM_BUYER);
    assert.equal(text.includes(shortAddress(EVM_SELLER)), false);
  });

  it("does not present the index owner as confirmed when the chain does not answer", async () => {
    resetSaleSources();
    holder = projection(EVM_NS, EVM_SELLER);
    const text = await mount({
      chainId: EVM_NS,
      projectionOwner: EVM_SELLER,
    });
    assert.match(text, new RegExp(PENDING_COPY));
    assert.equal(host?.querySelector("a"), null);
  });

  it("says the chain refused when the owner read is refused", async () => {
    resetSaleSources();
    holder = projection(EVM_NS, EVM_SELLER, "chain_refused");
    const text = await mount({
      chainId: EVM_NS,
      projectionOwner: EVM_SELLER,
    });
    assert.match(text, new RegExp(REFUSED_COPY));
    assert.doesNotMatch(text, new RegExp(PENDING_COPY));
    assert.equal(host?.querySelector("a"), null);
  });

  it("says the passport is in transit", async () => {
    resetSaleSources();
    holder = { status: "in_transit" };
    const text = await mount({
      chainId: EVM_NS,
      projectionOwner: EVM_SELLER,
    });
    assert.match(text, new RegExp(TRANSIT_COPY));
    assert.doesNotMatch(text, new RegExp(PENDING_COPY));
    assert.equal(host?.querySelector("a"), null);
  });

  it("shows the owner with one cell on Solana when there is no metadata and no lot", async () => {
    resetSaleSources();
    holder = known(SVM_NS, SVM_BUYER);
    const text = await mount({
      chainId: SVM_NS,
      projectionOwner: SVM_BUYER,
    });
    assert.match(text, /Owner/);
    assert.equal(host?.querySelector("a")?.getAttribute("title"), SVM_BUYER);
  });

  it("shows Seller for an open Solana lot held by the custody account", async () => {
    resetSaleSources();
    listingState = listed(SVM_SELLER);
    const pda = await deriveSvmPda({
      recipe: "kargain-consignment-base/custody_authority",
      programId: SVM_FIXED_PRICE,
    });
    assert.equal(pda.ok, true);
    if (!pda.ok) return;
    holder = known(SVM_NS, pda.address);
    const text = await mount({
      chainId: SVM_NS,
      projectionOwner: SVM_SELLER,
    });
    assert.match(text, /Seller/);
    assert.equal(host?.querySelector("a")?.getAttribute("title"), SVM_SELLER);
    assert.equal(text.includes(pda.address), false);
    assert.equal(text.includes(SVM_FIXED_PRICE), false);
  });

  it("says a sale holds a Solana lot when listing state has no seller", async () => {
    resetSaleSources();
    const pda = await deriveSvmPda({
      recipe: "kargain-consignment-base/custody_authority",
      programId: SVM_FIXED_PRICE,
    });
    assert.equal(pda.ok, true);
    if (!pda.ok) return;
    holder = known(SVM_NS, pda.address);
    const text = await mount({
      chainId: SVM_NS,
      projectionOwner: SVM_SELLER,
    });
    assert.match(text, new RegExp(SALE_HOLDS_COPY));
    assert.doesNotMatch(text, new RegExp(PENDING_COPY));
    assert.equal(host?.querySelector("a"), null);
    assert.equal(text.includes(pda.address), false);
  });

  it("shows Seller for an open Solana auction held by the custody account", async () => {
    resetSaleSources();
    auctionRow = auction(SVM_NS, SVM_SELLER);
    const pda = await deriveSvmPda({
      recipe: "kargain-consignment-base/custody_authority",
      programId: SVM_ASCENDING,
    });
    assert.equal(pda.ok, true);
    if (!pda.ok) return;
    holder = known(SVM_NS, pda.address);
    const text = await mount({
      chainId: SVM_NS,
      projectionOwner: SVM_SELLER,
    });
    assert.match(text, /Seller/);
    assert.equal(host?.querySelector("a")?.getAttribute("title"), SVM_SELLER);
    assert.equal(text.includes(pda.address), false);
  });

  it("shows the Solana buyer after a sale while the index still names the seller", async () => {
    resetSaleSources();
    holder = known(SVM_NS, SVM_BUYER);
    const text = await mount({
      chainId: SVM_NS,
      projectionOwner: SVM_SELLER,
    });
    assert.equal(host?.querySelector("a")?.getAttribute("title"), SVM_BUYER);
    assert.equal(text.includes(SVM_SELLER), false);
  });

  it("does not present the Solana index owner as confirmed when the chain does not answer", async () => {
    resetSaleSources();
    holder = projection(SVM_NS, SVM_SELLER);
    const text = await mount({
      chainId: SVM_NS,
      projectionOwner: SVM_SELLER,
    });
    assert.match(text, new RegExp(PENDING_COPY));
    assert.equal(host?.querySelector("a"), null);
  });
});
