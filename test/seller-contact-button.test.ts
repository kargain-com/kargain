/**
 * Mounts SellerContactButton. An unreachable seller is named for every
 * viewer; the viewer's session refusal stays for a seller who can be reached.
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import { after, describe, it } from "node:test";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { DISCONNECTED_ACCOUNT } from "../lib/web3/active-account.ts";
import { mintKargainNamespace } from "../lib/web3/kargain-namespace.ts";
import * as activeAccountHook from "../hooks/use-active-account.ts";
import {
  installListingBuyPanelDom,
  type MiniDocument,
  type MiniElement,
} from "./listing-buy-panel-dom.ts";

const SOLANA_SELLER = "65Qmw9zhpkjxJApmFngx3dxmGo2KiZ4kyJycLsWh4gU9";
const HEX_SELLER = "0x2222222222222222222222222222222222222222";
const EVM_VIEWER = "0x1111111111111111111111111111111111111111";
const SVM_VIEWER = "D87okZNVcTr7AAb9mnH6mBTwS9HRryhaq7XNLzUwxKCb";

const unreachableSeller = "This seller cannot receive messages.";
const unreachableOwner = "This owner cannot receive messages.";
const connect = "Connect a wallet to continue.";
const svmSession = "Private messages need an Ethereum wallet.";

let account:
  | typeof DISCONNECTED_ACCOUNT
  | {
      status: "connected";
      vm: "evm";
      address: `0x${string}`;
      namespace: ReturnType<typeof mintKargainNamespace>;
      chainId: number;
    }
  | { status: "connected"; vm: "svm"; address: string } = DISCONNECTED_ACCOUNT;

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
      account,
      address: account.status === "connected" ? account.address : null,
      isConnected: account.status === "connected",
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

mock.module("@/hooks/use-messaging-session", {
  exports: {
    useMessagingSession: () => ({
      snapshot: { state: "disconnected" },
      dispatch() {},
      session: null,
      client: null,
    }),
  },
});

mock.module("@/hooks/use-nostr-profile", {
  exports: {
    useNostrProfile: () => ({
      profile: null,
      loading: false,
      error: false,
      refetch() {},
    }),
  },
});

mock.module("@/hooks/use-peer-messaging-reachability", {
  exports: {
    usePeerMessagingReachability: () => ({
      reachable: true,
      reason: null,
      message: null,
      isLoading: false,
    }),
  },
});

mock.module("@/components/wallet-login-button", {
  exports: {
    WalletLoginButton: () => createElement("button", { type: "button" }, "Connect wallet"),
  },
});

const doc: MiniDocument = installListingBuyPanelDom();

const { SellerContactButton } = await import(
  "../components/marketplace/seller-contact-button.tsx"
);

describe("seller contact button", () => {
  let root: Root | null = null;
  let host: MiniElement | null = null;

  after(() => {
    root?.unmount();
  });

  function mount(peerAddress: string, listingTokenId?: string | null) {
    root?.unmount();
    doc.body.replaceChildren();
    host = doc.createElement("div");
    doc.body.appendChild(host);
    root = createRoot(host as unknown as HTMLElement);
    root.render(
      createElement(SellerContactButton, {
        peerAddress,
        label: listingTokenId ? "Message seller" : "Message owner",
        listingTokenId: listingTokenId ?? null,
      }),
    );
  }

  async function shown(): Promise<string> {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return doc.body.textContent;
  }

  it("names an unreachable owner for a guest, an Ethereum wallet, and a Solana wallet", async () => {
    account = DISCONNECTED_ACCOUNT;
    mount(SOLANA_SELLER);
    assert.match(await shown(), new RegExp(unreachableOwner));
    assert.doesNotMatch(doc.body.textContent, /Connect a wallet/);
    assert.doesNotMatch(doc.body.textContent, /seller/);

    account = {
      status: "connected",
      vm: "evm",
      address: EVM_VIEWER,
      namespace: mintKargainNamespace(84532),
      chainId: 84532,
    };
    mount(SOLANA_SELLER);
    assert.match(await shown(), new RegExp(unreachableOwner));
    assert.doesNotMatch(doc.body.textContent, /Ethereum wallet/);

    account = { status: "connected", vm: "svm", address: SVM_VIEWER };
    mount(SOLANA_SELLER);
    assert.match(await shown(), new RegExp(unreachableOwner));
    assert.doesNotMatch(doc.body.textContent, /Ethereum wallet/);
  });

  it("names an unreachable seller while a lot is open", async () => {
    account = DISCONNECTED_ACCOUNT;
    mount(SOLANA_SELLER, "1");
    assert.match(await shown(), new RegExp(unreachableSeller));
    assert.doesNotMatch(doc.body.textContent, new RegExp(unreachableOwner));
  });

  it("keeps the viewer's session refusal for a seller who can be reached", async () => {
    account = DISCONNECTED_ACCOUNT;
    mount(HEX_SELLER);
    const guest = await shown();
    assert.match(guest, new RegExp(connect));
    assert.doesNotMatch(guest, new RegExp(unreachableOwner));

    account = { status: "connected", vm: "svm", address: SVM_VIEWER };
    mount(HEX_SELLER);
    const svm = await shown();
    assert.match(svm, new RegExp(svmSession));
    assert.doesNotMatch(svm, new RegExp(unreachableOwner));
  });
});
