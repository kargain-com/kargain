/**
 * Mounts ListingBuyPanel with a connected Solana buyer. Reads and the wallet
 * are stubbed. Each case turns red if the named page behaviour is removed.
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import { after, before, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";

import { DENOMINATION_KIND } from "../lib/commerce/denomination.ts";
import type { ActiveEffectiveListing } from "../lib/marketplace/effective-listing.ts";
import { SVM_NATIVE_SETTLEMENT_ASSET } from "../lib/commerce/listing-settlement-display.ts";
import { writeConfirmStatusUnknownCopy } from "../lib/web3/write-confirm-copy.ts";
import { SvmConfirmRefusal } from "../lib/web3/svm-tx-confirm.ts";
import { SvmWriteOwnerRefusal } from "../lib/web3/svm-write-owner-refusal.ts";
import { createWagmiConfig } from "../lib/web3/wagmi-config.ts";
import { DisplayCurrencyProvider } from "../lib/marketplace/display-currency-context.tsx";
import {
  commercialActive,
  commercialSvmNamespaceIds,
} from "../lib/web3/commercial-active.ts";
import * as buyOwner from "../lib/commerce/fixed-price-buy.ts";
import * as activeAccountHook from "../hooks/use-active-account.ts";
import {
  installListingBuyPanelDom,
  type MiniDocument,
  type MiniElement,
} from "./listing-buy-panel-dom.ts";

const SOLANA = commercialSvmNamespaceIds()[0]!;
const BUYER = "D87okZNVcTr7AAb9mnH6mBTwS9HRryhaq7XNLzUwxKCb";
const SELLER = "65Qmw9zhpkjxJApmFngx3dxmGo2KiZ4kyJycLsWh4gU9";
const TOKEN_ID = "1";
const PRICE = 1_000_000_000n;
const RAISED = 2_000_000_000n;

const buyerAccount = {
  status: "connected" as const,
  vm: "svm" as const,
  address: BUYER,
};

let planCalls = 0;
let planDelayMs = 40;
let planHasDisclosure = true;
let buyCalls: bigint[] = [];
let buyOutcome: "ok" | "unknown" | "send_failed" = "ok";
let diagnoseCalls = 0;

function listingAt(price: bigint): ActiveEffectiveListing {
  return {
    active: true,
    seller: SELLER,
    price: price.toString(),
    denominationKind: DENOMINATION_KIND.Asset,
    asset: SVM_NATIVE_SETTLEMENT_ASSET,
    currencyCode: "0x00000000",
    fiatCurrency: 0,
    platformFeeBps: 250,
    agent: SVM_NATIVE_SETTLEMENT_ASSET,
  };
}

function disclosureFor(price: bigint) {
  return {
    price,
    escrowRent: 1n,
    messageFee: 1n,
    total: price + 2n,
    priceLabel: "1 SOL",
    escrowRentLabel: "0 SOL",
    messageFeeLabel: "0 SOL",
    totalLabel: "1 SOL",
    priorityFeeNote: buyOwner.FIXED_PRICE_BUY_PRIORITY_FEE_NOTE,
  };
}

mock.module("next/navigation", {
  exports: {
    useRouter: () => ({
      push() {},
      refresh() {},
      replace() {},
      prefetch() {},
    }),
    usePathname: () => "/",
    useSearchParams: () => new URLSearchParams(),
  },
});

mock.module("@/hooks/use-active-account", {
  exports: {
    ...activeAccountHook,
    useActiveAccount: () => ({
      account: buyerAccount,
      address: BUYER,
      isConnected: true,
      disconnect: async () => {},
      connect: async () => {},
      switchChain: async () => ({ ok: false as const, cause: "wrong_vm" as const }),
      connectOptions: [],
      signingBinding: { ok: false as const, cause: "wrong_vm" as const },
      svmWallet: null,
      isConnectPending: false,
      connectError: null,
    }),
  },
});

const buyOwnerMock = {
  exports: {
    ...buyOwner,
    planFixedPriceBuy: async (input: { shownPrice: bigint }) => {
      planCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, planDelayMs));
      if (!planHasDisclosure) {
        return {
          ok: false as const,
          cause: "fee_unavailable" as const,
          detail: "stubbed",
        };
      }
      return {
        ok: true as const,
        vm: "svm" as const,
        plan: {
          programId: commercialActive(SOLANA)?.fixedPriceConsignment ?? "",
          data: new Uint8Array(),
          accounts: [],
          feePayer: BUYER,
        },
        disclosure: disclosureFor(input.shownPrice),
      };
    },
    executeFixedPriceBuy: async (input: { shownPrice: bigint }) => {
      buyCalls.push(input.shownPrice);
      if (buyOutcome === "unknown") {
        throw new SvmConfirmRefusal({
          kind: "status_unknown",
          signature: "stub-sig",
        });
      }
      if (buyOutcome === "send_failed") {
        throw new SvmWriteOwnerRefusal({
          owner: "fixedPriceBuy",
          cause: "wallet_send_failed",
        });
      }
      return {
        vm: "svm" as const,
        signature: "stub-sig",
      };
    },
    diagnoseFixedPriceBuyStop: async () => {
      diagnoseCalls += 1;
      return new SvmWriteOwnerRefusal({
        owner: "fixedPriceBuy",
        cause: "lot_closed",
        namespace: SOLANA,
      });
    },
  },
};

mock.module("@/lib/commerce/fixed-price-buy", buyOwnerMock);

const doc: MiniDocument = installListingBuyPanelDom();

const { ListingBuyPanel } = await import(
  "../components/marketplace/listing-buy-panel.tsx"
);

let wagmiConfig: ReturnType<typeof createWagmiConfig> | null = null;

function Providers({
  client,
  children,
}: {
  client: QueryClient;
  children?: ReactNode;
}) {
  if (wagmiConfig == null) wagmiConfig = createWagmiConfig();
  return createElement(
    QueryClientProvider,
    { client },
    createElement(
      WagmiProvider,
      { config: wagmiConfig },
      createElement(DisplayCurrencyProvider, null, children),
    ),
  );
}

async function waitFor(check: () => boolean, ms = 2_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for panel state");
}

function buyButton(): MiniElement {
  const buttons = [...doc.querySelectorAll("button")];
  const found = buttons.find((button) => button.textContent === "Buy now");
  if (found == null) throw new Error("Buy now missing");
  return found;
}

function buyAnywayButton(): MiniElement {
  const buttons = [...doc.querySelectorAll("button")];
  const found = buttons.find((button) => button.textContent === "Buy anyway");
  if (found == null) throw new Error("Buy anyway missing");
  return found;
}

async function confirmRiskDialog(): Promise<void> {
  const accept = doc.querySelector("#buy-risk-accept");
  if (accept == null) throw new Error("risk accept missing");
  accept.click();
  await waitFor(() => {
    try {
      return buyAnywayButton().disabled === false;
    } catch {
      return false;
    }
  });
  buyAnywayButton().click();
}

describe("listing buy panel", () => {
  let root: Root | null = null;
  let host: MiniElement | null = null;
  let client: QueryClient;

  before(() => {
    wagmiConfig = createWagmiConfig();
  });

  after(() => {
    root?.unmount();
  });

  async function mount(
    listing: ActiveEffectiveListing,
    extras?: {
      passportStatus?: "UNVERIFIED" | "VERIFIED";
      disclosure?: boolean;
      outcome?: "ok" | "unknown" | "send_failed";
      planDelayMs?: number;
    },
  ) {
    root?.unmount();
    doc.body.replaceChildren();
    planCalls = 0;
    buyCalls = [];
    diagnoseCalls = 0;
    planDelayMs = extras?.planDelayMs ?? 40;
    planHasDisclosure = extras?.disclosure ?? true;
    buyOutcome = extras?.outcome ?? "ok";
    client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    host = doc.createElement("div");
    doc.body.appendChild(host);
    root = createRoot(host as unknown as HTMLElement);
    root.render(
      createElement(
        Providers,
        { client },
        createElement(ListingBuyPanel, {
          chainId: SOLANA,
          tokenId: TOKEN_ID,
          listing,
          passportStatus: extras?.passportStatus ?? "VERIFIED",
          vinCheck: "no_duplicate_found",
          hadDispute: false,
          directPaymentNote: "",
          pause: "absent",
          directPayment: "absent",
        }),
      ),
    );
  }

  async function remountListing(
    listing: ActiveEffectiveListing,
    extras?: { passportStatus?: "UNVERIFIED" | "VERIFIED" },
  ) {
    root?.render(
      createElement(
        Providers,
        { client },
        createElement(ListingBuyPanel, {
          chainId: SOLANA,
          tokenId: TOKEN_ID,
          listing,
          passportStatus: extras?.passportStatus ?? "VERIFIED",
          vinCheck: "no_duplicate_found",
          hadDispute: false,
          directPaymentNote: "",
          pause: "absent",
          directPayment: "absent",
        }),
      ),
    );
  }

  it("plans once while the lot, price, seller, asset, and buyer stay the same", async () => {
    await mount(listingAt(PRICE));
    await waitFor(() => {
      try {
        return buyButton().disabled === false;
      } catch {
        return false;
      }
    });
    const afterReady = planCalls;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(planCalls, afterReady);
    assert.equal(planCalls, 1);
    assert.equal(buyButton().disabled, false);
  });

  it("keeps Buy now disabled without a disclosure for the current price", async () => {
    await mount(listingAt(PRICE), { planDelayMs: 400 });
    await waitFor(() => {
      try {
        buyButton();
        return true;
      } catch {
        return false;
      }
    });
    assert.equal(buyButton().disabled, true);
    buyButton().click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(buyCalls, []);
    await waitFor(() => {
      try {
        return buyButton().disabled === false;
      } catch {
        return false;
      }
    });
    await remountListing(listingAt(RAISED));
    await waitFor(() => doc.body.textContent.includes("2 SOL"));
    assert.equal(buyButton().disabled, true);
    buyButton().click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(buyCalls, []);
  });

  it("does not buy when the price changes while the risk dialog is open", async () => {
    await mount(listingAt(PRICE), { passportStatus: "UNVERIFIED" });
    await waitFor(() => {
      try {
        return buyButton().disabled === false;
      } catch {
        return false;
      }
    });
    buyButton().click();
    await waitFor(() => doc.body.textContent.includes("Review purchase risks"));
    assert.match(doc.body.textContent, /You pay 1 SOL/);
    await confirmRiskDialog();
    await waitFor(() => buyCalls.length === 1);
    assert.deepEqual(buyCalls, [PRICE]);

    await mount(listingAt(PRICE), { passportStatus: "UNVERIFIED" });
    await waitFor(() => {
      try {
        return buyButton().disabled === false;
      } catch {
        return false;
      }
    });
    buyButton().click();
    await waitFor(() => doc.body.textContent.includes("Review purchase risks"));
    assert.match(doc.body.textContent, /You pay 1 SOL/);
    await remountListing(listingAt(RAISED), { passportStatus: "UNVERIFIED" });
    await waitFor(() => doc.body.textContent.includes("Buy anyway"));
    assert.match(doc.body.textContent, /You pay 1 SOL/);
    await confirmRiskDialog();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(buyCalls, []);
  });

  it("refreshes reads after a stop", async () => {
    await mount(listingAt(PRICE), { outcome: "send_failed" });
    await waitFor(() => {
      try {
        return buyButton().disabled === false;
      } catch {
        return false;
      }
    });
    const seen: string[] = [];
    const original = client.invalidateQueries.bind(client);
    client.invalidateQueries = (async (filters?: { queryKey?: readonly unknown[] }) => {
      if (filters?.queryKey?.[0] != null) seen.push(String(filters.queryKey[0]));
      return original(filters as never);
    }) as typeof client.invalidateQueries;
    buyButton().click();
    await waitFor(() => seen.includes("svm-keyed-reads") && seen.includes("fixed-price-buy-plan"));
    await waitFor(() => diagnoseCalls > 0);
    assert.ok(seen.includes("svm-keyed-reads"));
    assert.ok(seen.includes("fixed-price-buy-plan"));
  });

  it("keeps the unknown-status sentence and does not replace it with a lot cause", async () => {
    await mount(listingAt(PRICE), { outcome: "unknown" });
    await waitFor(() => {
      try {
        return buyButton().disabled === false;
      } catch {
        return false;
      }
    });
    buyButton().click();
    await waitFor(
      () => doc.body.textContent.includes(writeConfirmStatusUnknownCopy()),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(diagnoseCalls, 0);
    assert.match(doc.body.textContent, /may still land/);
    assert.doesNotMatch(doc.body.textContent, /no longer listed/);
  });
});
