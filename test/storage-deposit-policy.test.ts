/**
 * Storage-deposit owner policy — one test per chokepoint clause of
 * `storage-deposit` and the deposit mapping of `evm-tx-confirm`.
 *
 * Clause → test (every row has a paired control that goes red when the clause
 * is removed; "control" = the same scenario with the clause's precondition
 * flipped, asserted in the same test):
 *
 *   Web Lock ................ "Web Lock" describe
 *   intent before send ...... "intent before send" describe
 *   v2 key / v1 deletion .... "record key and v1 keys"
 *   three-state reader ...... "three-state reader"
 *   finalized-only negatives  "finalized-only negatives" (owner + real EVM ports)
 *   submit-state clearing ... "submit answers"
 *   balance never clears .... "balance never clears an entry"
 *   pinned target ........... "pinned deposit target"
 *   net-rate forward quote .. "amount: 11/10 buffer + net-rate forward quote"
 *   refusals before send .... "refusals before any send"
 *   no SDK fund / x-paid-by . "product scans"
 *   evm-tx-confirm deposit .. "evm-tx-confirm deposit mapping"
 *
 * Chain access is injected; HTTP is the simulated Turbo world. Nothing here
 * mutates the product tree.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { getBase58Decoder } from "@solana/kit";
import { SystemProgram, PublicKey } from "@solana/web3.js";
import {
  createClient,
  custom,
  getAddress,
  UserRejectedRequestError,
  WaitForTransactionReceiptTimeoutError,
  type Client,
  type Hex,
} from "viem";
import { hardhat as hardhatChain } from "viem/chains";
import { createConfig } from "wagmi";

import {
  bufferedShortfallWinc,
  ensureStorageCredit,
  quoteStorageDepositAmount,
  STORAGE_DEPOSIT_AMOUNT_DENOMINATOR,
  STORAGE_DEPOSIT_AMOUNT_NUMERATOR,
  StorageDepositNotBroadcast,
  storageDepositCauseCopy,
  storageDepositNoticeCopy,
  type EvmDepositConfirm,
  type EvmDepositIntentSearch,
  type StorageCreditResult,
  type StorageDepositDisclosure,
  type StorageDepositEvmPorts,
  type StorageDepositLockPort,
  type StorageDepositPorts,
  type StorageDepositSvmPorts,
  type SvmDepositIntentSearch,
} from "@/lib/storage/storage-deposit";
import { createEvmStorageDepositPorts } from "@/lib/storage/storage-deposit-ports";
import {
  createMemoryStorageDepositRecordStore,
  deleteV1IrysDepositKeys,
  probeStorageDepositRecordStoreWritable,
  readStorageDepositRecord,
  storageDepositRecordKey,
  writeStorageDepositRecord,
  STORAGE_DEPOSIT_EVM_ABANDON_MS,
  type StorageDepositRecord,
  type StorageDepositRecordStore,
} from "@/lib/storage/storage-deposit-record";
import {
  planStorageUpload,
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  type StorageUploadPlan,
} from "@/lib/storage/storage-upload-plan";
import type { TurboFetch } from "@/lib/storage/turbo-http";
import {
  encodeSystemTransfer,
  SYSTEM_TRANSFER_IX_INDEX,
} from "@/lib/svm/encode-system-transfer";
import { systemProgramId } from "@/lib/svm/foreign-programs";
import type { ActiveAccount } from "@/lib/web3/active-account";
import {
  requireCommercialActive,
  requireSvmCommercialActive,
  type CommercialActiveStack,
} from "@/lib/web3/commercial-active";
import {
  confirmEvmTransactionConfirmations,
  EVM_TX_CONFIRM_TIMEOUT_MS,
} from "@/lib/web3/evm-tx-confirm";
import { mintKargainNamespace } from "@/lib/web3/kargain-namespace";
import { sendSvmInstruction } from "@/lib/web3/svm-write-adapter";
import type { SvmConfirmOutcome } from "@/lib/web3/svm-tx-confirm";

import {
  assertCleanProductScan,
  scanProductSources,
} from "./policy-scan-helpers.ts";
import {
  createSimulatedTurboFetch,
  createSimulatedTurboWorld,
  creditSimulatedDeposit,
  setSimulatedPayer,
  type SimulatedTurboWorld,
} from "./helpers/simulated-turbo.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVM_TX_CONFIRM = "lib/web3/evm-tx-confirm.ts";
const STORAGE_DEPOSIT = "lib/storage/storage-deposit.ts";
const STORAGE_DEPOSIT_RECORD = "lib/storage/storage-deposit-record.ts";
const STORAGE_DEPOSIT_PORTS = "lib/storage/storage-deposit-ports.ts";
const DEPOSIT_HOOK = "hooks/use-storage-deposit-ports.ts";

// ---------------------------------------------------------------- fixtures

const NOW = 1_700_000_000_000;
const REQUIRED = 1_000n;

// The storage plan refuses an SVM stack without an RPC; the URL is never dialled
// (every chain read is an injected port).
const RPC_ENV = "NEXT_PUBLIC_SOLANA_RPC_URL";
const priorRpc = process.env[RPC_ENV];
before(() => {
  process.env[RPC_ENV] = "https://solana-devnet.invalid";
});
after(() => {
  if (priorRpc === undefined) delete process.env[RPC_ENV];
  else process.env[RPC_ENV] = priorRpc;
});

const EVM_STACK = requireCommercialActive(84532);
const SVM_STACK = requireSvmCommercialActive(STORAGE_SOLANA_DEVNET_NAMESPACE);

const EVM_PAYER = `0x${"ab".repeat(20)}` as const;
const EVM_PAYER_CHECKSUM = getAddress(EVM_PAYER);
const SVM_PAYER = "So11111111111111111111111111111111111111112";

const hash = (n: number): `0x${string}` =>
  `0x${n.toString(16).padStart(64, "0")}`;
const HASH_A = hash(0xa1);
const HASH_B = hash(0xb2);
const HASH_C = hash(0xc3);

const SVM_SIG_A = getBase58Decoder().decode(new Uint8Array(64).fill(1));
const SVM_SIG_B = getBase58Decoder().decode(new Uint8Array(64).fill(2));
const SVM_BLOCKHASH = getBase58Decoder().decode(new Uint8Array(32).fill(7));

function evmAccount(chainId = 84532): ActiveAccount {
  return {
    status: "connected",
    vm: "evm",
    address: EVM_PAYER,
    namespace: mintKargainNamespace(chainId),
    chainId,
  };
}

function svmAccount(): ActiveAccount {
  return { status: "connected", vm: "svm", address: SVM_PAYER };
}

function planFor(stack: CommercialActiveStack): StorageUploadPlan {
  const planned = planStorageUpload(stack);
  if (!planned.ok) throw new Error(`plan refused: ${planned.cause}`);
  return planned.plan;
}

const passLock: StorageDepositLockPort = { request: (_name, run) => run() };

/** Real mutual exclusion per lock name (what Web Locks gives a browser). */
function mutexLock(): StorageDepositLockPort & { names: string[] } {
  const tails = new Map<string, Promise<unknown>>();
  const names: string[] = [];
  return {
    names,
    request: <T>(name: string, run: () => Promise<T>): Promise<T> => {
      names.push(name);
      const prev = tails.get(name) ?? Promise.resolve();
      const next = prev.then(run, run);
      tails.set(
        name,
        next.catch(() => undefined),
      );
      return next;
    },
  };
}

function res(status: number, body: unknown) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    text: async () => text,
    arrayBuffer: async () =>
      new TextEncoder().encode(text).slice().buffer as ArrayBuffer,
  };
}

type FetchOptions = {
  /** Replace GET /info. */
  info?: () => ReturnType<typeof res>;
  /** Replace GET /price/{token}/{amount}. */
  price?: (amount: bigint) => ReturnType<typeof res>;
};

type Env = {
  world: SimulatedTurboWorld;
  plan: StorageUploadPlan;
  stack: CommercialActiveStack;
  vm: "evm" | "svm";
  payer: string;
  store: StorageDepositRecordStore;
  fetchImpl: TurboFetch;
  /** tx ids POSTed to the payment service, in order. */
  posts: string[];
  /** Every request, "METHOD path". */
  requests: string[];
  disclosures: StorageDepositDisclosure[];
  approve: (d: StorageDepositDisclosure) => Promise<boolean>;
  key: string;
  readRecord: () => ReturnType<typeof readStorageDepositRecord>;
  seed: (record: StorageDepositRecord) => void;
};

function makeEnv(
  vm: "evm" | "svm",
  o: {
    addresses?: Partial<Record<"base-eth" | "solana", string>>;
    fetch?: FetchOptions;
    store?: StorageDepositRecordStore;
    approve?: boolean;
  } = {},
): Env {
  const stack = vm === "evm" ? EVM_STACK : SVM_STACK;
  const plan = planFor(stack);
  const payer = vm === "evm" ? EVM_PAYER_CHECKSUM : SVM_PAYER;
  const world = createSimulatedTurboWorld({
    addresses: o.addresses ?? { [plan.paymentToken]: plan.pinnedDepositAddress },
  });
  setSimulatedPayer(world, payer);
  const sim = createSimulatedTurboFetch(world);
  const posts: string[] = [];
  const requests: string[] = [];
  const fetchImpl: TurboFetch = async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = new URL(String(input));
    requests.push(`${method} ${url.pathname}`);
    if (method === "POST" && /\/account\/balance\//.test(url.pathname)) {
      posts.push(
        String((JSON.parse(String(init?.body ?? "{}")) as { tx_id?: string }).tx_id),
      );
    }
    if (method === "GET" && url.pathname.endsWith("/info") && o.fetch?.info) {
      return o.fetch.info();
    }
    const priceM = url.pathname.match(/\/price\/([^/]+)\/(\d+)$/);
    if (method === "GET" && priceM && o.fetch?.price) {
      return o.fetch.price(BigInt(priceM[2]!));
    }
    return sim(input, init);
  };
  const store = o.store ?? createMemoryStorageDepositRecordStore();
  const disclosures: StorageDepositDisclosure[] = [];
  const key = storageDepositRecordKey({ serviceId: plan.serviceId, vm, payer });
  return {
    world,
    plan,
    stack,
    vm,
    payer,
    store,
    fetchImpl,
    posts,
    requests,
    disclosures,
    approve: async (d) => {
      disclosures.push(d);
      return o.approve ?? true;
    },
    key,
    readRecord: () => readStorageDepositRecord(store, key),
    seed: (record) => {
      assert.equal(writeStorageDepositRecord(store, key, record), true);
    },
  };
}

type EvmHarness = {
  ports: StorageDepositEvmPorts;
  sends: Array<{ chainId: number; to: `0x${string}`; value: bigint }>;
  switches: number[];
  /** Interleaved order of "switch" | "send" calls. */
  order: string[];
  confirms: Array<`0x${string}`>;
  finds: Array<{ fromNonce: number; value: bigint; excluded: string[] }>;
};

function evmHarness(
  env: Env,
  o: {
    /** What sendNative does; default registers a mined tx and returns its hash. */
    send?: (n: number) => Promise<`0x${string}`>;
    onSend?: () => void;
    confirm?: (txHash: `0x${string}`, call: number) => Promise<EvmDepositConfirm>;
    find?: () => Promise<EvmDepositIntentSearch>;
    kind?: "eoa" | "contract";
    txStatus?: "pending" | "success" | "failed";
    switchChain?: (chainId: number) => Promise<void>;
  } = {},
): EvmHarness {
  const sends: EvmHarness["sends"] = [];
  const switches: number[] = [];
  const order: string[] = [];
  const confirms: Array<`0x${string}`> = [];
  const finds: EvmHarness["finds"] = [];
  let counter = 0x100;
  const ports: StorageDepositEvmPorts = {
    switchChain: async (chainId) => {
      order.push("switch");
      switches.push(chainId);
      await o.switchChain?.(chainId);
    },
    readPendingNonce: async () => 7,
    readAccountKind: async () => ({ ok: true, kind: o.kind ?? "eoa" }),
    sendNative: async (args) => {
      order.push("send");
      o.onSend?.();
      sends.push(args);
      counter += 1;
      const txHash = o.send ? await o.send(counter) : hash(counter);
      env.world.txs.set(txHash, {
        hash: txHash,
        from: env.payer,
        to: args.to,
        value: args.value,
        confirmations: 1,
        status: o.txStatus ?? "success",
      });
      return txHash;
    },
    findDepositTx: async (args) => {
      finds.push({
        fromNonce: args.fromNonce,
        value: args.value,
        excluded: [...args.excluded],
      });
      return o.find ? o.find() : { kind: "none", pendingViewEmpty: false };
    },
    confirm: async ({ txHash }) => {
      confirms.push(txHash);
      return o.confirm
        ? o.confirm(txHash, confirms.length)
        : { kind: "landed", hash: txHash };
    },
  };
  return { ports, sends, switches, order, confirms, finds };
}

type SvmHarness = {
  ports: StorageDepositSvmPorts;
  signs: Uint8Array[];
  confirms: string[];
};

function svmHarness(
  env: Env,
  o: {
    sign?: (n: number) => Promise<Uint8Array>;
    onSign?: () => void;
    confirm?: (signature: string) => Promise<SvmConfirmOutcome>;
    finalizedHeight?: () => Promise<bigint>;
    find?: () => Promise<SvmDepositIntentSearch>;
    lastValidBlockHeight?: bigint;
  } = {},
): SvmHarness {
  const signs: Uint8Array[] = [];
  const confirms: string[] = [];
  let counter = 0x40;
  const ports: StorageDepositSvmPorts = {
    signAndSend: {
      signAndSendTransaction: async ({ transaction }) => {
        o.onSign?.();
        signs.push(transaction);
        counter += 1;
        const bytes = o.sign
          ? await o.sign(counter)
          : new Uint8Array(64).fill(counter);
        const signature = getBase58Decoder().decode(bytes);
        env.world.txs.set(signature, {
          hash: signature,
          from: env.payer,
          to: env.plan.pinnedDepositAddress,
          value: 100n,
          confirmations: 1,
          status: "success",
        });
        return bytes;
      },
    },
    fetchBlockhash: async () => ({
      ok: true as const,
      value: {
        blockhash: SVM_BLOCKHASH,
        lastValidBlockHeight: o.lastValidBlockHeight ?? 1_000_000n,
      },
    }),
    confirmFinalized: {
      confirmSubmission: async (submission) => {
        confirms.push(submission.signature);
        return o.confirm
          ? o.confirm(submission.signature)
          : { kind: "landed_ok", signature: submission.signature, slot: 1n };
      },
    },
    readFinalizedBlockHeight: o.finalizedHeight ?? (async () => 1n),
    findDepositSignature: async () =>
      o.find ? o.find() : { kind: "none" },
  };
  return { ports, signs, confirms };
}

function ensure(
  env: Env,
  ports: Partial<StorageDepositPorts>,
  o: {
    required?: bigint;
    account?: ActiveAccount;
  } = {},
): Promise<StorageCreditResult> {
  return ensureStorageCredit({
    stack: env.stack,
    account: o.account ?? (env.vm === "evm" ? evmAccount() : svmAccount()),
    plan: env.plan,
    requiredWinc: o.required ?? REQUIRED,
    ports: {
      store: env.store,
      locks: passLock,
      fetchImpl: env.fetchImpl,
      approveDeposit: env.approve,
      now: () => NOW,
      ...ports,
    },
  });
}

function causeOf(r: StorageCreditResult): string {
  if (r.kind !== "refused") {
    throw new Error(`expected refused, got ${r.kind}`);
  }
  return r.cause;
}

function expectKind(r: StorageCreditResult, kind: StorageCreditResult["kind"]): void {
  assert.equal(
    r.kind,
    kind,
    `expected ${kind}, got ${r.kind}${r.kind === "refused" ? ` (${r.cause})` : ""}`,
  );
}

function evmSent(
  txHash: `0x${string}`,
  extra: Partial<Extract<StorageDepositRecord, { kind: "sent"; vm: "evm" }>> = {},
): StorageDepositRecord {
  return {
    kind: "sent",
    vm: "evm",
    namespace: 84532,
    token: "base-eth",
    amountBaseUnits: "100",
    txHash,
    pendingNonce: 3,
    createdAt: NOW - 1000,
    ...extra,
  };
}

function svmSent(
  signature: string,
  lastValidBlockHeight = "100",
): StorageDepositRecord {
  return {
    kind: "sent",
    vm: "svm",
    namespace: STORAGE_SOLANA_DEVNET_NAMESPACE,
    token: "solana",
    amountBaseUnits: "100",
    signature,
    blockhash: SVM_BLOCKHASH,
    lastValidBlockHeight,
    createdAt: NOW - 1000,
  };
}

function svmIntent(lastValidBlockHeight = "100"): StorageDepositRecord {
  return {
    kind: "intent",
    vm: "svm",
    namespace: STORAGE_SOLANA_DEVNET_NAMESPACE,
    token: "solana",
    amountBaseUnits: "100",
    blockhash: SVM_BLOCKHASH,
    lastValidBlockHeight,
    createdAt: NOW - 1000,
  };
}

function recordOf(env: Env): StorageDepositRecord | null {
  const read = env.readRecord();
  return read.kind === "record" ? read.record : null;
}

const rejection = (): Error =>
  new UserRejectedRequestError(new Error("user denied"));

// ================================================================ Web Lock

describe("storage-deposit — Web Lock", () => {
  it("no Web Locks → deposit_lock_unavailable, nothing sent (control: lock present → sends)", async () => {
    const env = makeEnv("evm");
    const evm = evmHarness(env);
    const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: {},
      configurable: true,
    });
    try {
      const r = await ensureStorageCredit({
        stack: env.stack,
        account: evmAccount(),
        plan: env.plan,
        requiredWinc: REQUIRED,
        // no `locks` port and no navigator.locks
        ports: {
          evm: evm.ports,
          store: env.store,
          fetchImpl: env.fetchImpl,
          approveDeposit: env.approve,
          now: () => NOW,
        },
      });
      assert.equal(causeOf(r), "deposit_lock_unavailable");
    } finally {
      if (nav) Object.defineProperty(globalThis, "navigator", nav);
    }
    assert.equal(evm.sends.length, 0);
    assert.equal(env.disclosures.length, 0);
    assert.equal(env.requests.length, 0, "no HTTP before the lock");
    assert.match(
      storageDepositCauseCopy("deposit_lock_unavailable"),
      /across tabs/i,
    );

    const control = await ensure(env, { evm: evm.ports });
    expectKind(control, "ok");
    assert.equal(evm.sends.length, 1);
  });

  it("critical section runs inside the lock named by the balance identity", async () => {
    const env = makeEnv("evm");
    let inside = false;
    let sendWasInside = false;
    const locks = mutexLock();
    const evm = evmHarness(env, { onSend: () => (sendWasInside = inside) });
    const wrapped: StorageDepositLockPort = {
      request: (name, run) =>
        locks.request(name, async () => {
          inside = true;
          try {
            return await run();
          } finally {
            inside = false;
          }
        }),
    };
    expectKind(await ensure(env, { evm: evm.ports, locks: wrapped }), "ok");
    assert.deepEqual(locks.names, [env.key]);
    assert.equal(sendWasInside, true, "the wallet send happens under the lock");
    assert.match(env.key, /^kargain:storage-deposit:v2:turbo-ario-sandbox\|evm:0x/);
  });

  it("two tabs: serialised lock → one send; control: no mutual exclusion → two sends", async () => {
    const serial = makeEnv("evm");
    const serialEvm = evmHarness(serial);
    const lock = mutexLock();
    const [a, b] = await Promise.all([
      ensure(serial, { evm: serialEvm.ports, locks: lock }),
      ensure(serial, { evm: serialEvm.ports, locks: lock }),
    ]);
    expectKind(a, "ok");
    expectKind(b, "ok");
    assert.equal(serialEvm.sends.length, 1, "second tab sees the first tab's credit");

    const raced = makeEnv("evm");
    const racedEvm = evmHarness(raced);
    await Promise.all([
      ensure(raced, { evm: racedEvm.ports, locks: passLock }),
      ensure(raced, { evm: racedEvm.ports, locks: passLock }),
    ]);
    assert.equal(
      racedEvm.sends.length,
      2,
      "control: without mutual exclusion the double-pay happens — the lock is what prevents it",
    );
  });
});

// ================================================================ intent before send

describe("storage-deposit — intent before send", () => {
  it("EVM: intent (pending nonce, amount, token) is persisted before the wallet is asked", async () => {
    const env = makeEnv("evm");
    let atSend: StorageDepositRecord | null = null;
    const evm = evmHarness(env, { onSend: () => (atSend = recordOf(env)) });
    expectKind(await ensure(env, { evm: evm.ports }), "ok");
    assert.ok(atSend, "an entry existed when sendNative ran");
    const intent = atSend as StorageDepositRecord;
    assert.equal(intent.kind, "intent");
    assert.equal(intent.vm, "evm");
    assert.equal(intent.namespace, 84532);
    assert.equal(intent.token, "base-eth");
    assert.equal(intent.amountBaseUnits, evm.sends[0]!.value.toString());
    if (intent.vm === "evm") assert.equal(intent.pendingNonce, 7);
    assert.equal(recordOf(env), null, "credited deposit clears the entry");
  });

  it("SVM: intent carries the blockhash + lastValidBlockHeight the transfer uses", async () => {
    const env = makeEnv("svm");
    let atSign: StorageDepositRecord | null = null;
    const svm = svmHarness(env, { onSign: () => (atSign = recordOf(env)) });
    expectKind(await ensure(env, { svm: svm.ports }), "ok");
    const intent = atSign as StorageDepositRecord | null;
    assert.ok(intent, "an entry existed when the wallet signed");
    assert.equal(intent.kind, "intent");
    if (intent.kind === "intent" && intent.vm === "svm") {
      assert.equal(intent.blockhash, SVM_BLOCKHASH);
      assert.equal(intent.lastValidBlockHeight, "1000000");
    } else {
      assert.fail("expected an SVM intent");
    }
  });

  it("store cannot persist the intent → refused before the wallet (control: writable store sends)", async () => {
    const inner = createMemoryStorageDepositRecordStore();
    const store: StorageDepositRecordStore = {
      ...inner,
      setItem: (k, v) => {
        // The probe round-trips; the real entry never lands.
        if (!k.includes("__probe__")) throw new Error("quota");
        inner.setItem(k, v);
      },
    };
    const env = makeEnv("evm", { store });
    const evm = evmHarness(env);
    const r = await ensure(env, { evm: evm.ports });
    assert.equal(causeOf(r), "deposit_record_unavailable");
    assert.equal(evm.sends.length, 0, "no send without a recorded intent");

    const ok = makeEnv("evm");
    const okEvm = evmHarness(ok);
    expectKind(await ensure(ok, { evm: okEvm.ports }), "ok");
    assert.equal(okEvm.sends.length, 1);
  });

  it("send fails after broadcast → retry sends nothing and re-POSTs the same id", async () => {
    const env = makeEnv("evm");
    // The tx exists in the wallet's hands but Turbo has not seen it yet.
    const evm = evmHarness(env, { txStatus: "pending" });

    const first = await ensure(env, { evm: evm.ports });
    expectKind(first, "pending");
    const sentHash = evm.sends.length === 1 ? [...env.world.txs.keys()][0]! : "";
    assert.deepEqual(env.posts, [sentHash]);
    assert.equal(recordOf(env)?.kind, "sent");

    env.posts.length = 0;
    const second = await ensure(env, { evm: evm.ports });
    expectKind(second, "pending");
    assert.equal(evm.sends.length, 1, "retry must not send again");
    assert.deepEqual(env.posts, [sentHash], "retry re-POSTs the same id");
    assert.equal(second.kind === "pending" ? second.txId : undefined, sentHash);

    env.world.txs.get(sentHash)!.status = "success";
    env.posts.length = 0;
    const third = await ensure(env, { evm: evm.ports });
    expectKind(third, "ok");
    assert.equal(evm.sends.length, 1);
    assert.deepEqual(env.posts, [sentHash]);
    assert.equal(recordOf(env), null);
  });

  it("ambiguous send error keeps the intent; retry adopts the tx the wallet broadcast (no second send)", async () => {
    const env = makeEnv("evm");
    const lost = hash(0x777);
    let failFirst = true;
    const evm = evmHarness(env, {
      send: async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error("rpc dropped the response");
        }
        return hash(0x888);
      },
      find: async () => ({ kind: "found", hash: lost }),
    });
    env.world.txs.set(lost, {
      hash: lost,
      from: env.payer,
      to: env.plan.pinnedDepositAddress,
      value: 85n,
      confirmations: 1,
      status: "success",
    });

    const first = await ensure(env, { evm: evm.ports });
    assert.equal(causeOf(first), "deposit_send_failed");
    assert.equal(recordOf(env)?.kind, "intent", "intent survives an ambiguous error");

    const second = await ensure(env, { evm: evm.ports });
    expectKind(second, "ok");
    assert.equal(evm.sends.length, 1, "the broadcast tx was found, not re-sent");
    assert.deepEqual(env.posts, [lost]);
    assert.equal(recordOf(env), null);
  });

  it("ambiguous send error with nothing found stays blocking: pending, never a second send", async () => {
    const env = makeEnv("evm");
    const evm = evmHarness(env, {
      send: async () => {
        throw new Error("rpc dropped the response");
      },
    });
    assert.equal(causeOf(await ensure(env, { evm: evm.ports })), "deposit_send_failed");
    const retry = await ensure(env, { evm: evm.ports });
    expectKind(retry, "pending");
    assert.equal(evm.sends.length, 1);
    assert.equal(recordOf(env)?.kind, "intent");
  });

  it("an intent with an empty pending view older than 30 min stops blocking (watch), control: younger keeps blocking", async () => {
    const mk = (age: number) => {
      const env = makeEnv("evm");
      env.seed({
        kind: "intent",
        vm: "evm",
        namespace: 84532,
        token: "base-eth",
        amountBaseUnits: "85",
        pendingNonce: 7,
        createdAt: NOW - age,
      });
      const evm = evmHarness(env, {
        find: async () => ({ kind: "none", pendingViewEmpty: true }),
      });
      return { env, evm };
    };
    const young = mk(STORAGE_DEPOSIT_EVM_ABANDON_MS - 1000);
    expectKind(await ensure(young.env, { evm: young.evm.ports }), "pending");
    assert.equal(young.evm.sends.length, 0);

    const old = mk(STORAGE_DEPOSIT_EVM_ABANDON_MS + 1000);
    expectKind(await ensure(old.env, { evm: old.evm.ports }), "ok");
    assert.equal(old.evm.sends.length, 1, "abandoned intent no longer blocks a fresh deposit");
  });

  it("StorageDepositNotBroadcast clears the intent and retry may send; wallet rejection clears too", async () => {
    const env = makeEnv("evm");
    let calls = 0;
    const evm = evmHarness(env, {
      send: async () => {
        calls += 1;
        if (calls === 1) throw new StorageDepositNotBroadcast("estimateGas failed");
        return hash(0x999);
      },
    });
    const first = await ensure(env, { evm: evm.ports });
    assert.equal(causeOf(first), "deposit_send_failed");
    assert.equal(recordOf(env), null, "provably not broadcast → no entry left");
    expectKind(await ensure(env, { evm: evm.ports }), "ok");
    assert.equal(evm.sends.length, 2);

    const rej = makeEnv("evm");
    const rejEvm = evmHarness(rej, {
      send: async () => {
        throw rejection();
      },
    });
    assert.equal(causeOf(await ensure(rej, { evm: rejEvm.ports })), "wallet_rejected");
    assert.equal(recordOf(rej), null);
    assert.match(storageDepositCauseCopy("wallet_rejected"), /cancelled/i);
  });
});

// ================================================================ record key + v1

describe("storage-deposit — record key and v1 keys", () => {
  it("v2 key is service | vm : payer (balance identity), never a namespace", () => {
    const key = storageDepositRecordKey({
      serviceId: "turbo-ario-sandbox",
      vm: "evm",
      payer: EVM_PAYER_CHECKSUM,
    });
    assert.equal(
      key,
      `kargain:storage-deposit:v2:turbo-ario-sandbox|evm:${EVM_PAYER_CHECKSUM}`,
    );
  });

  it("deleteV1IrysDepositKeys removes v1 keys and nothing else", () => {
    const store = createMemoryStorageDepositRecordStore();
    store.setItem("kargain:irys-deposit:x", "{}");
    store.setItem("kargain:other", "keep");
    deleteV1IrysDepositKeys(store);
    assert.equal(store.getItem("kargain:irys-deposit:x").kind, "absent");
    assert.equal(store.getItem("kargain:other").kind, "value");
  });

  it("ensureStorageCredit deletes v1 keys before it does anything", async () => {
    const env = makeEnv("evm");
    env.store.setItem("kargain:irys-deposit:legacy", "{}");
    const evm = evmHarness(env);
    await ensure(env, { evm: evm.ports });
    assert.equal(env.store.getItem("kargain:irys-deposit:legacy").kind, "absent");
  });

  it("probe refuses when setItem throws; control: working store passes", () => {
    assert.equal(
      probeStorageDepositRecordStoreWritable({
        getItem: () => ({ kind: "absent" }),
        setItem: () => {
          throw new Error("no");
        },
        removeItem: () => undefined,
      }),
      false,
    );
    assert.equal(
      probeStorageDepositRecordStoreWritable(createMemoryStorageDepositRecordStore()),
      true,
    );
  });
});

// ================================================================ three-state reader

describe("storage-deposit — three-state reader", () => {
  it("not-JSON entry → deposit_record_unreadable; no confirm, no send", async () => {
    const env = makeEnv("evm");
    env.store.setItem(env.key, "{not-json");
    const evm = evmHarness(env);
    const r = await ensure(env, { evm: evm.ports });
    assert.equal(causeOf(r), "deposit_record_unreadable");
    assert.equal(evm.sends.length, 0);
    assert.equal(evm.confirms.length, 0);
    assert.equal(env.disclosures.length, 0);
    assert.equal(env.store.getItem(env.key).kind, "value", "entry is never deleted on a read failure");
  });

  it("getItem throwing is unreadable, never absent (control: absent entry sends)", async () => {
    const inner = createMemoryStorageDepositRecordStore();
    const store: StorageDepositRecordStore = {
      ...inner,
      getItem: (k) => {
        if (!k.includes("__probe__") && k.includes("|evm:")) {
          throw new Error("SecurityError");
        }
        return inner.getItem(k);
      },
    };
    const env = makeEnv("evm", { store });
    const evm = evmHarness(env);
    assert.equal(causeOf(await ensure(env, { evm: evm.ports })), "deposit_record_unreadable");
    assert.equal(evm.sends.length, 0);

    const clean = makeEnv("evm");
    const cleanEvm = evmHarness(clean);
    expectKind(await ensure(clean, { evm: cleanEvm.ports }), "ok");
    assert.equal(cleanEvm.sends.length, 1);
  });

  it("invalid EVM hash → unreadable; no confirm, no send", async () => {
    const env = makeEnv("evm");
    env.store.setItem(env.key, JSON.stringify({ ...evmSent(HASH_A), txHash: "0x1234" }));
    const evm = evmHarness(env);
    assert.equal(causeOf(await ensure(env, { evm: evm.ports })), "deposit_record_unreadable");
    assert.equal(evm.confirms.length, 0);
    assert.equal(evm.sends.length, 0);
  });

  it("invalid SVM signature / missing lastValidBlockHeight → unreadable; no confirm, no send", async () => {
    for (const patch of [
      { signature: "not-a-signature" },
      { lastValidBlockHeight: undefined },
    ]) {
      const env = makeEnv("svm");
      env.store.setItem(env.key, JSON.stringify({ ...svmSent(SVM_SIG_A), ...patch }));
      const svm = svmHarness(env);
      assert.equal(causeOf(await ensure(env, { svm: svm.ports })), "deposit_record_unreadable");
      assert.equal(svm.confirms.length, 0);
      assert.equal(svm.signs.length, 0);
    }
  });

  it("unreadable refusal names the tx id when the copy has one", () => {
    assert.match(
      storageDepositCauseCopy("deposit_record_unreadable", {
        txId: HASH_A,
        creditHolderName: "Turbo",
      }),
      new RegExp(`Take transaction ${HASH_A} to Turbo`),
    );
    assert.match(
      storageDepositCauseCopy("deposit_record_unreadable", {
        creditHolderName: "Turbo",
      }),
      /Take the deposit details to Turbo/,
    );
    assert.equal(
      storageDepositCauseCopy("deposit_record_unreadable", {
        txId: HASH_A,
        creditHolderName: "Turbo",
      }).includes("Contact support"),
      false,
    );
  });
});

// ================================================================ finalized-only negatives

describe("storage-deposit — finalized-only negatives", () => {
  describe("owner decisions follow the port's finalized verdict", () => {
    it("EVM cancelled → cleared + deposit_cancelled notice; pending → entry kept (no negative decision)", async () => {
      const cancelled = makeEnv("evm", { approve: false });
      cancelled.seed(evmSent(HASH_A));
      const c = evmHarness(cancelled, { confirm: async () => ({ kind: "cancelled" }) });
      const rc = await ensure(cancelled, { evm: c.ports });
      assert.equal(causeOf(rc), "deposit_declined", "cleared entry lets the flow reach the next deposit");
      assert.deepEqual(rc.notices, [{ cause: "deposit_cancelled", txId: HASH_A }]);
      assert.equal(recordOf(cancelled), null);
      assert.deepEqual(cancelled.posts, [], "a cancelled deposit is never submitted");
      assert.match(storageDepositNoticeCopy(rc.notices[0]!), /cancelled or replaced/);

      const pending = makeEnv("evm");
      pending.seed(evmSent(HASH_A));
      const p = evmHarness(pending, { confirm: async () => ({ kind: "pending" }) });
      const rp = await ensure(pending, { evm: p.ports });
      expectKind(rp, "pending");
      assert.deepEqual(rp.notices, []);
      assert.equal(recordOf(pending)?.kind, "sent", "not finalized → keep");
      assert.equal(p.sends.length, 0);
      assert.deepEqual(pending.posts, []);
    });

    it("EVM reverted → cleared + deposit_landed_error notice; a throwing confirm keeps the entry", async () => {
      const reverted = makeEnv("evm", { approve: false });
      reverted.seed(evmSent(HASH_A));
      const rv = await ensure(reverted, {
        evm: evmHarness(reverted, { confirm: async () => ({ kind: "reverted" }) }).ports,
      });
      assert.deepEqual(rv.notices, [{ cause: "deposit_landed_error", txId: HASH_A }]);
      assert.equal(recordOf(reverted), null);

      const boom = makeEnv("evm");
      boom.seed(evmSent(HASH_A));
      const rb = await ensure(boom, {
        evm: evmHarness(boom, {
          confirm: async () => {
            throw new Error("rpc down");
          },
        }).ports,
      });
      expectKind(rb, "pending");
      assert.equal(recordOf(boom)?.kind, "sent");
    });

    it("EVM replaced → record holds the replacement hash and the POST uses it (never the original)", async () => {
      const env = makeEnv("evm");
      env.seed(evmSent(HASH_A));
      env.world.txs.set(HASH_B, {
        hash: HASH_B,
        from: env.payer,
        to: env.plan.pinnedDepositAddress,
        value: 100n,
        confirmations: 1,
        status: "success",
      });
      const evm = evmHarness(env, {
        confirm: async (txHash) =>
          txHash === HASH_A
            ? { kind: "replaced", hash: HASH_B }
            : { kind: "landed", hash: txHash },
      });
      expectKind(await ensure(env, { evm: evm.ports }), "ok");
      assert.deepEqual(evm.confirms, [HASH_A, HASH_B], "replacement is followed");
      assert.deepEqual(env.posts, [HASH_B]);
      assert.equal(evm.sends.length, 0);
    });

    it("EVM replaced twice, then cancelled: each hop is followed; the verdict names the last hash", async () => {
      const env = makeEnv("evm", { approve: false });
      env.seed(evmSent(HASH_A));
      const evm = evmHarness(env, {
        confirm: async (txHash) => {
          if (txHash === HASH_A) return { kind: "replaced", hash: HASH_B };
          if (txHash === HASH_B) return { kind: "replaced", hash: HASH_C };
          return { kind: "cancelled" };
        },
      });
      const r = await ensure(env, { evm: evm.ports });
      assert.equal(causeOf(r), "deposit_declined");
      assert.deepEqual(evm.confirms, [HASH_A, HASH_B, HASH_C]);
      assert.deepEqual(r.notices, [{ cause: "deposit_cancelled", txId: HASH_C }]);
      assert.deepEqual(env.posts, []);
    });

    it("SVM expired is a negative only once the finalized height passed lastValid (control: not passed → kept)", async () => {
      const premature = makeEnv("svm");
      premature.seed(svmSent(SVM_SIG_A, "100"));
      const early = svmHarness(premature, {
        confirm: async (signature) => ({
          kind: "expired",
          signature,
          lastValidBlockHeight: 100n,
          observedBlockHeight: 150n,
        }),
        finalizedHeight: async () => 100n,
      });
      const rp = await ensure(premature, { svm: early.ports });
      expectKind(rp, "pending");
      assert.deepEqual(rp.notices, []);
      assert.equal(recordOf(premature)?.kind, "sent", "finalized height not past lastValid → keep");
      assert.equal(early.signs.length, 0);

      const expired = makeEnv("svm", { approve: false });
      expired.seed(svmSent(SVM_SIG_A, "100"));
      const late = svmHarness(expired, {
        confirm: async (signature) => ({
          kind: "expired",
          signature,
          lastValidBlockHeight: 100n,
          observedBlockHeight: 150n,
        }),
        finalizedHeight: async () => 101n,
      });
      const re = await ensure(expired, { svm: late.ports });
      assert.deepEqual(re.notices, [{ cause: "deposit_expired", txId: SVM_SIG_A }]);
      assert.equal(recordOf(expired), null);
      assert.match(storageDepositNoticeCopy(re.notices[0]!), /did not land/i);
    });

    it("SVM intent is 'not sent' only past lastValid on finalized height and with no signature found", async () => {
      const run = async (height: bigint, find: SvmDepositIntentSearch) => {
        const env = makeEnv("svm", { approve: false });
        env.seed(svmIntent("100"));
        const svm = svmHarness(env, {
          finalizedHeight: async () => height,
          find: async () => find,
        });
        const r = await ensure(env, { svm: svm.ports });
        return { env, r };
      };
      const before = await run(100n, { kind: "none" });
      expectKind(before.r, "pending");
      assert.equal(recordOf(before.env)?.kind, "intent");

      const unavailable = await run(500n, { kind: "unavailable" });
      expectKind(unavailable.r, "pending");
      assert.equal(recordOf(unavailable.env)?.kind, "intent");

      const past = await run(101n, { kind: "none" });
      assert.equal(causeOf(past.r), "deposit_declined", "cleared → next deposit reached");
      assert.equal(recordOf(past.env), null);

      const found = await run(500n, { kind: "found", signature: SVM_SIG_B });
      expectKind(found.r, "pending");
      const adopted = recordOf(found.env);
      assert.equal(adopted?.kind, "sent", "a found signature promotes the intent to sent");
    });

    it("SVM landed_with_error → cleared + deposit_landed_error; status_unknown keeps", async () => {
      const failed = makeEnv("svm", { approve: false });
      failed.seed(svmSent(SVM_SIG_A));
      const f = svmHarness(failed, {
        confirm: async (signature) => ({
          kind: "landed_with_error",
          signature,
          slot: 1n,
          error: "InstructionError",
          failingProgram: null,
          landed: null,
        }),
      });
      const rf = await ensure(failed, { svm: f.ports });
      assert.deepEqual(rf.notices, [{ cause: "deposit_landed_error", txId: SVM_SIG_A }]);
      assert.equal(recordOf(failed), null);

      const unknown = makeEnv("svm");
      unknown.seed(svmSent(SVM_SIG_A, "999"));
      const u = svmHarness(unknown, {
        confirm: async (signature) => ({ kind: "status_unknown", signature }),
      });
      expectKind(await ensure(unknown, { svm: u.ports }), "pending");
      assert.equal(recordOf(unknown)?.kind, "sent");
    });
  });

  describe("real EVM ports decide negatives only from finalized blocks", () => {
    const TARGET = getAddress(planFor(EVM_STACK).pinnedDepositAddress);
    const OTHER = getAddress(`0x${"cd".repeat(20)}`);

    type ChainTx = {
      hash: Hex;
      nonce: number;
      to: `0x${string}`;
      value: bigint;
      block: bigint | null;
    };

    function fakeChain(o: {
      tip: bigint;
      finalized: bigint;
      nonceBefore: number;
      txs: ChainTx[];
      receipts?: Record<string, { status: "0x1" | "0x0"; block: bigint }>;
    }): Client {
      const payerTxs = (maxBlock: bigint) =>
        o.txs.filter((t) => t.block != null && t.block <= maxBlock).length;
      const rpcTx = (t: ChainTx) => ({
        hash: t.hash,
        nonce: `0x${t.nonce.toString(16)}`,
        from: EVM_PAYER_CHECKSUM,
        to: t.to,
        value: `0x${t.value.toString(16)}`,
        blockNumber: t.block == null ? null : `0x${t.block.toString(16)}`,
        blockHash: t.block == null ? null : hash(Number(t.block)),
        transactionIndex: t.block == null ? null : "0x0",
        input: "0x",
        gas: "0x5208",
        gasPrice: "0x1",
        type: "0x0",
        v: "0x1b",
        r: `0x${"1".repeat(64)}`,
        s: `0x${"2".repeat(64)}`,
      });
      const rpcBlock = (n: bigint, full: boolean) => ({
        number: `0x${n.toString(16)}`,
        hash: hash(Number(n)),
        parentHash: hash(Number(n) - 1),
        timestamp: "0x1",
        nonce: "0x0000000000000000",
        gasLimit: "0x1",
        gasUsed: "0x0",
        size: "0x1",
        uncles: [],
        transactions: o.txs
          .filter((t) => t.block === n)
          .map((t) => (full ? rpcTx(t) : t.hash)),
      });
      return createClient({
        transport: custom({
          request: async ({ method, params }) => {
            const p = (params ?? []) as unknown[];
            switch (method) {
              case "eth_blockNumber":
                return `0x${o.tip.toString(16)}`;
              case "eth_getBlockByNumber": {
                const tag = String(p[0]);
                const n =
                  tag === "finalized"
                    ? o.finalized
                    : tag === "latest"
                      ? o.tip
                      : BigInt(tag);
                return rpcBlock(n, p[1] === true);
              }
              case "eth_getTransactionCount": {
                const tag = String(p[1]);
                const at =
                  tag === "latest" || tag === "pending" ? o.tip : BigInt(tag);
                return `0x${(o.nonceBefore + payerTxs(at)).toString(16)}`;
              }
              case "eth_getTransactionReceipt": {
                const rec = o.receipts?.[String(p[0])];
                if (!rec) return null;
                return {
                  transactionHash: p[0],
                  transactionIndex: "0x0",
                  blockHash: hash(Number(rec.block)),
                  blockNumber: `0x${rec.block.toString(16)}`,
                  from: EVM_PAYER_CHECKSUM,
                  to: TARGET,
                  cumulativeGasUsed: "0x5208",
                  gasUsed: "0x5208",
                  contractAddress: null,
                  logs: [],
                  logsBloom: `0x${"0".repeat(512)}`,
                  status: rec.status,
                  type: "0x0",
                  effectiveGasPrice: "0x1",
                };
              }
              case "eth_getTransactionByHash": {
                const t = o.txs.find((x) => x.hash === p[0]);
                return t ? rpcTx(t) : null;
              }
              default:
                throw new Error(`unexpected rpc ${method}`);
            }
          },
        }),
      });
    }

    const portsOver = (client: Client): StorageDepositEvmPorts =>
      createEvmStorageDepositPorts({
        getClient: () => client,
        sendNative: async () => HASH_A,
        switchChain: async () => undefined,
      });

    const confirmArgs = {
      chainId: 84532,
      payer: EVM_PAYER_CHECKSUM,
      txHash: HASH_A,
      to: TARGET,
      minValue: 100n,
    };

    it("reverted receipt: finalized → reverted; unfinalized → pending", async () => {
      const chain = (finalized: bigint) =>
        portsOver(
          fakeChain({
            tip: 20n,
            finalized,
            nonceBefore: 5,
            txs: [{ hash: HASH_A, nonce: 5, to: TARGET, value: 100n, block: 15n }],
            receipts: { [HASH_A]: { status: "0x0", block: 15n } },
          }),
        );
      assert.deepEqual(await chain(15n).confirm(confirmArgs), { kind: "reverted" });
      assert.deepEqual(await chain(14n).confirm(confirmArgs), { kind: "pending" });
    });

    it("successful receipt → landed", async () => {
      const ports = portsOver(
        fakeChain({
          tip: 20n,
          finalized: 1n,
          nonceBefore: 5,
          txs: [{ hash: HASH_A, nonce: 5, to: TARGET, value: 100n, block: 15n }],
          receipts: { [HASH_A]: { status: "0x1", block: 15n } },
        }),
      );
      assert.deepEqual(await ports.confirm(confirmArgs), { kind: "landed", hash: HASH_A });
    });

    it("replacement at the nonce: to ≠ target → cancelled only when finalized; unfinalized → pending", async () => {
      const chain = (finalized: bigint, to: `0x${string}`) =>
        portsOver(
          fakeChain({
            tip: 20n,
            finalized,
            nonceBefore: 5,
            txs: [
              { hash: HASH_A, nonce: 5, to: TARGET, value: 100n, block: null },
              { hash: HASH_B, nonce: 5, to, value: 100n, block: 10n },
            ],
          }),
        );
      assert.deepEqual(await chain(12n, OTHER).confirm(confirmArgs), { kind: "cancelled" });
      assert.deepEqual(
        await chain(9n, OTHER).confirm(confirmArgs),
        { kind: "pending" },
        "control: replacement not yet finalized must not cancel",
      );
      assert.deepEqual(await chain(12n, TARGET).confirm(confirmArgs), {
        kind: "replaced",
        hash: HASH_B,
      });
      assert.deepEqual(
        await chain(9n, TARGET).confirm(confirmArgs),
        { kind: "pending" },
        "control: unfinalized replacement is not followed either",
      );
    });

    it("replacement paying the target for less than the deposit is cancelled, not followed", async () => {
      const ports = portsOver(
        fakeChain({
          tip: 20n,
          finalized: 12n,
          nonceBefore: 5,
          txs: [
            { hash: HASH_A, nonce: 5, to: TARGET, value: 100n, block: null },
            { hash: HASH_B, nonce: 5, to: TARGET, value: 99n, block: 10n },
          ],
        }),
      );
      assert.deepEqual(await ports.confirm(confirmArgs), { kind: "cancelled" });
    });

    it("payer nonce has not moved → pending (nothing replaced it)", async () => {
      const ports = portsOver(
        fakeChain({
          tip: 20n,
          finalized: 20n,
          nonceBefore: 5,
          txs: [{ hash: HASH_A, nonce: 5, to: TARGET, value: 100n, block: null }],
        }),
      );
      assert.deepEqual(await ports.confirm(confirmArgs), { kind: "pending" });
    });

    it("findDepositTx: exact target + value only, excluded hashes skipped", async () => {
      const ports = portsOver(
        fakeChain({
          tip: 20n,
          finalized: 20n,
          nonceBefore: 5,
          txs: [{ hash: HASH_B, nonce: 5, to: TARGET, value: 100n, block: 10n }],
        }),
      );
      const base = {
        chainId: 84532,
        payer: EVM_PAYER_CHECKSUM,
        fromNonce: 5,
        to: TARGET,
        value: 100n,
        excluded: [] as `0x${string}`[],
      };
      assert.deepEqual(await ports.findDepositTx(base), { kind: "found", hash: HASH_B });
      assert.deepEqual(await ports.findDepositTx({ ...base, value: 101n }), {
        kind: "none",
        pendingViewEmpty: true,
      });
      assert.deepEqual(await ports.findDepositTx({ ...base, to: OTHER }), {
        kind: "none",
        pendingViewEmpty: true,
      });
      assert.deepEqual(await ports.findDepositTx({ ...base, excluded: [HASH_B] }), {
        kind: "none",
        pendingViewEmpty: true,
      });
    });
  });
});

// ================================================================ submit answers

describe("storage-deposit — submit answers", () => {
  const setup = (mutate: (env: Env) => void, approve = true) => {
    const env = makeEnv("evm", { approve });
    env.seed(evmSent(HASH_A));
    env.world.txs.set(HASH_A, {
      hash: HASH_A,
      from: env.payer,
      to: env.plan.pinnedDepositAddress,
      value: 100n,
      confirmations: 1,
      status: "success",
    });
    mutate(env);
    return env;
  };

  for (const [name, mutate] of [
    [
      "pendingTransaction (service needs more confirmations)",
      (e: Env) => {
        e.world.txs.get(HASH_A)!.confirmations = 0;
      },
    ],
    [
      "notFound",
      (e: Env) => {
        e.world.txs.delete(HASH_A);
      },
    ],
    [
      "unavailable (5xx)",
      (e: Env) => {
        e.world.submitFailuresLeft = 2;
      },
    ],
  ] as const) {
    it(`${name} keeps the entry and resubmits the same id next time`, async () => {
      const env = setup(mutate);
      const evm = evmHarness(env);
      const r = await ensure(env, { evm: evm.ports });
      expectKind(r, "pending");
      assert.equal(r.kind === "pending" ? r.txId : undefined, HASH_A);
      assert.deepEqual(r.notices, []);
      assert.deepEqual(env.posts, [HASH_A]);
      assert.deepEqual(recordOf(env), evmSent(HASH_A), "entry untouched");
      assert.equal(evm.sends.length, 0, "no new deposit while one is unresolved");
      assert.equal(env.disclosures.length, 0);

      env.posts.length = 0;
      expectKind(await ensure(env, { evm: evm.ports }), "pending");
      assert.deepEqual(env.posts, [HASH_A]);
    });
  }

  it("creditedTransaction clears the entry (control: the same entry is kept while pending)", async () => {
    const env = setup(() => undefined);
    const evm = evmHarness(env);
    expectKind(await ensure(env, { evm: evm.ports }), "ok");
    assert.deepEqual(env.posts, [HASH_A]);
    assert.equal(recordOf(env), null);
    assert.equal(evm.sends.length, 0);
  });

  it("failedTransaction clears the entry and surfaces a notice with the full tx id for Turbo", async () => {
    const env = setup((e) => {
      e.world.txs.get(HASH_A)!.status = "failed";
    }, false);
    const evm = evmHarness(env);
    const r = await ensure(env, { evm: evm.ports });
    assert.deepEqual(r.notices, [
      { cause: "deposit_failed", txId: HASH_A, creditHolderName: "Turbo" },
    ]);
    assert.equal(recordOf(env), null);
    assert.equal(causeOf(r), "deposit_declined", "cleared entry → the flow moved on to a new deposit");
    assert.match(
      storageDepositNoticeCopy(r.notices[0]!),
      new RegExp(`Take transaction ${HASH_A} to Turbo`),
    );
    assert.equal(
      storageDepositNoticeCopy(r.notices[0]!).includes("Contact support"),
      false,
    );
  });

  it("a deposit that Turbo says went to another address is failed, not credited", async () => {
    const env = setup((e) => {
      e.world.txs.get(HASH_A)!.to = EVM_PAYER_CHECKSUM;
    }, false);
    const r = await ensure(env, { evm: evmHarness(env).ports });
    assert.equal(r.notices[0]?.cause, "deposit_failed");
    assert.equal(
      env.world.balances.size,
      0,
      "nothing was credited",
    );
  });

  it("protocol submit answer refuses with deposit_ack_protocol; entry kept; no silent wait", async () => {
    const env = setup(() => undefined);
    const inner = env.fetchImpl;
    env.fetchImpl = async (input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(String(input));
      if (method === "POST" && /\/account\/balance\//.test(url.pathname)) {
        env.posts.push(
          String(
            (JSON.parse(String(init?.body ?? "{}")) as { tx_id?: string }).tx_id,
          ),
        );
        return res(
          200,
          JSON.stringify({
            status: "creditedTransaction",
            message: "not a recorded variant object",
          }),
        );
      }
      return inner(input, init);
    };
    const r = await ensure(env, { evm: evmHarness(env).ports });
    assert.equal(causeOf(r), "deposit_ack_protocol");
    assert.equal(r.kind === "refused" ? r.txId : undefined, HASH_A);
    assert.match(
      r.kind === "refused" ? (r.detail ?? "") : "",
      /HTTP 200/,
    );
    assert.deepEqual(recordOf(env), evmSent(HASH_A), "entry kept — funds were sent");
    assert.deepEqual(env.posts, [HASH_A]);
    assert.match(
      storageDepositCauseCopy("deposit_ack_protocol", {
        txId: HASH_A,
        creditHolderName: "Turbo",
      }),
      new RegExp(`Take transaction ${HASH_A} to Turbo`),
    );
    assert.equal(
      storageDepositCauseCopy("deposit_ack_protocol", {
        txId: HASH_A,
        creditHolderName: "Turbo",
      }).includes("Contact support"),
      false,
    );
  });

  it("SVM: the submitted id is the signature", async () => {
    const env = makeEnv("svm");
    env.seed(svmSent(SVM_SIG_A));
    env.world.txs.set(SVM_SIG_A, {
      hash: SVM_SIG_A,
      from: env.payer,
      to: env.plan.pinnedDepositAddress,
      value: 100n,
      confirmations: 1,
      status: "success",
    });
    const svm = svmHarness(env);
    expectKind(await ensure(env, { svm: svm.ports }), "ok");
    assert.deepEqual(env.posts, [SVM_SIG_A]);
    assert.equal(recordOf(env), null);
  });
});

// ================================================================ balance never clears

describe("storage-deposit — balance never clears an entry", () => {
  const wealthy = (env: Env) =>
    creditSimulatedDeposit(env.world, "base-eth", env.payer, 100n); // 1300 winc ≥ 1000

  it("balance ≥ required with an unresolved entry → ok metBy deposit, entry still there", async () => {
    const env = makeEnv("evm");
    env.seed(evmSent(HASH_A));
    wealthy(env);
    const evm = evmHarness(env, { confirm: async () => ({ kind: "pending" }) });
    const r = await ensure(env, { evm: evm.ports });
    expectKind(r, "ok");
    assert.equal(r.kind === "ok" ? r.metBy : undefined, "deposit");
    assert.deepEqual(recordOf(env), evmSent(HASH_A), "a balance is not evidence about this deposit");
    assert.equal(evm.sends.length, 0);
  });

  it("balance ≥ required with no entry at all → ok metBy balance", async () => {
    const env = makeEnv("evm");
    wealthy(env);
    const r = await ensure(env, { evm: evmHarness(env).ports });
    expectKind(r, "ok");
    assert.equal(r.kind === "ok" ? r.metBy : undefined, "balance");
    assert.equal(recordOf(env), null);
  });

  it("balance ≥ required while Turbo has not seen the tx → entry kept", async () => {
    const env = makeEnv("evm");
    env.seed(evmSent(HASH_A));
    wealthy(env);
    const evm = evmHarness(env); // landed, but the world has no such tx → notFound
    expectKind(await ensure(env, { evm: evm.ports }), "ok");
    assert.deepEqual(env.posts, [HASH_A]);
    assert.deepEqual(recordOf(env), evmSent(HASH_A));
  });

  it("control: the kept entry blocks again as soon as the balance is short", async () => {
    const env = makeEnv("evm");
    env.seed(evmSent(HASH_A));
    wealthy(env);
    const evm = evmHarness(env, { confirm: async () => ({ kind: "pending" }) });
    expectKind(await ensure(env, { evm: evm.ports }), "ok");
    env.world.balances.clear();
    const again = await ensure(env, { evm: evm.ports });
    expectKind(again, "pending");
    assert.equal(evm.sends.length, 0, "an uncleared entry still forbids a second deposit");
  });

  it("an intent is also untouched by a sufficient balance (SVM)", async () => {
    const env = makeEnv("svm");
    env.seed(svmIntent("100"));
    creditSimulatedDeposit(env.world, "solana", env.payer, 100n);
    const svm = svmHarness(env, { finalizedHeight: async () => 1n });
    expectKind(await ensure(env, { svm: svm.ports }), "ok");
    assert.equal(recordOf(env)?.kind, "intent");
  });

  it("open deposit + balance unavailable → pending service_acknowledgement (not refused)", async () => {
    const env = makeEnv("evm");
    env.seed(evmSent(HASH_A));
    const inner = env.fetchImpl;
    env.fetchImpl = async (input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(String(input));
      if (
        method === "GET" &&
        /\/account\/balance\//.test(url.pathname) &&
        url.searchParams.has("address")
      ) {
        return res(503, "");
      }
      return inner(input, init);
    };
    const evm = evmHarness(env, { confirm: async () => ({ kind: "pending" }) });
    const r = await ensure(env, { evm: evm.ports });
    expectKind(r, "pending");
    assert.equal(
      r.kind === "pending" ? r.awaited : undefined,
      "service_acknowledgement",
    );
    assert.equal(r.kind === "pending" ? r.txId : undefined, HASH_A);
    assert.equal(recordOf(env)?.kind, "sent");
    assert.equal(evm.sends.length, 0);
  });

  it("no open entry + balance unavailable → deposit_service_unavailable with transport detail", async () => {
    const env = makeEnv("evm");
    const inner = env.fetchImpl;
    env.fetchImpl = async (input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(String(input));
      if (
        method === "GET" &&
        /\/account\/balance\//.test(url.pathname) &&
        url.searchParams.has("address")
      ) {
        return res(503, "");
      }
      return inner(input, init);
    };
    const r = await ensure(env, { evm: evmHarness(env).ports });
    assert.equal(causeOf(r), "deposit_service_unavailable");
    assert.equal(r.kind === "refused" ? r.detail : undefined, "balance_unavailable");
    assert.equal(recordOf(env), null);
  });

  it("pending awaited comes from the open slot; one send per call; no invent / unset refusal", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(
      join(process.cwd(), "lib/storage/storage-deposit.ts"),
      "utf8",
    );
    assert.doesNotMatch(src, /pendingAwaited/);
    assert.doesNotMatch(src, /pending_awaited_unset/);
    assert.doesNotMatch(src, /cleared_without_credit/);
    assert.doesNotMatch(src, /\bsendCount\b/);
    assert.doesNotMatch(
      src,
      /pendingAwaited\s*\?\?\s*["']chain_confirmation["']/,
    );
    assert.match(src, /awaited:\s*resolved\.awaited/);
    assert.match(
      src,
      /detail:\s*balance\.detail === "timeout" \? "timeout" : "balance_unavailable"/,
    );
    assert.match(
      src,
      /balance\.kind !== "winc" \? "service_acknowledgement" : open\.awaited/,
    );
  });

  it("one send per call: negative clear after send → retry; next ensure may send once", async () => {
    const env = makeEnv("evm");
    const firstPorts = evmHarness(env, { txStatus: "failed" });
    const first = await ensure(env, { evm: firstPorts.ports });
    expectKind(first, "retry");
    assert.equal(firstPorts.sends.length, 1, "exactly one send in the first call");
    assert.equal(recordOf(env), null);
    assert.equal(first.notices[0]?.cause, "deposit_failed");

    const secondPorts = evmHarness(env);
    const second = await ensure(env, { evm: secondPorts.ports });
    expectKind(second, "ok");
    assert.equal(secondPorts.sends.length, 1, "next ensure may send once");
    assert.equal(second.kind === "ok" ? second.metBy : undefined, "deposit");
  });
});

// ================================================================ pinned target

describe("storage-deposit — pinned deposit target", () => {
  it("service reports a different address → deposit_target_mismatch, nothing approved or sent", async () => {
    const plan = planFor(EVM_STACK);
    const env = makeEnv("evm", {
      addresses: { "base-eth": getAddress(`0x${"de".repeat(20)}`) },
    });
    const evm = evmHarness(env);
    const r = await ensure(env, { evm: evm.ports });
    assert.equal(causeOf(r), "deposit_target_mismatch");
    assert.equal(evm.sends.length, 0);
    assert.equal(env.disclosures.length, 0);
    assert.equal(recordOf(env), null);
    assert.notEqual(
      getAddress(plan.pinnedDepositAddress),
      getAddress(`0x${"de".repeat(20)}`),
    );
    assert.match(storageDepositCauseCopy("deposit_target_mismatch"), /Nothing was sent/);
  });

  it("service omits the token → deposit_target_mismatch", async () => {
    const env = makeEnv("evm", { addresses: {} });
    const evm = evmHarness(env);
    assert.equal(causeOf(await ensure(env, { evm: evm.ports })), "deposit_target_mismatch");
    assert.equal(evm.sends.length, 0);
  });

  it("service unreachable → deposit_service_unavailable, nothing sent", async () => {
    const env = makeEnv("evm", { fetch: { info: () => res(503, "") } });
    const evm = evmHarness(env);
    assert.equal(causeOf(await ensure(env, { evm: evm.ports })), "deposit_service_unavailable");
    assert.equal(evm.sends.length, 0);
  });

  it("EVM address compare is by value, not by case (control: matching target sends to the pinned address)", async () => {
    const plan = planFor(EVM_STACK);
    const env = makeEnv("evm", {
      addresses: { "base-eth": plan.pinnedDepositAddress.toLowerCase() },
    });
    const evm = evmHarness(env);
    // Target check is case-insensitive; the wallet send uses the checksum pin.
    // The simulated Turbo `/info` override is lowercase, so submit may fail to
    // credit (retry / pending) — that is outside this assertion. We only
    // require: not a target mismatch, and the first send went to the pin.
    const r = await ensure(env, { evm: evm.ports });
    assert.notEqual(
      r.kind === "refused" ? r.cause : null,
      "deposit_target_mismatch",
    );
    assert.ok(evm.sends.length >= 1, "at least one deposit send");
    assert.equal(evm.sends[0]!.to, getAddress(plan.pinnedDepositAddress));
    assert.equal(evm.sends[0]!.chainId, 84532);
    assert.equal(env.disclosures[0]!.recipient, plan.pinnedDepositAddress);
  });

  it("SVM: the transfer is only attempted for the pinned address", async () => {
    const bad = makeEnv("svm", { addresses: { solana: SVM_PAYER } });
    const svmBad = svmHarness(bad);
    assert.equal(causeOf(await ensure(bad, { svm: svmBad.ports })), "deposit_target_mismatch");
    assert.equal(svmBad.signs.length, 0);

    const good = makeEnv("svm");
    const svmGood = svmHarness(good);
    expectKind(await ensure(good, { svm: svmGood.ports }), "ok");
    assert.equal(svmGood.signs.length, 1);
  });
});

// ================================================================ amount

describe("storage-deposit — amount: 11/10 buffer + net-rate forward quote", () => {
  it("constants and rounding: ceil(shortfall × 11/10)", () => {
    assert.equal(STORAGE_DEPOSIT_AMOUNT_NUMERATOR, 11n);
    assert.equal(STORAGE_DEPOSIT_AMOUNT_DENOMINATOR, 10n);
    assert.equal(bufferedShortfallWinc(1000n), 1100n);
    assert.equal(bufferedShortfallWinc(1n), 2n);
    assert.equal(bufferedShortfallWinc(11n), 13n);
  });

  it("the wallet sends ceil(shortfall × 1.1 / rate), not the bare shortfall", async () => {
    const env = makeEnv("evm"); // 13 winc per base unit
    const evm = evmHarness(env);
    expectKind(await ensure(env, { evm: evm.ports }), "ok");
    assert.equal(evm.sends[0]!.value, 85n);
    assert.equal(env.disclosures[0]!.amountBaseUnits, 85n);
    assert.equal(env.disclosures[0]!.shortfallWinc, REQUIRED);
    const unbuffered = (REQUIRED + 12n) / 13n;
    assert.equal(unbuffered, 77n);
    assert.notEqual(evm.sends[0]!.value, unbuffered, "control: no-buffer amount differs");
  });

  it("only the missing part is deposited when a balance exists", async () => {
    const env = makeEnv("evm");
    creditSimulatedDeposit(env.world, "base-eth", env.payer, 30n); // 390 winc
    const evm = evmHarness(env);
    expectKind(await ensure(env, { evm: evm.ports }), "ok");
    assert.equal(env.disclosures[0]!.shortfallWinc, 610n);
    assert.equal(evm.sends[0]!.value, (bufferedShortfallWinc(610n) + 12n) / 13n);
  });

  it("net rate: a service fee makes the reference rate optimistic; the forward quote corrects the amount", async () => {
    const FEE = 500n;
    const quote = (amount: bigint) => amount * 13n - FEE;
    const env = makeEnv("evm", {
      fetch: {
        price: (amount) => res(200, { winc: quote(amount).toString() }),
      },
    });
    const evm = evmHarness(env);
    expectKind(await ensure(env, { evm: evm.ports }), "ok");
    const sent = evm.sends[0]!.value;
    // Control: the reference-rate-only amount (85) quotes 605 < 1000.
    assert.ok(quote(85n) < REQUIRED, "gross-rate amount would under-fund the job");
    assert.equal(sent, 155n);
    assert.ok(quote(sent) >= REQUIRED, "forward quote of the amount covers the shortfall");
    assert.ok(env.requests.filter((r) => r.includes("/price/base-eth/")).length >= 3);
  });

  it("price endpoint down → deposit_service_unavailable; zero rate → deposit_quote_unavailable; non-convergent → deposit_quote_unavailable; nothing sent", async () => {
    for (const [price, cause] of [
      [() => res(503, ""), "deposit_service_unavailable"],
      [() => res(200, { winc: "0" }), "deposit_quote_unavailable"],
      [() => res(200, { winc: "1" }), "deposit_quote_unavailable"],
    ] as const) {
      const env = makeEnv("evm", { fetch: { price } });
      const evm = evmHarness(env);
      assert.equal(causeOf(await ensure(env, { evm: evm.ports })), cause);
      assert.equal(evm.sends.length, 0);
      assert.equal(env.disclosures.length, 0);
    }
  });

  it("quoteStorageDepositAmount: non-positive shortfall is refused by name", async () => {
    const env = makeEnv("evm");
    const q = await quoteStorageDepositAmount({
      paymentBase: env.plan.paymentBase,
      token: "base-eth",
      vm: "evm",
      shortfallWinc: 0n,
      fetchImpl: env.fetchImpl,
    });
    assert.deepEqual(q, { ok: false, cause: "deposit_quote_unavailable" });
  });

  it("SVM reference amount is lamports (1e8), EVM wei (1e15)", async () => {
    const seen: Record<string, string[]> = { evm: [], svm: [] };
    for (const vm of ["evm", "svm"] as const) {
      const env = makeEnv(vm);
      const q = await quoteStorageDepositAmount({
        paymentBase: env.plan.paymentBase,
        token: env.plan.paymentToken,
        vm,
        shortfallWinc: 1000n,
        fetchImpl: env.fetchImpl,
      });
      assert.equal(q.ok, true);
      seen[vm] = env.requests.filter((r) => r.includes("/price/"));
      assert.ok(seen[vm]!.some((r) => r.endsWith(vm === "evm" ? `/${10n ** 15n}` : `/${10n ** 8n}`)));
    }
  });
});

// ================================================================ refusals before send

describe("storage-deposit — refusals before any send", () => {
  it("disconnected refuses before any store access", async () => {
    const touched: string[] = [];
    const store: StorageDepositRecordStore = {
      getItem: (k) => {
        touched.push(k);
        return { kind: "absent" };
      },
      setItem: (k) => {
        touched.push(k);
      },
      removeItem: (k) => {
        touched.push(k);
      },
    };
    const env = makeEnv("evm", { store });
    const evm = evmHarness(env);
    const r = await ensure(env, { evm: evm.ports }, { account: { status: "disconnected" } });
    assert.equal(causeOf(r), "deposit_write_unavailable");
    assert.deepEqual(r.kind === "refused" ? r.guard : null, {
      guard: "write_availability",
      refusal: { available: false, cause: "disconnected" },
    });
    assert.deepEqual(touched, []);
    assert.equal(evm.sends.length, 0);
  });

  it("wrong VM account refuses with the wanted family", async () => {
    const env = makeEnv("evm");
    const evm = evmHarness(env);
    const r = await ensure(env, { evm: evm.ports }, { account: svmAccount() });
    assert.equal(causeOf(r), "deposit_write_unavailable");
    assert.deepEqual(r.kind === "refused" ? r.guard : null, {
      guard: "write_availability",
      refusal: { available: false, cause: "wrong_vm", wanted: "evm" },
    });
    assert.equal(evm.sends.length, 0);
  });

  it("unwritable store refuses before send (control: writable store sends)", async () => {
    const store: StorageDepositRecordStore = {
      getItem: () => ({ kind: "absent" }),
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => undefined,
    };
    const env = makeEnv("evm", { store });
    const evm = evmHarness(env);
    assert.equal(causeOf(await ensure(env, { evm: evm.ports })), "deposit_record_unavailable");
    assert.equal(evm.sends.length, 0);
    assert.equal(env.requests.length, 0);
    assert.match(storageDepositCauseCopy("deposit_record_unavailable"), /site storage/i);
  });

  it("EVM contract wallet refuses before send (control: EOA sends)", async () => {
    const env = makeEnv("evm");
    const contract = evmHarness(env, { kind: "contract" });
    assert.equal(causeOf(await ensure(env, { evm: contract.ports })), "deposit_contract_wallet");
    assert.equal(contract.sends.length, 0);
    assert.equal(env.disclosures.length, 0);
    assert.equal(recordOf(env), null);

    const eoa = evmHarness(env, { kind: "eoa" });
    expectKind(await ensure(env, { evm: eoa.ports }), "ok");
    assert.equal(eoa.sends.length, 1);
  });

  it("account-kind read failure refuses by name (never assumes EOA)", async () => {
    const env = makeEnv("evm");
    const evm = evmHarness(env);
    evm.ports.readAccountKind = async () => ({ ok: false, cause: "read_failed" });
    assert.equal(causeOf(await ensure(env, { evm: evm.ports })), "deposit_send_failed");
    assert.equal(evm.sends.length, 0);
  });

  it("wallet on another commercial chain switches first (control: on the right chain no switch)", async () => {
    const wrong = makeEnv("evm");
    const w = evmHarness(wrong);
    expectKind(await ensure(wrong, { evm: w.ports }, { account: evmAccount(11155111) }), "ok");
    assert.deepEqual(w.switches, [84532]);
    assert.deepEqual(w.order, ["switch", "send"], "switch happens before the send");
    assert.equal(w.sends[0]!.chainId, 84532);

    const right = makeEnv("evm");
    const r = evmHarness(right);
    expectKind(await ensure(right, { evm: r.ports }), "ok");
    assert.deepEqual(r.switches, []);
  });

  it("switch refused in the wallet → wallet_rejected, nothing sent", async () => {
    const env = makeEnv("evm");
    const evm = evmHarness(env, {
      switchChain: async () => {
        throw rejection();
      },
    });
    const r = await ensure(env, { evm: evm.ports }, { account: evmAccount(11155111) });
    assert.equal(causeOf(r), "wallet_rejected");
    assert.equal(evm.sends.length, 0);
    assert.equal(recordOf(env), null);
  });

  it("missing EVM ports refuse before any send", async () => {
    const env = makeEnv("evm");
    const r = await ensure(env, {});
    assert.equal(causeOf(r), "deposit_send_failed");
    assert.equal(r.kind === "refused" ? r.detail : "", "missing_evm_ports");
    assert.equal(recordOf(env), null);
  });

  it("missing SVM ports refuse before any send", async () => {
    const env = makeEnv("svm");
    const r = await ensure(env, {});
    assert.equal(causeOf(r), "deposit_send_failed");
    assert.equal(recordOf(env), null);
  });

  it("missing approveDeposit → deposit_disclosure_missing; approve false → deposit_declined; neither sends or records", async () => {
    const env = makeEnv("evm");
    const noApprove = evmHarness(env);
    const missing = await ensure(env, { evm: noApprove.ports, approveDeposit: undefined });
    assert.equal(causeOf(missing), "deposit_disclosure_missing");
    assert.equal(noApprove.sends.length, 0);
    assert.equal(recordOf(env), null);

    const declined = makeEnv("evm", { approve: false });
    const d = evmHarness(declined);
    assert.equal(causeOf(await ensure(declined, { evm: d.ports })), "deposit_declined");
    assert.equal(d.sends.length, 0);
    assert.equal(recordOf(declined), null);
    assert.equal(declined.disclosures.length, 1);

    const approved = makeEnv("evm");
    const a = evmHarness(approved);
    expectKind(await ensure(approved, { evm: a.ports }), "ok");
    assert.equal(a.sends.length, 1);
  });

  it("the disclosure names recipient, amount, payer, shortfall, custody and non-refundability", async () => {
    const env = makeEnv("evm");
    const evm = evmHarness(env);
    await ensure(env, { evm: evm.ports });
    const [d] = env.disclosures;
    assert.deepEqual(d, {
      serviceId: env.plan.serviceId,
      vm: "evm",
      namespace: 84532,
      token: "base-eth",
      payer: EVM_PAYER_CHECKSUM,
      recipient: env.plan.pinnedDepositAddress,
      amountBaseUnits: 85n,
      shortfallWinc: REQUIRED,
      creditHeldByService: true,
      refundable: false,
    });
  });

  it("SVM wallet rejection → wallet_rejected and the intent is cleared", async () => {
    const env = makeEnv("svm");
    const svm = svmHarness(env, {
      sign: async () => {
        throw { name: "WalletSignAndInjectionRejectedError", error: "rejected" };
      },
    });
    const r = await ensure(env, { svm: svm.ports });
    assert.equal(causeOf(r), "wallet_rejected");
    assert.equal(svm.signs.length, 1);
    assert.equal(recordOf(env), null);
    assert.deepEqual(env.posts, []);
  });

  it("SVM ambiguous wallet failure keeps the intent; a malformed signature keeps it too", async () => {
    for (const sign of [
      async () => {
        throw new Error("wallet crashed");
      },
      async () => new Uint8Array(10),
    ]) {
      const env = makeEnv("svm");
      const svm = svmHarness(env, { sign });
      assert.equal(causeOf(await ensure(env, { svm: svm.ports })), "deposit_send_failed");
      assert.equal(recordOf(env)?.kind, "intent");
      const retry = await ensure(env, { svm: svm.ports });
      expectKind(retry, "pending");
      assert.equal(svm.signs.length, 1, "no second transfer while the intent is open");
    }
  });
});

// ================================================================ wire + gates

describe("storage-deposit — wire and gates", () => {
  it("System transfer bytes ≡ SystemProgram.transfer", () => {
    const lamports = 1_234_567n;
    const encoded = encodeSystemTransfer(lamports);
    assert.equal(encoded.ok, true);
    if (!encoded.ok) return;
    const web3 = SystemProgram.transfer({
      fromPubkey: new PublicKey("11111111111111111111111111111111"),
      toPubkey: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
      lamports: Number(lamports),
    });
    assert.deepEqual(Buffer.from(encoded.data), Buffer.from(web3.data));
    assert.equal(SYSTEM_TRANSFER_IX_INDEX, 2);
  });

  it("the Kargain instruction gate still refuses the System program id", async () => {
    const r = await sendSvmInstruction({
      stack: SVM_STACK,
      programId: systemProgramId(),
      data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
      accounts: [],
      feePayer: SVM_PAYER,
      port: { signAndSendTransaction: async () => new Uint8Array(64) },
      fetchBlockhash: async () => ({
        ok: true,
        value: { blockhash: SVM_BLOCKHASH, lastValidBlockHeight: 1n },
      }),
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.cause, "unregistered_program");
  });
});

// ================================================================ product scans

describe("storage-deposit — product scans (each with a planted red)", () => {
  const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

  it("product roots ban SDK .fund( and submitFundTransaction", () => {
    const fundRe = /\.fund\s*\(|\bsubmitFundTransaction\b/;
    assertCleanProductScan(
      scanProductSources((_rel, text) => (fundRe.test(text) ? "sdk_fund_call" : false)),
    );
    assert.match("await uploader.fund(needed, 1.2);\n", fundRe);
    assert.match("await client.submitFundTransaction({ txId });\n", fundRe);
    assert.doesNotMatch("// No SDK fund(), no topUp\n", fundRe);
  });

  it("product roots never set an x-paid-by header", () => {
    const headerRe = /["'`]x-paid-by["'`]|\bx-paid-by\s*:/i;
    const scan = scanProductSources((_rel, text) =>
      headerRe.test(text) ? "x_paid_by_header" : false,
    );
    assertCleanProductScan(scan);
    assert.match(`headers: { "x-paid-by": address }`, headerRe);
    assert.match(`headers: { 'X-Paid-By': a }`, headerRe);
    assert.doesNotMatch("// no x-paid-by, no silent payment", headerRe);
  });

  it("no Turbo SDK / Irys dependency in product sources", () => {
    const sdkRe = /@ardrive\/turbo-sdk|@irys\/|from "irys|\buploader\.fund\b/;
    assertCleanProductScan(
      scanProductSources((rel, text) =>
        sdkRe.test(text) && rel !== "lib/architecture/chokepoints.ts"
          ? "storage_sdk_import"
          : false,
      ),
    );
    assert.match('import { TurboFactory } from "@ardrive/turbo-sdk";', sdkRe);
  });

  it("deposit owner has no EIP-1193 path, no raw receipt wait, no getPublicClient", () => {
    for (const rel of [STORAGE_DEPOSIT, STORAGE_DEPOSIT_PORTS, STORAGE_DEPOSIT_RECORD]) {
      const src = read(rel);
      assert.equal(/eth_sendTransaction|eth_accounts/.test(src), false, rel);
      assert.equal(/\bwaitForTransactionReceipt\b/.test(src), false, rel);
      assert.equal(/getPublicClient/.test(src), false, rel);
      assert.equal(/@solana\/web3\.js/.test(src), false, rel);
    }
  });

  it("waitForTransactionReceipt / eth_sendTransaction stay outside storage owners (planted red)", () => {
    const banned = /\beth_sendTransaction\b|\beth_accounts\b|\bwaitForTransactionReceipt\b/;
    const owners = ["lib/web3/evm-write-adapter.ts", EVM_TX_CONFIRM];
    const scan = scanProductSources(
      (rel, text) =>
        banned.test(text) && rel.includes("storage") ? "storage_eip1193_or_receipt" : false,
      { owners },
    );
    assertCleanProductScan(scan, { owners });
    assert.match(
      'await provider.request({ method: "eth_sendTransaction", params: [] });\n',
      banned,
    );
  });

  it("the deposit hook is the only React owner: wagmi send, session switchChain, user approval", () => {
    const hook = read(DEPOSIT_HOOK);
    assert.match(hook, /useEvmSendTransaction/);
    assert.match(hook, /switchChain/);
    assert.match(hook, /approveDeposit/);
    assert.equal(/window\.confirm/.test(hook), false, "approval is the in-app disclosure, not a browser confirm");
    assert.equal(/\bwaitForTransactionReceipt\b/.test(hook), false);
  });

  it("owner pins: Web Locks, v2 key, three-state reader, finalized-only contract, user approval", () => {
    const owner = read(STORAGE_DEPOSIT);
    assert.match(owner, /navigator\.locks/);
    assert.match(owner, /deposit_lock_unavailable/);
    assert.match(owner, /deposit_disclosure_missing/);
    assert.match(owner, /deposit_declined/);
    assert.match(owner, /deposit_target_mismatch/);
    assert.match(owner, /turboAddressesEqual/);
    assert.match(owner, /turboSubmitDeposit/);
    assert.match(owner, /STORAGE_DEPOSIT_AMOUNT_NUMERATOR/);
    assert.match(owner, /turboGetPriceToken/);
    const record = read(STORAGE_DEPOSIT_RECORD);
    assert.match(record, /kind: "absent"/);
    assert.match(record, /kind: "unreadable"/);
    assert.equal(/catch \{\s*return null/.test(record), false);
    assert.match(record, /kargain:irys-deposit:/);
  });

  it("copy: every cause and notice has product copy; no raw error text", () => {
    for (const cause of [
      "deposit_record_unavailable",
      "deposit_lock_unavailable",
      "deposit_contract_wallet",
      "deposit_write_unavailable",
      "deposit_send_failed",
      "deposit_target_mismatch",
      "deposit_service_unavailable",
      "deposit_quote_unavailable",
      "deposit_disclosure_missing",
      "deposit_declined",
      "wallet_rejected",
    ] as const) {
      const text = storageDepositCauseCopy(cause, { txId: HASH_A });
      assert.ok(text.length > 10, cause);
      assert.equal(text.includes("Contact support"), false, cause);
    }
    {
      const text = storageDepositCauseCopy("deposit_record_unreadable", {
        txId: HASH_A,
        creditHolderName: "Turbo",
      });
      assert.ok(text.length > 10);
      assert.equal(text.includes("Contact support"), false);
    }
    {
      const text = storageDepositCauseCopy("deposit_ack_protocol", {
        txId: HASH_A,
        creditHolderName: "Turbo",
      });
      assert.ok(text.length > 10);
      assert.equal(text.includes("Contact support"), false);
    }
    for (const cause of [
      "deposit_cancelled",
      "deposit_expired",
      "deposit_landed_error",
    ] as const) {
      const text = storageDepositNoticeCopy({ cause, txId: HASH_A });
      assert.ok(text.length > 10, cause);
      assert.equal(text.includes("Contact support"), false, cause);
    }
    {
      const text = storageDepositNoticeCopy({
        cause: "deposit_failed",
        txId: HASH_A,
        creditHolderName: "Turbo",
      });
      assert.ok(text.length > 10);
      assert.equal(text.includes("Contact support"), false);
    }
  });
});

// ================================================================ evm-tx-confirm deposit mapping

describe("evm-tx-confirm deposit mapping", () => {
  const TO = getAddress(`0x${"22".repeat(20)}`);
  const OTHER = getAddress(`0x${"33".repeat(20)}`);
  const FROM = getAddress(`0x${"11".repeat(20)}`);
  const ORIG = hash(0x01);
  const REPL = hash(0x02);

  type Scenario = {
    /** Replacement tx (mined at block 10); absent → original stays pending. */
    replacement?: { to: `0x${string}`; value: bigint; from?: `0x${string}`; input?: Hex };
    failReceiptWith?: Error;
  };

  function rpcTx(h: Hex, to: `0x${string}`, o: { value: bigint; block: bigint | null; from?: `0x${string}`; input?: Hex }) {
    return {
      hash: h,
      nonce: "0x5",
      from: o.from ?? FROM,
      to,
      value: `0x${o.value.toString(16)}`,
      blockNumber: o.block == null ? null : `0x${o.block.toString(16)}`,
      blockHash: o.block == null ? null : hash(0xb10c),
      transactionIndex: o.block == null ? null : "0x0",
      input: o.input ?? "0x",
      gas: "0x5208",
      gasPrice: "0x1",
      type: "0x0",
      v: "0x1b",
      r: `0x${"1".repeat(64)}`,
      s: `0x${"2".repeat(64)}`,
    };
  }

  function configFor(s: Scenario) {
    const repl = s.replacement
      ? rpcTx(REPL, s.replacement.to, {
          value: s.replacement.value,
          block: 10n,
          from: s.replacement.from,
          input: s.replacement.input,
        })
      : null;
    return createConfig({
      chains: [hardhatChain],
      pollingInterval: 10,
      transports: {
        [hardhatChain.id]: custom({
          request: async ({ method, params }) => {
            const p = (params ?? []) as unknown[];
            switch (method) {
              case "eth_blockNumber":
                return "0xa";
              case "eth_getTransactionReceipt":
                if (s.failReceiptWith) throw s.failReceiptWith;
                if (p[0] === REPL && repl) {
                  return {
                    transactionHash: REPL,
                    transactionIndex: "0x0",
                    blockHash: hash(0xb10c),
                    blockNumber: "0xa",
                    from: FROM,
                    to: repl.to,
                    cumulativeGasUsed: "0x5208",
                    gasUsed: "0x5208",
                    contractAddress: null,
                    logs: [],
                    logsBloom: `0x${"0".repeat(512)}`,
                    status: "0x1",
                    type: "0x0",
                    effectiveGasPrice: "0x1",
                  };
                }
                return null;
              case "eth_getTransactionByHash":
                if (p[0] === ORIG) return rpcTx(ORIG, TO, { value: 100n, block: null });
                if (p[0] === REPL && repl) return repl;
                return null;
              case "eth_getBlockByNumber":
                return {
                  number: "0xa",
                  hash: hash(0xb10c),
                  parentHash: hash(0x9),
                  timestamp: "0x1",
                  nonce: "0x0000000000000000",
                  gasLimit: "0x1",
                  gasUsed: "0x0",
                  size: "0x1",
                  uncles: [],
                  transactions: repl ? [repl] : [],
                };
              default:
                throw new Error(`unexpected rpc ${method}`);
            }
          },
        }),
      },
    });
  }

  it("replacement to expectedTo is followed; replacement elsewhere is diverted (control: same scenario, different `to`)", async () => {
    const followed = await confirmEvmTransactionConfirmations(
      configFor({ replacement: { to: TO, value: 100n, input: "0x1234" } }),
      ORIG,
      1,
      TO,
      hardhatChain.id,
    );
    assert.deepEqual(followed, { kind: "confirmed", hash: REPL });

    const diverted = await confirmEvmTransactionConfirmations(
      configFor({ replacement: { to: OTHER, value: 100n } }),
      ORIG,
      1,
      TO,
      hardhatChain.id,
    );
    assert.deepEqual(diverted, {
      kind: "diverted",
      originalHash: ORIG,
      replacementHash: REPL,
    });
  });

  it("cancel (self-send, value 0) → cancelled; reprice (same to/value/input) → followed", async () => {
    const cancelled = await confirmEvmTransactionConfirmations(
      configFor({ replacement: { to: FROM, value: 0n } }),
      ORIG,
      1,
      TO,
      hardhatChain.id,
    );
    assert.deepEqual(cancelled, { kind: "cancelled", originalHash: ORIG });

    const repriced = await confirmEvmTransactionConfirmations(
      configFor({ replacement: { to: TO, value: 100n } }),
      ORIG,
      1,
      TO,
      hardhatChain.id,
    );
    assert.deepEqual(repriced, { kind: "confirmed", hash: REPL });
  });

  it("an RPC failure is not a timeout: it propagates", async () => {
    await assert.rejects(
      confirmEvmTransactionConfirmations(
        configFor({ failReceiptWith: new Error("rpc exploded") }),
        ORIG,
        1,
        TO,
        hardhatChain.id,
      ),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof WaitForTransactionReceiptTimeoutError) &&
        /rpc exploded/.test(err.message),
    );
  });

  it("only WaitForTransactionReceiptTimeoutError maps to timeout (180 s wait elapses)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const pending = confirmEvmTransactionConfirmations(
        configFor({}),
        ORIG,
        1,
        TO,
        hardhatChain.id,
      );
      for (let i = 0; i < 20; i++) await Promise.resolve();
      t.mock.timers.tick(EVM_TX_CONFIRM_TIMEOUT_MS);
      assert.deepEqual(await pending, { kind: "timeout" });
    } finally {
      t.mock.timers.reset();
    }
  });

  it("source pins: expectedTo compare, timeout class only, explicit timeout, no catch-all", () => {
    const source = readFileSync(path.join(ROOT, EVM_TX_CONFIRM), "utf8");
    const depositFn = source.slice(
      source.indexOf("export async function confirmEvmTransactionConfirmations"),
    );
    assert.match(depositFn, /isAddressEqual\(to, expectedTo\)/);
    assert.match(depositFn, /divertedReplacement = replacement\.transaction\.hash/);
    assert.match(depositFn, /err instanceof WaitForTransactionReceiptTimeoutError/);
    assert.match(depositFn, /timeout:\s*EVM_TX_CONFIRM_TIMEOUT_MS/);
    assert.match(depositFn, /confirmations:\s*minConfirmations/);
    assert.match(depositFn, /reason === "cancelled"/);
    assert.match(depositFn, /reason === "repriced"/);
    assert.equal(/catch\s*\{\s*return \{ kind: "timeout" \}/.test(depositFn), false);
    assert.equal(/getPublicClient|getTransactionConfirmations/.test(source), false);
    assert.equal(/from "wagmi\/actions"/.test(source), false);

    // Plants: the broken forms are red.
    const noDivert = depositFn.replace(/isAddressEqual\(to, expectedTo\)/, "true");
    assert.doesNotMatch(noDivert, /isAddressEqual\(to, expectedTo\)/);
    const catchAll = 'try { await x(); } catch {\n    return { kind: "timeout" };\n  }';
    assert.match(catchAll, /catch\s*\{\s*return \{ kind: "timeout" \}/);
  });

  it("the write lifecycle never uses the deposit confirmation door", () => {
    const lifecycle = readFileSync(
      path.join(ROOT, "lib/web3/evm-write-lifecycle.ts"),
      "utf8",
    );
    assert.match(lifecycle, /confirmEvmTransaction/);
    assert.equal(/confirmEvmTransactionConfirmations/.test(lifecycle), false);
  });
});
