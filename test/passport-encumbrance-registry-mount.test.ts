/**
 * Mounts PassportEncumbranceRegistry with one EVM source and one Solana source.
 * Both render through EnsWalletLink: short form, full address in title.
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import { after, before, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { shortAddress } from "../lib/web3/wallet-display.ts";
import {
  mintEvmProtocolOwner,
  mintProtocolOwner,
} from "../lib/web3/protocol-address.ts";
import {
  commercialActive,
  commercialSvmNamespaceIds,
} from "../lib/web3/commercial-active.ts";
import {
  installListingBuyPanelDom,
  type MiniDocument,
  type MiniElement,
} from "./listing-buy-panel-dom.ts";

const SOLANA_NS = commercialSvmNamespaceIds()[0]!;
const EVM_SOURCE = "0x2222222222222222222222222222222222222222";
const stack = commercialActive(SOLANA_NS);
if (stack == null || stack.vm !== "svm") {
  throw new Error("Solana commercial stack missing");
}
const SVM_SOURCE = stack.fixedPriceConsignment!;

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
      displayName: address == null ? "" : shortAddress(address),
      avatarUrl: null,
      isLoading: false,
    }),
  },
});

const doc: MiniDocument = installListingBuyPanelDom();
const { PassportEncumbranceRegistry } = await import(
  "../components/passport/passport-encumbrance-registry.tsx"
);

describe("PassportEncumbranceRegistry address links", () => {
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

  it("renders one EVM and one Solana source as short linked addresses", async () => {
    root.render(
      createElement(PassportEncumbranceRegistry, {
        chainId: SOLANA_NS,
        registry: {
          status: "known",
          value: [
            mintEvmProtocolOwner(EVM_SOURCE)!,
            mintProtocolOwner(SOLANA_NS, SVM_SOURCE)!,
          ],
        },
      }),
    );
    const start = Date.now();
    while (Date.now() - start < 2_000 && host.querySelectorAll("a").length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const links = [...host.querySelectorAll("a")];
    assert.equal(links.length, 2);
    const evmLink = links.find((link) => link.getAttribute("title") === EVM_SOURCE);
    const svmLink = links.find((link) => link.getAttribute("title") === SVM_SOURCE);
    assert.ok(evmLink, "EVM source link missing");
    assert.ok(svmLink, "Solana source link missing");
    assert.equal(evmLink!.textContent, shortAddress(EVM_SOURCE));
    assert.equal(svmLink!.textContent, shortAddress(SVM_SOURCE));
    assert.equal(host.textContent.includes(SVM_SOURCE), false);
    assert.match(
      svmLink!.getAttribute("href") ?? "",
      /\?cluster=devnet$/,
    );
  });
});
