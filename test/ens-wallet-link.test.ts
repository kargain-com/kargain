/**
 * Mounts EnsWalletLink. A Solana address appears at once, short and once,
 * with the full value in title, and no ENS lookup. EVM with and without a
 * name keeps the previous layout.
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import { after, before, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { shortAddress } from "../lib/web3/wallet-display.ts";
import {
  installListingBuyPanelDom,
  type MiniDocument,
  type MiniElement,
} from "./listing-buy-panel-dom.ts";

const SOLANA = "65Qmw9zhpkjxJApmFngx3dxmGo2KiZ4kyJycLsWh4gU9";
const EVM = "0x1111111111111111111111111111111111111111";
const ENS_NAME = "alice.eth";

const ensLookups: Array<string | undefined> = [];
let ensName: string | null = null;
let ensLoading = false;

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
    useEnsProfile: (address: string | undefined) => {
      ensLookups.push(address);
      if (address == null) {
        return { displayName: "", avatarUrl: null, isLoading: false };
      }
      return {
        displayName: ensName ?? shortAddress(address),
        avatarUrl: null,
        isLoading: ensLoading,
      };
    },
  },
});

const doc: MiniDocument = installListingBuyPanelDom();
const { EnsWalletLink } = await import("../components/ui/ens-wallet-link.tsx");

describe("EnsWalletLink", () => {
  let root: Root;
  let host: MiniElement;

  before(() => {
    host = doc.createElement("div");
    doc.body.appendChild(host);
    root = createRoot(host as unknown as Element);
  });

  after(() => {
    root.unmount();
  });

  async function mount(address: string, ready: () => boolean): Promise<void> {
    root.render(createElement(EnsWalletLink, { address }));
    const start = Date.now();
    while (Date.now() - start < 2_000) {
      if (ready()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`link missing for ${address}: ${host.textContent}`);
  }

  it("shows a Solana address at once, short and only once, with no ENS request", async () => {
    ensLookups.length = 0;
    ensName = null;
    ensLoading = false;
    const short = shortAddress(SOLANA);
    await mount(SOLANA, () => host.querySelector("a")?.getAttribute("title") === SOLANA);
    const link = host.querySelector("a");
    assert.ok(link, "link missing");
    assert.equal(link!.textContent, short);
    assert.equal(link!.getAttribute("title"), SOLANA);
    assert.equal(
      host.textContent.split(short).length - 1,
      1,
      "short address must appear once",
    );
    assert.equal(host.textContent.includes(SOLANA), false);
    assert.deepEqual(ensLookups, [undefined]);
    assert.equal(host.querySelector(".animate-pulse"), null);
  });

  it("keeps an EVM address without a name as the short form", async () => {
    ensLookups.length = 0;
    ensName = null;
    ensLoading = false;
    const short = shortAddress(EVM);
    await mount(
      EVM,
      () =>
        host.querySelector("a")?.getAttribute("title") === EVM &&
        host.querySelector("a")?.textContent === short,
    );
    const link = host.querySelector("a");
    assert.ok(link);
    assert.equal(link!.textContent, short);
    assert.equal(link!.getAttribute("title"), EVM);
    assert.equal(host.textContent.split(short).length - 1, 1);
    assert.deepEqual(ensLookups, [EVM]);
  });

  it("keeps an EVM address with a name as name plus short line", async () => {
    ensLookups.length = 0;
    ensName = ENS_NAME;
    ensLoading = false;
    await mount(EVM, () => host.querySelector("a")?.textContent === ENS_NAME);
    const link = host.querySelector("a");
    assert.ok(link);
    assert.equal(link!.textContent, ENS_NAME);
    assert.equal(link!.getAttribute("title"), EVM);
    assert.match(host.textContent, new RegExp(shortAddress(EVM)));
    assert.deepEqual(ensLookups, [EVM]);
  });

  it("keeps an ENS name that starts with 0x", async () => {
    ensLookups.length = 0;
    ensName = "0xmaker.eth";
    ensLoading = false;
    await mount(EVM, () => host.querySelector("a")?.textContent === "0xmaker.eth");
    const link = host.querySelector("a");
    assert.ok(link);
    assert.equal(link!.textContent, "0xmaker.eth");
    assert.equal(link!.getAttribute("title"), EVM);
    assert.match(host.textContent, new RegExp(shortAddress(EVM)));
    assert.deepEqual(ensLookups, [EVM]);
  });
});
