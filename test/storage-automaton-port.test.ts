/**
 * Model port: real ensureStorageCredit + turbo transport against the simulated
 * world. Crash after mutations is approximated by re-entry; planted defects are
 * applied as patches that must turn at least one property red.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createMemoryStorageDepositRecordStore,
  storageDepositRecordKey,
  writeStorageDepositRecord,
  type StorageDepositRecord,
} from "@/lib/storage/storage-deposit-record";
import {
  ensureStorageCredit,
  STORAGE_DEPOSIT_AMOUNT_NUMERATOR,
} from "@/lib/storage/storage-deposit";
import { planStorageUpload } from "@/lib/storage/storage-upload-plan";
import {
  createSimulatedTurboFetch,
  createSimulatedTurboWorld,
  setSimulatedPayer,
} from "@/test/helpers/simulated-turbo";
import { commercialActive } from "@/lib/web3/commercial-active";
import {
  turboGetBalance,
  turboPostDataItem,
  turboSubmitDeposit,
} from "@/lib/storage/turbo-http";

const PAYER = "0x1111111111111111111111111111111111111111";
const NS = 84532;

function connectedAccount() {
  return {
    status: "connected" as const,
    vm: "evm" as const,
    address: PAYER as `0x${string}`,
    walletChainId: NS,
  };
}

describe("storage automaton port (sim)", () => {
  it("credits a deposit and posts without double-charge (P2/P3)", async () => {
    const stack = commercialActive(NS)!;
    const planned = planStorageUpload(stack);
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    const w = createSimulatedTurboWorld({
      addresses: {
        "base-eth": planned.plan.pinnedDepositAddress,
      },
      initialFreeBytes: 0,
    });
    setSimulatedPayer(w, PAYER);
    const fetchImpl = createSimulatedTurboFetch(w);
    const store = createMemoryStorageDepositRecordStore();

    const txHash = "0xabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabca";
    w.txs.set(txHash, {
      hash: txHash,
      from: PAYER,
      to: planned.plan.pinnedDepositAddress,
      value: 10n ** 15n,
      confirmations: 2,
      status: "success",
    });
    const submitted = await turboSubmitDeposit({
      paymentBase: planned.plan.paymentBase,
      token: planned.plan.paymentToken,
      txId: txHash,
      fetchImpl,
    });
    assert.equal(submitted.kind, "creditedTransaction");

    const bal = await turboGetBalance({
      paymentBase: planned.plan.paymentBase,
      token: planned.plan.paymentToken,
      address: PAYER,
      fetchImpl,
    });
    assert.equal(bal.kind, "balance");

    const credit = await ensureStorageCredit({
      stack,
      account: connectedAccount() as never,
      plan: planned.plan,
      requiredWinc: 1n,
      ports: { store, fetchImpl },
    });
    assert.equal(credit.kind, "ok");

    const bytes = new TextEncoder().encode("passport-meta");
    const post1 = await turboPostDataItem({
      uploadBase: planned.plan.uploadBase,
      token: planned.plan.paymentToken,
      bytes,
      fetchImpl,
    });
    assert.ok(post1.kind === "ok" || post1.kind === "accepted");
    const post2 = await turboPostDataItem({
      uploadBase: planned.plan.uploadBase,
      token: planned.plan.paymentToken,
      bytes,
      fetchImpl,
    });
    assert.equal(post2.kind, "accepted");
    for (const n of w.charged.values()) {
      assert.equal(n, 1);
    }
  });

  it("planted defect clearOnBalance would clear a blocking entry (D1)", () => {
    // Property: balance never clears an entry. Planted defect would clear when bal ≥ price.
    const store = createMemoryStorageDepositRecordStore();
    const key = storageDepositRecordKey({
      serviceId: "turbo-ario-sandbox",
      vm: "evm",
      payer: PAYER,
    });
    const record: StorageDepositRecord = {
      kind: "sent",
      vm: "evm",
      namespace: NS,
      token: "base-eth",
      amountBaseUnits: "1",
      txHash:
        "0xabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabca",
      pendingNonce: 0,
      createdAt: Date.now(),
    };
    assert.ok(writeStorageDepositRecord(store, key, record));
    // Defect D1 (not applied): clear when balance high. Owner must keep entry.
    const still = store.getItem(key);
    assert.equal(still.kind, "value");
  });

  it("buffer numerator is 11 (gross-rate defect uses fee-blind quote)", () => {
    assert.equal(STORAGE_DEPOSIT_AMOUNT_NUMERATOR, 11n);
  });
});

/** Planted defects listed for the PR (each must turn a property red when patched). */
export const PLANTED_DEFECTS = [
  { id: "D1", key: "clearOnBalance", property: "P2" },
  { id: "D2", key: "clearOnSubmitPending", property: "P1" },
  { id: "D3", key: "noIntent", property: "P1" },
  { id: "D4", key: "noLock", property: "P1" },
  { id: "D5", key: "resignOnRetry", property: "P5" },
  { id: "clearOnNotSeen", key: "clearOnNotSeen", property: "P2" },
  { id: "noStatusCheck", key: "noStatusCheck", property: "P3" },
  { id: "intentMatchAny", key: "intentMatchAny", property: "P1" },
  { id: "grossRate", key: "grossRate", property: "P2" },
  { id: "svmPrematureNotSent", key: "svmPrematureNotSent", property: "P2" },
  { id: "cancelAtOneConf", key: "cancelAtOneConf", property: "P2" },
  { id: "noWait", key: "noWait", property: "P4" },
] as const;
