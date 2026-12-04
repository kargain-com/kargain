import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  bridgeConnectedNamespacesShareService,
  planStorageUpload,
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  storageServiceRow,
} from "@/lib/storage/storage-upload-plan";
import { requirePinnedDepositAddresses } from "@/lib/storage/storage-service-rows";
import { commercialActive } from "@/lib/web3/commercial-active";

describe("storage-upload-plan", () => {
  it("admits sandbox rows with pinned deposits and /v1 bases", () => {
    const prev = process.env.NEXT_PUBLIC_SOLANA_RPC_URL;
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL =
      prev && prev.length > 0 ? prev : "https://api.devnet.solana.com";
    try {
      for (const ns of [84532, 11155111, STORAGE_SOLANA_DEVNET_NAMESPACE]) {
        const stack = commercialActive(ns);
        assert.ok(stack);
        const planned = planStorageUpload(stack!);
        assert.equal(planned.ok, true, `ns ${ns}: ${JSON.stringify(planned)}`);
        if (!planned.ok) return;
        assert.equal(planned.plan.serviceId, "turbo-ario-sandbox");
        assert.match(planned.plan.uploadBase, /\/v1$/);
        assert.match(planned.plan.paymentBase, /\/v1$/);
        assert.ok(planned.plan.pinnedDepositAddress.length > 0);
        assert.equal(planned.plan.readGateways[0], "https://ar-io.dev");
      }
    } finally {
      if (prev === undefined) delete process.env.NEXT_PUBLIC_SOLANA_RPC_URL;
      else process.env.NEXT_PUBLIC_SOLANA_RPC_URL = prev;
    }
  });

  it("pins sandbox deposit addresses from ADR Context 14", () => {
    const row = storageServiceRow("turbo-ario-sandbox");
    assert.equal(
      row.pinnedDepositAddresses["base-eth"],
      "0x9B13eb5096264B12532b8C648Eba4A662b4078ce",
    );
    assert.equal(
      row.pinnedDepositAddresses.ethereum,
      "0x9B13eb5096264B12532b8C648Eba4A662b4078ce",
    );
    assert.equal(
      row.pinnedDepositAddresses.solana,
      "Bg5HnSVtgHVXEGqJYWqxWad9Vrcgva9JrKw3XFSEGvaB",
    );
  });

  it("bridge-connected namespaces share one service", () => {
    assert.equal(
      bridgeConnectedNamespacesShareService([
        84532,
        11155111,
        STORAGE_SOLANA_DEVNET_NAMESPACE,
      ]),
      true,
    );
  });

  it("requirePinnedDepositAddresses refuses a malformed EVM or SVM pin", () => {
    const good = storageServiceRow("turbo-ario-sandbox").pinnedDepositAddresses;
    assert.throws(
      () =>
        requirePinnedDepositAddresses({
          ...good,
          ethereum: "not-an-address",
        }),
      /ethereum/,
    );
    assert.throws(
      () =>
        requirePinnedDepositAddresses({
          ...good,
          solana: "short",
        }),
      /solana/,
    );
  });
});
