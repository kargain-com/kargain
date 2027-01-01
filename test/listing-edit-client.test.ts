/**
 * Mounts ListingEditClient on a Solana passport. Fiat is withheld with the
 * feed sentence; a refused open shows its sentence inside List for sale.
 * Open and delist keep the last result after the section leaves, and a new
 * press replaces the previous result.
 */
import { listingEditDom as doc } from "./listing-edit-client-dom.ts";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { after, describe, it } from "node:test";
import { createElement, useEffect, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";

import { DENOMINATION_KIND, ZERO_CURRENCY_CODE } from "../lib/commerce/denomination.ts";
import { ZERO_ADDRESS } from "../lib/commerce/consignment.ts";
import {
  deriveOpenableTerms,
  FIAT_TOKEN_FEED_REQUIRED_REASON,
} from "../lib/commerce/openable-terms.ts";
import { mintProtocolOwner } from "../lib/web3/protocol-address.ts";
import { SvmWriteOwnerRefusal } from "../lib/web3/svm-write-owner-refusal.ts";
import { SvmConfirmRefusal } from "../lib/web3/svm-tx-confirm.ts";
import { txErrorMessage } from "../lib/marketplace/tx-error-message.ts";
import { writeConfirmStatusUnknownCopy } from "../lib/web3/write-confirm-copy.ts";
import { createWagmiConfig } from "../lib/web3/wagmi-config.ts";
import { DisplayCurrencyProvider } from "../lib/marketplace/display-currency-context.tsx";
import {
  commercialActive,
  commercialSvmNamespaceIds,
} from "../lib/web3/commercial-active.ts";
import * as activeAccountHook from "../hooks/use-active-account.ts";
import { MiniEvent, type MiniElement } from "./listing-buy-panel-dom.ts";

const SOLANA = commercialSvmNamespaceIds()[0]!;
const SELLER = "65Qmw9zhpkjxJApmFngx3dxmGo2KiZ4kyJycLsWh4gU9";
const TOKEN_ID = "7";
const OPEN_REFUSAL = new SvmWriteOwnerRefusal({
  owner: "openFixedPriceConsignment",
  cause: "encumbrance_seed_required",
  detail: "FixedPrice missing from PassportConfig sources",
});
const OPEN_REFUSAL_COPY = txErrorMessage(OPEN_REFUSAL);
const DELIST_REFUSAL = new SvmWriteOwnerRefusal({
  owner: "fixedPriceOwnerWithdraw",
  cause: "send_failed",
  detail: "delist refused",
});
const DELIST_REFUSAL_COPY = txErrorMessage(DELIST_REFUSAL);
const UNKNOWN_COPY = writeConfirmStatusUnknownCopy();
const LISTED_LOT = {
  active: true as const,
  seller: SELLER,
  price: "1000000000",
  denominationKind: DENOMINATION_KIND.Asset,
  asset: ZERO_ADDRESS,
  currencyCode: ZERO_CURRENCY_CODE,
  fiatCurrency: 0,
};

type WriteOutcome = "ok" | "refuse" | "unknown-landed";

let listed = false;
let openOutcome: WriteOutcome = "refuse";
let delistOutcome: WriteOutcome = "refuse";
const listingListeners = new Set<() => void>();

function setListed(next: boolean): void {
  listed = next;
  for (const listener of listingListeners) listener();
}

function listingSnapshot() {
  if (!listed) {
    return {
      state: { status: "not_listed" as const },
      commerce: {
        listing: null,
        settlementNote: "",
        evmReadsPlanned: false,
        refetch: async () => {},
      },
      facts: {},
      paused: false,
    };
  }
  return {
    state: { status: "listed_with_details" as const, listing: LISTED_LOT },
    commerce: {
      listing: LISTED_LOT,
      settlementNote: "",
      evmReadsPlanned: false,
      refetch: async () => {},
    },
    facts: {},
    paused: false,
  };
}

const sellerAccount = {
  status: "connected" as const,
  vm: "svm" as const,
  address: SELLER,
};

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

mock.module("next/link", {
  exports: {
    default: function Link({
      href,
      children,
      ...rest
    }: {
      href: string;
      children?: ReactNode;
      className?: string;
      title?: string;
    }) {
      return createElement("a", { href, ...rest }, children);
    },
  },
});

mock.module("@/hooks/use-active-account", {
  exports: {
    ...activeAccountHook,
    useActiveAccount: () => ({
      account: sellerAccount,
      address: SELLER,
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

mock.module("@/hooks/use-openable-terms", {
  exports: {
    useOpenableTerms: () => ({
      options: deriveOpenableTerms({
        mode: "fixedPrice",
        modeAvailable: true,
        configResolved: true,
        native: { label: "SOL", decimals: 9, feed: "" },
        paymentTokens: [],
        currencyFeeds: [],
      }),
      pending: false,
      ponderError: undefined,
      refetch: async () => {},
    }),
    openableTermsQueryKey: () => ["commerce-open-options"],
  },
});

mock.module("@/hooks/use-listing-state", {
  exports: {
    useListingState: () => {
      const [, setTick] = useState(0);
      useEffect(() => {
        const listener = () => setTick((n) => n + 1);
        listingListeners.add(listener);
        return () => {
          listingListeners.delete(listener);
        };
      }, []);
      return listingSnapshot();
    },
  },
});

mock.module("@/hooks/use-passport-holder", {
  exports: {
    usePassportHolder: () => ({
      holder: {
        status: "known" as const,
        owner: mintProtocolOwner(SOLANA, SELLER)!,
        source: "chain" as const,
      },
      refetch: () => {},
    }),
  },
});

mock.module("@/hooks/use-commerce-mode-approval", {
  exports: {
    useCommerceModeApproval: () => ({
      isApproved: true,
      approveToken: async () => {},
      approvalBusy: false,
      refetch: async () => {},
    }),
  },
});

mock.module("@/hooks/use-open-fixed-price-consignment", {
  exports: {
    useOpenFixedPriceConsignment: () => ({
      openFixedPriceConsignment: async () => {
        if (openOutcome === "refuse") throw OPEN_REFUSAL;
        setListed(true);
        if (openOutcome === "unknown-landed") {
          throw new SvmConfirmRefusal({
            kind: "status_unknown",
            signature: "open-sig",
          });
        }
        return "open-sig";
      },
      isPending: false,
      reset: () => {},
    }),
  },
});

mock.module("@/hooks/use-fixed-price-owner-withdraw", {
  exports: {
    useFixedPriceOwnerWithdraw: () => ({
      fixedPriceOwnerWithdraw: async () => {
        if (delistOutcome === "refuse") throw DELIST_REFUSAL;
        setListed(false);
        if (delistOutcome === "unknown-landed") {
          throw new SvmConfirmRefusal({
            kind: "status_unknown",
            signature: "delist-sig",
          });
        }
        return "delist-sig";
      },
      isPending: false,
    }),
  },
});

mock.module("@/lib/web3/evm-write-adapter", {
  exports: {
    useEvmWriteContract: () => ({
      writeContractAsync: async () => {
        throw new Error("EVM write is not used on this Solana mount");
      },
      isPending: false,
    }),
  },
});

mock.module("@/components/marketplace/seller-messaging-banner", {
  exports: {
    SellerMessagingBanner: ({
      unavailableCopy,
    }: {
      unavailableCopy?: string;
    }) =>
      unavailableCopy
        ? createElement("p", { role: "status" }, unavailableCopy)
        : null,
  },
});

mock.module("@/hooks/use-tx-sync", {
  exports: {
    TX_SYNC_LAG_ADVISORY: "Indexer is catching up.",
    useTxSync: () => {
      const [error, setError] = useState<string | null>(null);
      return {
        runTx: async (writeFn: () => Promise<unknown>) => {
          setError(null);
          try {
            await writeFn();
            return { ok: true as const, outcome: {} };
          } catch (err) {
            setError(txErrorMessage(err));
            if (err instanceof SvmConfirmRefusal && err.outcome.kind === "status_unknown") {
              return {
                ok: false as const,
                refusal: {
                  kind: "status_unknown" as const,
                  writeReference: err.outcome.signature,
                },
              };
            }
            return {
              ok: false as const,
              refusal: { kind: "write_refused" as const, error: err },
            };
          }
        },
        awaitReceipt: async () => {},
        runFlow: async (fn: () => Promise<void>) => {
          await fn();
        },
        syncReads: async () => ({ ok: true }),
        phase: "idle" as const,
        busy: false,
        error,
        syncLagged: false,
      };
    },
  },
});

const { ListingEditClient } = await import(
  "../components/marketplace/listing-edit-client.tsx"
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

async function waitFor(
  check: () => boolean,
  ms = 2_000,
  detail?: () => string,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `timed out waiting for manage page${detail ? `: ${detail()}` : ""}`,
  );
}

function listSection(): MiniElement {
  const headings = [...doc.querySelectorAll("h2")];
  const heading = headings.find((node) => node.textContent === "List for sale");
  if (heading == null) throw new Error("List for sale missing");
  const section = heading.closest("section");
  if (section == null) throw new Error("List for sale section missing");
  return section;
}

function listButton(): MiniElement {
  const buttons = [...doc.querySelectorAll("button")];
  const found = buttons.find((button) => button.textContent === "List for sale");
  if (found == null) throw new Error("List for sale button missing");
  return found;
}

function delistButton(): MiniElement {
  const buttons = [...doc.querySelectorAll("button")];
  const found = buttons.find((button) => button.textContent === "Delist");
  if (found == null) throw new Error("Delist button missing");
  return found;
}

function headingPresent(text: string): boolean {
  return [...doc.querySelectorAll("h2")].some((node) => node.textContent === text);
}

async function fillAskingPrice(id: string, value: string): Promise<void> {
  const price = doc.querySelector(`#${id}`);
  if (price == null) throw new Error(`asking price input ${id} missing`);
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  if (valueSetter == null) throw new Error("input value setter missing");
  valueSetter.call(price, value);
  (
    price as unknown as { _valueTracker?: { setValue: (value: string) => void } }
  )._valueTracker?.setValue("");
  price.dispatchEvent(new MiniEvent("input", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function pageAlertText(): string {
  return [...doc.querySelectorAll('[role="alert"]')]
    .map((node) => node.textContent)
    .join("\n");
}

describe("ListingEditClient Solana manage page", () => {
  let root: Root | null = null;
  let host: MiniElement | null = null;
  let client: QueryClient | null = null;

  after(() => {
    root?.unmount();
    client?.clear();
  });

  async function mount(startListed = false): Promise<void> {
    root?.unmount();
    client?.clear();
    listed = startListed;
    openOutcome = "refuse";
    delistOutcome = "refuse";
    doc.body.replaceChildren();
    client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { gcTime: 0 },
      },
    });
    host = doc.createElement("div");
    doc.body.appendChild(host);
    root = createRoot(host as unknown as Element);
    root.render(
      createElement(
        Providers,
        { client: client! },
        createElement(ListingEditClient, {
          tokenId: TOKEN_ID,
          chainId: SOLANA,
          passportOwner: SELLER,
        }),
      ),
    );
    await waitFor(
      () =>
        startListed
          ? headingPresent("Delist")
          : headingPresent("List for sale"),
      2_000,
      () => doc.body.textContent,
    );
  }

  it("fiat is not selectable and the feed reason is visible", async () => {
    await mount();
    const section = listSection();
    assert.match(section.textContent, new RegExp(FIAT_TOKEN_FEED_REQUIRED_REASON));
    const denomination = doc.querySelector("#asking-price-new-denomination");
    assert.ok(denomination, "denomination control missing");
    denomination!.dispatchEvent(
      new MiniEvent("pointerdown", { bubbles: true, cancelable: true }),
    );
    denomination!.click();
    await waitFor(
      () => {
        const options = [...doc.querySelectorAll('[role="option"]')];
        return options.some((opt) => opt.textContent.includes("Fiat"));
      },
      2_000,
      () => doc.body.textContent,
    );
    const fiat = [...doc.querySelectorAll('[role="option"]')].find((opt) =>
      opt.textContent.includes("Fiat"),
    );
    assert.ok(fiat, "Fiat option missing");
    assert.equal(
      fiat!.getAttribute("data-disabled") != null || fiat!.hasAttribute("aria-disabled"),
      true,
      "Fiat must not be selectable",
    );
    assert.equal(
      commercialActive(SOLANA)?.nativeFeed,
      "",
      "Solana native feed stays empty",
    );
    const assetKind = DENOMINATION_KIND.Asset;
    assert.equal(typeof assetKind, "number");
  });

  it("a refused open shows its sentence inside List for sale", async () => {
    await mount();
    await waitFor(() => {
      try {
        return listButton() != null;
      } catch {
        return false;
      }
    });
    await fillAskingPrice("asking-price-new", "1");
    listButton().click();
    await waitFor(
      () => {
        try {
          const alert = listSection().querySelector('[role="alert"]');
          return alert != null && alert.textContent.includes(OPEN_REFUSAL_COPY);
        } catch {
          return false;
        }
      },
      2_000,
      () => listSection().textContent,
    );
    const alert = listSection().querySelector('[role="alert"]');
    assert.ok(alert);
    assert.equal(alert!.textContent, OPEN_REFUSAL_COPY);
    const pageAlerts = [...doc.querySelectorAll('[role="alert"]')];
    assert.equal(pageAlerts.length, 1);
    assert.equal(pageAlerts[0], alert);
  });

  it("keeps Listed. after List for sale leaves the page", async () => {
    await mount();
    openOutcome = "ok";
    await fillAskingPrice("asking-price-new", "1");
    listButton().click();
    await waitFor(
      () => doc.body.textContent.includes("Listed.") && !headingPresent("List for sale"),
      2_000,
      () => doc.body.textContent,
    );
    assert.equal(headingPresent("List for sale"), false);
    assert.match(doc.body.textContent, /Listed\./);
  });

  it("keeps the unknown-status sentence after a landed open removes List for sale", async () => {
    await mount();
    openOutcome = "unknown-landed";
    await fillAskingPrice("asking-price-new", "1");
    listButton().click();
    await waitFor(
      () =>
        doc.body.textContent.includes(UNKNOWN_COPY) &&
        !headingPresent("List for sale"),
      2_000,
      () => doc.body.textContent,
    );
    assert.match(doc.body.textContent, /may still land/);
    const alert = doc.querySelector('[role="alert"]');
    assert.ok(alert);
    assert.equal(alert!.textContent, UNKNOWN_COPY);
  });

  it("keeps Delisted. after Delist leaves the page", async () => {
    await mount(true);
    delistOutcome = "ok";
    delistButton().click();
    await waitFor(
      () => doc.body.textContent.includes("Delisted.") && !headingPresent("Delist"),
      2_000,
      () => doc.body.textContent,
    );
    assert.equal(headingPresent("Delist"), false);
    assert.match(doc.body.textContent, /Delisted\./);
  });

  it("keeps the unknown-status sentence after a landed delist removes Delist", async () => {
    await mount(true);
    delistOutcome = "unknown-landed";
    delistButton().click();
    await waitFor(
      () =>
        doc.body.textContent.includes(UNKNOWN_COPY) && !headingPresent("Delist"),
      2_000,
      () => doc.body.textContent,
    );
    const alert = doc.querySelector('[role="alert"]');
    assert.ok(alert);
    assert.equal(alert!.textContent, UNKNOWN_COPY);
  });

  it("shows a refused delist inside Delist", async () => {
    await mount(true);
    delistOutcome = "refuse";
    delistButton().click();
    await waitFor(
      () => pageAlertText().includes(DELIST_REFUSAL_COPY),
      2_000,
      () => doc.body.textContent,
    );
    assert.equal(headingPresent("Delist"), true);
    const section = [...doc.querySelectorAll("h2")]
      .find((node) => node.textContent === "Delist")
      ?.closest("section");
    assert.ok(section);
    const alert = section!.querySelector('[role="alert"]');
    assert.ok(alert);
    assert.equal(alert!.textContent, DELIST_REFUSAL_COPY);
  });

  it("a new press replaces the previous refusal", async () => {
    await mount();
    openOutcome = "refuse";
    await fillAskingPrice("asking-price-new", "1");
    listButton().click();
    await waitFor(
      () => pageAlertText().includes(OPEN_REFUSAL_COPY),
      2_000,
      () => doc.body.textContent,
    );
    await fillAskingPrice("asking-price-new", "0");
    listButton().click();
    await waitFor(
      () => pageAlertText().includes("Enter a valid asking price."),
      2_000,
      () => doc.body.textContent,
    );
    assert.equal(pageAlertText().includes(OPEN_REFUSAL_COPY), false);
    assert.match(pageAlertText(), /Enter a valid asking price\./);
  });
});
