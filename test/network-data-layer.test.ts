/**
 * S8-1 / S9-B network-class data owners — explorer, icon, native unit, FX/storage.
 * Proved against live EVM stacks + live Solana row + tests-only SVM fixture.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  COMMERCIAL_ACTIVE,
  COMMERCIAL_VMS,
  nativeUnitOf,
  requireCommercialActive,
} from "../lib/web3/commercial-active.ts";
import {
  FX_RATE_CHAIN_ID,
  fxRateChainIdFor,
  STORAGE_ENV_CHAIN_ID,
  storageEnvChainIdFor,
} from "../lib/web3/chain-context.ts";
import { networkIconUrl } from "../lib/web3/chain-icon-url.ts";
import {
  explorerAddressUrl,
  explorerTxUrl,
} from "../lib/web3/network-explorer.ts";
import {
  FIXTURE_SVM_ICON_URL,
  FIXTURE_SVM_STACK,
} from "./fixtures/commercial-svm-stack.ts";
import { mintWalletStandardChain } from "../lib/web3/wallet-standard-chain.ts";

describe("network data layer (S8-1)", () => {
  it("COMMERCIAL_VMS enumerates both discriminants", () => {
    assert.deepEqual([...COMMERCIAL_VMS], ["evm", "svm"]);
  });

  it("live EVM stacks carry explorer bases — no invent at call site", () => {
    const hub = requireCommercialActive(84532);
    const eth = requireCommercialActive(11155111);
    assert.equal(hub.explorerBaseUrl, "https://sepolia.basescan.org");
    assert.equal(eth.explorerBaseUrl, "https://sepolia.etherscan.io");
    assert.ok(
      explorerAddressUrl(hub, "0x0000000000000000000000000000000000000001").startsWith(
        "https://sepolia.basescan.org/address/",
      ),
    );
    assert.equal(
      explorerTxUrl(eth, "0xabc"),
      "https://sepolia.etherscan.io/tx/0xabc",
    );
  });

  it("explorer links on the three live networks and a Solana mainnet fixture", () => {
    const hub = requireCommercialActive(84532);
    const eth = requireCommercialActive(11155111);
    const sol = requireCommercialActive(2_000_040_168);
    const addr = "0x0000000000000000000000000000000000000001";
    assert.equal(
      explorerAddressUrl(hub, addr),
      `https://sepolia.basescan.org/address/${addr}`,
    );
    assert.equal(explorerTxUrl(eth, "0xabc"), "https://sepolia.etherscan.io/tx/0xabc");
    assert.equal(sol.vm, "svm");
    const svmAddr = sol.vm === "svm" ? sol.karPassport : "";
    assert.equal(
      explorerAddressUrl(sol, svmAddr),
      `https://explorer.solana.com/address/${svmAddr}?cluster=devnet`,
    );
    assert.equal(
      explorerTxUrl(sol, "5SigLive"),
      "https://explorer.solana.com/tx/5SigLive?cluster=devnet",
    );
    const mainnet = {
      ...FIXTURE_SVM_STACK,
      walletStandardChain: mintWalletStandardChain("solana:mainnet"),
    };
    assert.equal(
      explorerAddressUrl(mainnet, FIXTURE_SVM_STACK.karPassport),
      `https://explorer.solana.com/address/${FIXTURE_SVM_STACK.karPassport}`,
    );
    assert.equal(
      explorerTxUrl(mainnet, "5SigMain"),
      "https://explorer.solana.com/tx/5SigMain",
    );
  });

  it("fixture SVM explorer + native unit answer from the stack", () => {
    assert.equal(FIXTURE_SVM_STACK.vm, "svm");
    assert.deepEqual(nativeUnitOf(FIXTURE_SVM_STACK), {
      symbol: "SOL",
      decimals: 9,
    });
    assert.equal(
      explorerTxUrl(FIXTURE_SVM_STACK, "5SigExample"),
      "https://explorer.solana.com/tx/5SigExample?cluster=devnet",
    );
  });

  it("product icon map has Base; Eth Sepolia and fixture SVM have none", () => {
    const hub = requireCommercialActive(84532);
    const eth = requireCommercialActive(11155111);
    assert.ok(networkIconUrl(hub)?.includes("/base/"));
    assert.equal(networkIconUrl(eth), undefined);
    assert.equal(networkIconUrl(FIXTURE_SVM_STACK), undefined);
    // Fixture icon constant is tests-only — not registered in product map.
    assert.ok(FIXTURE_SVM_ICON_URL.includes("solana"));
  });

  it("FX and storage pins refuse non-EVM by name", () => {
    assert.equal(
      fxRateChainIdFor(requireCommercialActive(FX_RATE_CHAIN_ID)),
      84532,
    );
    assert.equal(
      storageEnvChainIdFor(requireCommercialActive(STORAGE_ENV_CHAIN_ID)),
      84532,
    );
    assert.throws(
      () => fxRateChainIdFor(FIXTURE_SVM_STACK),
      /has no FX env pin \(vm=svm\)/,
    );
    assert.throws(
      () => storageEnvChainIdFor(FIXTURE_SVM_STACK),
      /has no storage env pin \(vm=svm\)/,
    );
  });

  it("live registry now includes both EVM and SVM rows", () => {
    const vms = new Set(Object.values(COMMERCIAL_ACTIVE).map((stack) => stack.vm));
    assert.deepEqual(vms, new Set(["evm", "svm"]));
    for (const stack of Object.values(COMMERCIAL_ACTIVE)) {
      assert.ok(stack.explorerBaseUrl.length > 0);
    }
  });
});
