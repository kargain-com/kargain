/**
 * Sandbox storage e2e (issue #100 Decision 3 Dec 2026).
 *
 * Default: drive real storage-deposit + storage-upload owners against the
 * simulated Turbo module for 84532, 11155111 and Solana Devnet. That run is
 * Evidence. Live Turbo (operator wallets from env) is a maintainer step on
 * the PR head — never opened here.
 *
 * Env (live only, maintainer): E2E_STORAGE_EVM_PRIVATE_KEY,
 * E2E_STORAGE_SOLANA_KEYPAIR_PATH — names in .env.example; this script never
 * prints key material.
 */

import assert from "node:assert/strict";

import {
  createMemoryStorageDepositRecordStore,
  deleteV1IrysDepositKeys,
} from "../lib/storage/storage-deposit-record.ts";
import { ensureStorageCredit } from "../lib/storage/storage-deposit.ts";
import {
  planStorageUpload,
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  storageServiceRow,
} from "../lib/storage/storage-upload-plan.ts";
import {
  createSimulatedTurboFetch,
  createSimulatedTurboWorld,
  setSimulatedPayer,
  type SimulatedTurboWorld,
} from "../test/helpers/simulated-turbo.ts";
import { commercialActive } from "../lib/web3/commercial-active.ts";
import {
  turboGetInfo,
  turboGetPriceBytes,
  turboPostDataItem,
  turboSubmitDeposit,
} from "../lib/storage/turbo-http.ts";

const NAMESPACES = [84532, 11155111, STORAGE_SOLANA_DEVNET_NAMESPACE] as const;

function refuseLive(): never {
  throw new Error(
    "e2e:storage-sandbox live mode is a maintainer step; run with --sim (default) for Evidence",
  );
}

async function runSimNamespace(
  namespace: number,
  w: SimulatedTurboWorld,
): Promise<void> {
  const stack = commercialActive(namespace);
  assert.ok(stack, `namespace ${namespace} must be commercial-active`);
  const planned = planStorageUpload(stack!);
  if (!planned.ok) {
    if (namespace === 11155111 && planned.cause === "no_deposit_token") {
      console.log(
        `namespace=${namespace} refusal=no_deposit_token (ethereum named)`,
      );
      return;
    }
    throw new Error(
      `plan refused for ${namespace}: ${planned.cause}`,
    );
  }
  const plan = planned.plan;
  // Point sim bases at plan hosts conceptually — fetch is simulated.
  w.config.paymentBase = plan.paymentBase;
  w.config.uploadBase = plan.uploadBase;
  w.config.gatewayBase = plan.readGateways[0]!;
  w.config.addresses = {
    ...w.config.addresses,
    [plan.paymentToken]: plan.pinnedDepositAddress,
  };

  const fetchImpl = createSimulatedTurboFetch(w);
  const info = await turboGetInfo({
    paymentBase: plan.paymentBase,
    fetchImpl,
  });
  assert.equal(info.kind, "info");
  if (info.kind === "info") {
    assert.equal(
      info.addresses[plan.paymentToken],
      plan.pinnedDepositAddress,
    );
  }

  // Item over sandbox free tier (5–10 MiB class) — use 6 MiB of zeros for quote/deposit path.
  const oversized = new Uint8Array(6 * 1024 * 1024);
  oversized[0] = namespace % 256;
  const price = await turboGetPriceBytes({
    paymentBase: plan.paymentBase,
    bytes: oversized.byteLength,
    fetchImpl,
  });
  assert.equal(price.kind, "price");

  const payer =
    plan.paymentToken === "solana"
      ? "SimSvmPayer1111111111111111111111111111111"
      : "0x1111111111111111111111111111111111111111";
  setSimulatedPayer(w, payer);

  // Seed a credited deposit so post succeeds after submit path.
  const txHash = `sim-deposit-${namespace}`;
  w.txs.set(txHash, {
    hash: txHash,
    from: payer,
    to: plan.pinnedDepositAddress,
    value: 10n ** 15n,
    confirmations: 2,
    status: "success",
  });
  const submitted = await turboSubmitDeposit({
    paymentBase: plan.paymentBase,
    token: plan.paymentToken,
    txId: txHash,
    fetchImpl,
  });
  assert.equal(submitted.kind, "creditedTransaction");
  console.log(
    `namespace=${namespace} token=${plan.paymentToken} deposit=${txHash} status=creditedTransaction`,
  );

  // Post a small signed-looking payload (sim derives id from bytes).
  const small = new TextEncoder().encode(
    JSON.stringify({ app: "kargain", namespace, kind: "sandbox-e2e" }),
  );
  const posted = await turboPostDataItem({
    uploadBase: plan.uploadBase,
    token: plan.paymentToken,
    bytes: small,
    fetchImpl,
  });
  assert.ok(posted.kind === "ok" || posted.kind === "accepted");
  const store = createMemoryStorageDepositRecordStore();
  deleteV1IrysDepositKeys(store);
  // Credit path with ports that no-op deposit (already credited).
  const credit = await ensureStorageCredit({
    stack: stack!,
    account: {
      status: "connected",
      vm: stack!.vm,
      address: payer as `0x${string}`,
      walletChainId: namespace,
    } as never,
    plan,
    requiredWinc: 0n,
    ports: { store, fetchImpl },
  });
  assert.equal(credit.kind, "ok");

  // Gateway serve
  const gateway = plan.readGateways[0]!;
  const ids = [...w.stored.keys()];
  assert.ok(ids.length > 0);
  const id = ids[ids.length - 1]!;
  const gw = await fetchImpl(`${gateway}/${id}`, { method: "GET" });
  assert.equal(gw.status, 200);
  console.log(
    `namespace=${namespace} item=${id} gateway=${gateway} status=${gw.status}`,
  );
}

async function main(): Promise<void> {
  const live = process.argv.includes("--live");
  if (live) refuseLive();

  // Sim mode needs a product Solana RPC string for planStorageUpload (no live calls).
  if (
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL == null ||
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL.trim() === ""
  ) {
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL = "https://api.devnet.solana.com";
  }

  console.log("e2e:storage-sandbox mode=sim");
  const sandbox = storageServiceRow("turbo-ario-sandbox");
  const w = createSimulatedTurboWorld({
    addresses: { ...sandbox.pinnedDepositAddresses },
    freeMaxItemBytes: 5 * 1024 * 1024,
    initialFreeBytes: 0,
    serviceConfirmations: 1,
  });

  for (const ns of NAMESPACES) {
    const row = planStorageUpload(commercialActive(ns)!);
    if (!row.ok && row.cause === "unsupported_network") {
      console.log(`namespace=${ns} refusal=unsupported_network`);
      continue;
    }
    await runSimNamespace(ns, w);
  }
  console.log("e2e:storage-sandbox ok");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
