/**
 * Harness for the storage automaton port test (ADR 0017).
 *
 * Drives the REAL `ensureStorageCredit` and `runStorageUploadJob` (and the real
 * EVM port factory) through their ports against the simulated chain and the
 * simulated Turbo world. A crash is a throw right after a store mutation or an
 * external send; the next process life restarts from the persisted store and
 * the simulated world only.
 *
 * The owners are passed in ({@link PortOwners}) so the same scenarios run
 * against the product modules and against scratch copies with a planted defect.
 */

import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";

import { DataItem } from "@dha-team/arbundles/web";
import {
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import { getAddress } from "viem";

import {
  createMemoryStorageDepositRecordStore,
  type StorageDepositRecordStore,
} from "@/lib/storage/storage-deposit-record";
import type {
  StorageDepositDisclosure,
  StorageDepositEvmPorts,
  StorageDepositLockPort,
  StorageDepositPorts,
  StorageDepositSvmPorts,
  ensureStorageCredit,
} from "@/lib/storage/storage-deposit";
import type { createEvmStorageDepositPorts } from "@/lib/storage/storage-deposit-ports";
import {
  storageItemFromJson,
  type runStorageUploadJob,
  type StorageUploadCreditPath,
  type StorageUploadItem,
  type StorageUploadJobResult,
  type StorageUploadProgress,
} from "@/lib/storage/storage-upload";
import {
  planStorageUpload,
  STORAGE_BY_NAMESPACE,
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  type StorageUploadPlan,
} from "@/lib/storage/storage-upload-plan";
import type { TurboFetch } from "@/lib/storage/turbo-http";
import {
  svmActiveAccountFromAddress,
  type ActiveAccount,
} from "@/lib/web3/active-account";
import {
  commercialActive,
  COMMERCIAL_ACTIVE,
  type CommercialActiveStack,
} from "@/lib/web3/commercial-active";
import {
  createSimulatedTurboFetch,
  createSimulatedTurboWorld,
  creditSimulatedDeposit,
  creditSimulatedDepositOnce,
  setSimulatedPayer,
  type SimulatedTurboWorld,
} from "@/test/helpers/simulated-turbo";
import {
  SimChain,
  SVM_LIFETIME_BLOCKS,
  type ChainTx,
} from "@/test/helpers/storage-port-sim-chain";
import { createSimChainClient } from "@/test/helpers/storage-port-sim-rpc";
import {
  COMMON_SLUGS,
  EVM_ONLY_SLUGS,
  MODEL_CHAINS,
  MODEL_CREDIT_MODES,
  MODEL_SCENARIO_NAMES,
  RESIDUAL_SCENARIO_NAMES,
} from "@/test/helpers/storage-automaton-scenario-names";

export { MODEL_SCENARIO_NAMES, RESIDUAL_SCENARIO_NAMES };

// ---------------------------------------------------------------- owners

export type PortOwners = {
  ensureStorageCredit: typeof ensureStorageCredit;
  runStorageUploadJob: typeof runStorageUploadJob;
  createEvmStorageDepositPorts: typeof createEvmStorageDepositPorts;
};

// ---------------------------------------------------------------- scenarios

/** What the wallet does with the Nth send request (0-based). */
export type SendEvent =
  | "reject"
  /**
   * The tab closes while the wallet prompt is open. The wallet signed and holds
   * the transaction and broadcasts it after 6 / 14 blocks / after
   * {@link HOLD_LONG_BLOCKS}. `hold-never`: the request was never approved, nothing is held.
   */
  | "hold-short"
  | "hold-mid"
  | "hold-long"
  | "hold-never"
  /** Same-nonce replacement that still pays the deposit address. */
  | "speedup"
  /** Self-transfer at the same nonce replaces the deposit; the chain does not reorg. */
  | "cancel"
  /** Self-transfer at the same nonce mines first, then the chain reorgs back. */
  | "cancel-reorg"
  /** Another dApp transaction follows the deposit at the next nonce. */
  | "other-tx-after";

export type Scenario = {
  name: string;
  vm: "evm" | "svm";
  kind: "credit" | "job";
  /** Winc a `credit` scenario asks for. */
  requiredWinc?: bigint;
  /** Concurrent browser tabs sharing the store and the lock. */
  tabs?: 1 | 2;
  serviceConfirmations?: number;
  /** Confirmations before the service sees a transaction at all (default 0). */
  serviceLag?: number;
  creditMode?: "resubmit" | "background";
  initialBalanceWinc?: bigint;
  dupCharges?: boolean;
  uploadFailures?: Array<"before" | "after" | null>;
  submitFailures?: number;
  /** The wallet's answer to the 1st, 2nd, … send request. */
  sendEvents?: SendEvent[];
  /** Free bytes the service really holds for the payer. */
  freeBytes?: number;
  /** Free bytes the service advertises until a 402 teaches the truth. */
  freeAdvertised?: number;
  /** After the first life ends (crash, closed tab, give-up) the payer gets free bytes. */
  freeAfterFirst?: boolean;
  /** `job`: only the metadata item, no photos. */
  metaOnly?: boolean;
  /** `job`: blocks the job waits on a pending deposit before giving up (default 300). */
  depositWaitBlocks?: number;
  /** EVM: the wallet holds a signed dApp tx at the next nonce and broadcasts it later. */
  walletQueuedOther?: boolean;
  /** Credit arrives from elsewhere after the first pending answer. */
  fundAfterFirstPassWinc?: bigint;
  /** EVM: the wallet starts on another network, so the owner must switch it. */
  walletOnOtherChain?: boolean;
  /** Deposits allowed before the P6 bound is exceeded (default 1). */
  maxDeposits?: number;
  /**
   * When set on a `job` scenario, a successful run must report this
   * `creditPath` (free / existing balance / deposit this call).
   */
  expectCreditPath?: StorageUploadCreditPath;
};

// ---------------------------------------------------------------- world

const EVM_PAYER = "0x1111111111111111111111111111111111111111" as const;
const SVM_PAYER = "So11111111111111111111111111111111111111112";
const OTHER_EVM_CHAIN_ID = 1;
const DAPP = "0x2222222222222222222222222222222222222222";
const BLOCK_MS = 12_000;
const MAX_LIVES = 4;
const MAX_PASSES = 400;
const DEFAULT_DEPOSIT_WAIT_BLOCKS = 300;
/** `STORAGE_DEPOSIT_EVM_ABANDON_MS` (30 min) in blocks. */
const ABANDON_BLOCKS = 150;
/** Free bytes a payer gets once the first life is over. */
const FREE_BYTES_LATER = 10_000;
/**
 * Blocks a wallet holds a signed transaction. Short and mid stay inside the
 * abandon window; long ends just past it, after the owner declared the intent
 * not sent and sent another deposit (the model: 120 ticks against a 40-tick
 * window), yet inside the job's sleep budget.
 */
export const HOLD_LONG_BLOCKS = ABANDON_BLOCKS + 30;
const HOLD_BLOCKS: Record<"hold-short" | "hold-mid" | "hold-long", number> = {
  "hold-short": 6,
  "hold-mid": 14,
  "hold-long": HOLD_LONG_BLOCKS,
};
const MAX_USER_RETRIES = 3;
const MAX_SLEEPS = 250;
/** Blocks between a crash and the restart: right away, and after the chain moved on. */
export const RESTART_BLOCKS = [0, 3] as const;

export class Crash extends Error {
  constructor() {
    super("simulated process crash");
    this.name = "Crash";
  }
}

export type PropertyId = "P0" | "P1" | "P2" | "P3" | "P4" | "P5" | "P6";

export type Violation = { property: PropertyId; message: string };

type DepositLogEntry = {
  id: string;
  openBefore: string[];
  replacementOf?: string;
  amountBaseUnits: bigint;
  shortfallWinc: bigint;
};

type PostLogEntry = { life: number; id: string; owner: string; dataHash: string };

export type PortWorld = {
  sc: Scenario;
  stack: CommercialActiveStack;
  plan: StorageUploadPlan;
  account: Extract<ActiveAccount, { status: "connected" }>;
  payer: string;
  chain: SimChain;
  turbo: SimulatedTurboWorld;
  store: StorageDepositRecordStore;
  crash: { at: number; count: number; dead: boolean };
  /** The death was a closed tab, not an injected crash: injection stays armed. */
  tabClosed: boolean;
  /** What `/account/free` answers until a 402; null = the truth. */
  freeAdvertised: number | null;
  freeAppliedLater: boolean;
  life: number;
  crashes: number;
  chargedBeforeCrash: boolean;
  sendCount: number;
  approvals: number;
  switchCalls: number;
  lastDisclosure: StorageDepositDisclosure | null;
  funded: boolean;
  deposits: DepositLogEntry[];
  posts: PostLogEntry[];
  signCalls: number[];
  integrity: string[];
  failure: string | null;
  result: StorageUploadJobResult | null;
  /** Progress events from the upload job (credit_wait / photos / metadata). */
  progress: StorageUploadProgress[];
};

/** The SVM storage plan needs an RPC url configured; no request is ever made to it. */
export function ensureSvmRpcEnv(): () => void {
  if (process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim()) return () => {};
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL = "http://sim.invalid/never-contacted";
  return () => {
    delete process.env.NEXT_PUBLIC_SOLANA_RPC_URL;
  };
}

function commercialStackFor(vm: "evm" | "svm"): CommercialActiveStack {
  if (vm === "svm") {
    const stack = commercialActive(STORAGE_SOLANA_DEVNET_NAMESPACE);
    if (stack == null || stack.vm !== "svm") throw new Error("no SVM storage stack");
    return stack;
  }
  for (const stack of Object.values(COMMERCIAL_ACTIVE)) {
    if (stack.vm === "evm" && STORAGE_BY_NAMESPACE[Number(stack.namespace)] != null) {
      return stack;
    }
  }
  throw new Error("no EVM storage stack");
}

function accountFor(
  stack: CommercialActiveStack,
  sc: Scenario,
): PortWorld["account"] {
  if (stack.vm === "evm") {
    return {
      status: "connected",
      vm: "evm",
      address: EVM_PAYER,
      namespace: stack.namespace,
      chainId: sc.walletOnOtherChain ? OTHER_EVM_CHAIN_ID : Number(stack.namespace),
    };
  }
  return svmActiveAccountFromAddress(SVM_PAYER);
}

function createPortWorld(sc: Scenario, crashAt: number): PortWorld {
  const stack = commercialStackFor(sc.vm);
  const planned = planStorageUpload(stack);
  if (!planned.ok) throw new Error(`storage plan refused: ${planned.cause}`);
  const plan = planned.plan;
  const account = accountFor(stack, sc);
  const payer = account.vm === "evm" ? getAddress(account.address) : account.address;

  const turbo = createSimulatedTurboWorld({
    addresses: { [plan.paymentToken]: plan.pinnedDepositAddress },
    paymentBase: plan.paymentBase,
    uploadBase: plan.uploadBase,
    gatewayBase: plan.readGateways[0]!,
    initialFreeBytes: 0,
    // A signed item is more than the model's 80 bytes: the service's per-item free ceiling is lifted.
    freeMaxItemBytes: 1_000_000,
    serviceConfirmations: sc.serviceConfirmations ?? 1,
    dupCharges: sc.dupCharges ?? false,
  });
  turbo.uploadFailures = [...(sc.uploadFailures ?? [])];
  turbo.submitFailuresLeft = sc.submitFailures ?? 0;
  setSimulatedPayer(turbo, payer);
  // Payer free tier (GET /account/free and user-signed POST free check).
  if ((sc.freeBytes ?? 0) > 0) {
    turbo.freeRemaining.set(payer.toLowerCase(), sc.freeBytes!);
  }
  if ((sc.initialBalanceWinc ?? 0n) > 0n) {
    creditSimulatedDeposit(
      turbo,
      plan.paymentToken,
      payer,
      sc.initialBalanceWinc! / turbo.config.netWincPerBase,
    );
  }

  const chain = new SimChain(sc.vm);
  if (sc.walletQueuedOther) {
    chain.broadcastEvm({
      from: payer,
      to: DAPP,
      value: 0n,
      nonce: chain.walletNonce(payer),
      heldUntil: chain.height + 6,
    });
  }

  return {
    sc,
    stack,
    plan,
    account,
    payer,
    chain,
    turbo,
    store: createMemoryStorageDepositRecordStore(),
    crash: { at: crashAt, count: 0, dead: false },
    tabClosed: false,
    freeAdvertised: sc.freeAdvertised ?? null,
    freeAppliedLater: false,
    life: 0,
    crashes: 0,
    chargedBeforeCrash: false,
    sendCount: 0,
    approvals: 0,
    switchCalls: 0,
    lastDisclosure: null,
    funded: false,
    deposits: [],
    posts: [],
    signCalls: [],
    integrity: [],
    failure: null,
    result: null,
    progress: [],
  };
}

function guard(w: PortWorld): void {
  if (w.crash.dead) throw new Crash();
}

/** Count one persistent mutation; the Nth one kills the process right after it. */
function mutated(w: PortWorld): void {
  w.crash.count += 1;
  if (w.crash.count === w.crash.at) {
    w.crash.dead = true;
    w.chargedBeforeCrash = w.turbo.charged.size > 0;
    throw new Crash();
  }
}

function nowMs(w: PortWorld): number {
  return w.chain.height * BLOCK_MS;
}

function syncTurbo(w: PortWorld): void {
  const lag = w.sc.serviceLag ?? 0;
  for (const tx of w.chain.txs) {
    const conf = w.chain.confirmations(tx);
    if (tx.status === "mined" && conf >= lag) {
      w.turbo.txs.set(tx.id, {
        hash: tx.id,
        from: tx.from,
        to: tx.to,
        value: tx.value,
        confirmations: conf,
        status: "success",
      });
    } else {
      w.turbo.txs.delete(tx.id);
    }
  }
}

function advance(w: PortWorld, blocks: number): void {
  for (let i = 0; i < blocks; i++) {
    w.chain.mine();
    syncTurbo(w);
    if ((w.sc.creditMode ?? "resubmit") === "background") {
      for (const id of w.turbo.pendingSeen) {
        const tx = w.turbo.txs.get(id);
        if (tx != null && tx.confirmations >= w.turbo.config.serviceConfirmations) {
          creditSimulatedDepositOnce(w.turbo, w.plan.paymentToken, tx);
        }
      }
    }
  }
}

function isDepositTx(w: PortWorld, tx: ChainTx): boolean {
  return (
    tx.from.toLowerCase() === w.payer.toLowerCase() &&
    tx.to === w.plan.pinnedDepositAddress
  );
}

function depositOpen(w: PortWorld, tx: ChainTx): boolean {
  if (!isDepositTx(w, tx)) return false;
  if (tx.status === "mempool" || tx.status === "held") return true;
  return tx.status === "mined" && !w.turbo.credited.has(tx.id);
}

function logDeposit(
  w: PortWorld,
  tx: ChainTx,
  extra: { amountBaseUnits: bigint; shortfallWinc: bigint; replacementOf?: string },
): void {
  w.deposits.push({
    id: tx.id,
    openBefore: w.chain.txs
      .filter((t) => t !== tx && depositOpen(w, t))
      .map((t) => t.id),
    ...extra,
  });
}

// ---------------------------------------------------------------- ports

function createMutex(): StorageDepositLockPort {
  const tails = new Map<string, Promise<unknown>>();
  return {
    request: async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      const prev = tails.get(name) ?? Promise.resolve();
      let release: () => void = () => {};
      const mine = new Promise<void>((resolve) => {
        release = resolve;
      });
      tails.set(name, prev.then(() => mine));
      await prev;
      try {
        return await run();
      } finally {
        release();
      }
    },
  };
}

function guardedStore(w: PortWorld): StorageDepositRecordStore {
  const isProbe = (key: string): boolean => key.endsWith("__probe__");
  return {
    getItem: (key) => {
      guard(w);
      return w.store.getItem(key);
    },
    setItem: (key, value) => {
      guard(w);
      w.store.setItem(key, value);
      if (!isProbe(key)) mutated(w);
    },
    removeItem: (key) => {
      guard(w);
      w.store.removeItem(key);
      if (!isProbe(key)) mutated(w);
    },
    keys: () => {
      guard(w);
      return w.store.keys?.() ?? [];
    },
  };
}

function rejection(vm: "evm" | "svm"): unknown {
  return vm === "evm"
    ? Object.assign(new Error("User rejected the request."), { code: 4001 })
    : { name: "WalletSignAndInjectionRejectedError", error: "rejected" };
}

function takeWalletEvent(w: PortWorld): SendEvent | null {
  const ev = w.sc.sendEvents?.[w.sendCount] ?? null;
  w.sendCount += 1;
  return ev;
}

/** The browser tab dies in the wallet prompt: this life ends, crash injection stays armed. */
function closeTab(w: PortWorld): never {
  w.crash.dead = true;
  w.tabClosed = true;
  throw new Crash();
}

function holdBlocks(ev: SendEvent | null): number | null {
  return ev === "hold-short" || ev === "hold-mid" || ev === "hold-long"
    ? HOLD_BLOCKS[ev]
    : null;
}

function consumeApproval(w: PortWorld): void {
  if (w.approvals <= 0) {
    w.integrity.push("a deposit was sent without the user approving its disclosure");
    return;
  }
  w.approvals -= 1;
}

function evmPorts(w: PortWorld, owners: PortOwners): StorageDepositEvmPorts {
  const ns = Number(w.stack.namespace);
  const client = createSimChainClient({
    chain: w.chain,
    chainId: ns,
    guard: () => guard(w),
  });
  const real = owners.createEvmStorageDepositPorts({
    getClient: () => client,
    switchChain: async () => {
      guard(w);
      w.switchCalls += 1;
    },
    sendNative: async ({ chainId, to, value }) => {
      guard(w);
      await Promise.resolve();
      guard(w);
      if (chainId !== ns) w.integrity.push(`deposit sent on chain ${chainId}, not ${ns}`);
      if (to !== w.plan.pinnedDepositAddress) {
        w.integrity.push(`deposit sent to ${to}, not the pinned address`);
      }
      const ev = takeWalletEvent(w);
      if (ev === "reject") {
        w.approvals = 0;
        throw rejection("evm");
      }
      // Never approved: the tab closed with the prompt open, nothing was signed.
      if (ev === "hold-never") closeTab(w);
      consumeApproval(w);
      const shortfallWinc = w.lastDisclosure?.shortfallWinc ?? 0n;
      const held = holdBlocks(ev);
      const tx = w.chain.broadcastEvm({
        from: w.payer,
        to,
        value,
        heldUntil: held == null ? undefined : w.chain.height + held,
      });
      logDeposit(w, tx, { amountBaseUnits: value, shortfallWinc });
      // Signed and held by the wallet; the tab is gone before it learns the hash.
      if (held != null) closeTab(w);
      if (ev === "other-tx-after") {
        w.chain.broadcastEvm({ from: w.payer, to: DAPP, value: 0n });
      }
      if (ev === "cancel" || ev === "cancel-reorg") {
        const repl = w.chain.broadcastEvm({
          from: w.payer,
          to: w.payer,
          value: 0n,
          nonce: tx.nonce,
          priority: 1,
        });
        if (ev === "cancel-reorg") w.chain.reorgs.push({ repl, orig: tx, done: false });
      } else if (ev === "speedup") {
        const repl = w.chain.broadcastEvm({
          from: w.payer,
          to,
          value,
          nonce: tx.nonce,
          priority: 1,
        });
        logDeposit(w, repl, {
          amountBaseUnits: value,
          shortfallWinc,
          replacementOf: tx.id,
        });
      }
      mutated(w);
      return tx.id as `0x${string}`;
    },
  });
  return {
    ...real,
    readAccountKind: async () => {
      guard(w);
      return { ok: true, kind: "eoa" };
    },
  };
}

function svmPorts(w: PortWorld): StorageDepositSvmPorts {
  const decodeTransfer = (wire: Uint8Array) => {
    const tx = getTransactionDecoder().decode(wire);
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (!("instructions" in msg)) {
      throw new Error("unexpected transaction message version");
    }
    const ix = msg.instructions[0];
    if (ix == null) throw new Error("deposit transaction has no instruction");
    const bytes = ix.data ?? new Uint8Array(0);
    const data = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    );
    const fromIndex = ix.accountIndices?.[0];
    const toIndex = ix.accountIndices?.[1];
    if (fromIndex == null || toIndex == null) {
      throw new Error("transfer accounts missing");
    }
    return {
      blockhash: String(msg.lifetimeToken),
      from: String(msg.staticAccounts[fromIndex]),
      to: String(msg.staticAccounts[toIndex]),
      lamports: data.getBigUint64(4, true),
    };
  };
  return {
    signAndSend: {
      signAndSendTransaction: async ({ transaction }) => {
        guard(w);
        await Promise.resolve();
        guard(w);
        const decoded = decodeTransfer(transaction);
        if (decoded.to !== w.plan.pinnedDepositAddress) {
          w.integrity.push(`deposit sent to ${decoded.to}, not the pinned address`);
        }
        const ev = takeWalletEvent(w);
        if (ev === "reject") {
          w.approvals = 0;
          throw rejection("svm");
        }
        if (ev === "hold-never") closeTab(w);
        consumeApproval(w);
        const held = holdBlocks(ev);
        const tx = w.chain.broadcastSvm({
          from: decoded.from,
          to: decoded.to,
          value: decoded.lamports,
          blockhash: decoded.blockhash,
          lastValid: w.chain.height + SVM_LIFETIME_BLOCKS,
          heldUntil: held == null ? undefined : w.chain.height + held,
        });
        logDeposit(w, tx, {
          amountBaseUnits: decoded.lamports,
          shortfallWinc: w.lastDisclosure?.shortfallWinc ?? 0n,
        });
        if (held != null) closeTab(w);
        mutated(w);
        // The wallet returns the 64 raw signature bytes; the chain id is their base58.
        return new Uint8Array(getBase58Encoder().encode(tx.id));
      },
    },
    fetchBlockhash: async () => {
      guard(w);
      await Promise.resolve();
      guard(w);
      return {
        ok: true,
        value: {
          blockhash: w.chain.blockhashAt(w.chain.height),
          lastValidBlockHeight: BigInt(w.chain.height + SVM_LIFETIME_BLOCKS),
        },
      };
    },
    confirmFinalized: {
      confirmSubmission: async (submission) => {
        guard(w);
        await Promise.resolve();
        guard(w);
        const tx = w.chain.get(submission.signature);
        const signature = submission.signature;
        if (tx?.status === "mined" && tx.minedAt != null) {
          return tx.minedAt <= w.chain.finalizedHeight()
            ? { kind: "landed_ok", signature, slot: BigInt(tx.minedAt) }
            : { kind: "status_unknown", signature };
        }
        if (
          (tx == null || tx.status === "dropped") &&
          BigInt(w.chain.finalizedHeight()) > submission.lastValidBlockHeight
        ) {
          return {
            kind: "expired",
            signature,
            lastValidBlockHeight: submission.lastValidBlockHeight,
            observedBlockHeight: BigInt(w.chain.finalizedHeight()),
          };
        }
        return { kind: "status_unknown", signature };
      },
    },
    readFinalizedBlockHeight: async () => {
      guard(w);
      await Promise.resolve();
      guard(w);
      return BigInt(w.chain.finalizedHeight());
    },
    findDepositSignature: async ({ payer, blockhash, to, lamports, excluded }) => {
      guard(w);
      await Promise.resolve();
      guard(w);
      const found = w.chain.txs.find(
        (t) =>
          t.status === "mined" &&
          t.from === payer &&
          t.to === to &&
          t.value === lamports &&
          t.blockhash === blockhash &&
          !excluded.includes(t.id),
      );
      return found == null ? { kind: "none" } : { kind: "found", signature: found.id };
    },
  };
}

type Life = { ports: StorageDepositPorts };

function makeLife(
  w: PortWorld,
  owners: PortOwners,
  mutex: StorageDepositLockPort,
): Life {
  const simFetch = createSimulatedTurboFetch(w.turbo);
  const fetchImpl: TurboFetch = async (input, init) => {
    guard(w);
    await Promise.resolve();
    guard(w);
    syncTurbo(w);
    const method = (init?.method ?? "GET").toUpperCase();
    const isUploadPost = method === "POST" && /\/tx\/[^/?]+$/.test(input);
    if (isUploadPost && init?.body instanceof Uint8Array) {
      try {
        const item = new DataItem(Buffer.from(init.body));
        w.posts.push({
          life: w.life,
          id: item.id,
          owner: item.owner,
          dataHash: createHash("sha256").update(item.rawData).digest("hex"),
        });
      } catch {
        /* not a data item */
      }
    }
    // The free tier is advisory: the service may advertise bytes it no longer holds.
    if (method === "GET" && w.freeAdvertised != null && /\/account\/free\?/.test(input)) {
      const text = JSON.stringify({ bytesRemaining: Number(w.freeAdvertised) });
      return {
        status: 200,
        text: async () => text,
        arrayBuffer: async () => new TextEncoder().encode(text).slice().buffer as ArrayBuffer,
      };
    }
    const res = await simFetch(input, init);
    if (isUploadPost && res.status === 402) w.freeAdvertised = null;
    if (method === "POST") mutated(w);
    return res;
  };

  const base: StorageDepositPorts = {
    approveDeposit: async (disclosure) => {
      guard(w);
      await Promise.resolve();
      guard(w);
      if (disclosure.recipient !== w.plan.pinnedDepositAddress) {
        w.integrity.push("disclosure names a recipient other than the pinned address");
      }
      if (disclosure.amountBaseUnits <= 0n) {
        w.integrity.push("disclosure amount is not positive");
      }
      w.lastDisclosure = disclosure;
      w.approvals += 1;
      return true;
    },
    store: guardedStore(w),
    locks: {
      request: async (name, run) => {
        guard(w);
        return mutex.request(name, async () => {
          guard(w);
          return run();
        });
      },
    },
    fetchImpl,
    now: () => nowMs(w),
  };
  const ports: StorageDepositPorts =
    w.sc.vm === "evm"
      ? { ...base, evm: evmPorts(w, owners) }
      : { ...base, svm: svmPorts(w) };
  return { ports };
}

// ---------------------------------------------------------------- signer

/**
 * An ed25519 user signer (valid signatures, as the service verifies them),
 * counted per life. Stable key per world so free-tier accounting can tell it
 * apart from throwaway photo keys (also type 2).
 */
function userSigner(w: PortWorld) {
  let keys = (w as { userSignerKeys?: ReturnType<typeof generateKeyPairSync> })
    .userSignerKeys;
  if (keys == null) {
    keys = generateKeyPairSync("ed25519");
    (w as { userSignerKeys?: ReturnType<typeof generateKeyPairSync> }).userSignerKeys =
      keys;
  }
  const { privateKey, publicKey } = keys;
  const jwk = publicKey.export({ format: "jwk" });
  const publicKeyBytes = Buffer.from(jwk.x as string, "base64url");
  // Register with the simulated Turbo so type-2 user items are not treated as
  // fresh throwaway wallets with a full free lifetime.
  (w.turbo as { userOwnerB64?: string }).userOwnerB64 =
    publicKeyBytes.toString("base64url");
  return {
    publicKey: publicKeyBytes,
    signatureType: 2,
    signatureLength: 64,
    ownerLength: 32,
    sign: async (message: Uint8Array) => {
      guard(w);
      w.signCalls[w.life] = (w.signCalls[w.life] ?? 0) + 1;
      return new Uint8Array(nodeSign(null, Buffer.from(message), privateKey));
    },
  };
}

// ---------------------------------------------------------------- drivers

const PHOTOS: StorageUploadItem[] = [
  { data: new TextEncoder().encode("photo-front"), contentType: "image/jpeg" },
  { data: new TextEncoder().encode("photo-rear"), contentType: "image/jpeg" },
];

class UserRetry extends Error {}

function causeOf(err: unknown): { deposit?: string; upload?: string } {
  const rec = (err ?? {}) as { depositCause?: unknown; uploadCause?: unknown };
  return {
    deposit: typeof rec.depositCause === "string" ? rec.depositCause : undefined,
    upload: typeof rec.uploadCause === "string" ? rec.uploadCause : undefined,
  };
}

async function driveCredit(
  w: PortWorld,
  owners: PortOwners,
  life: Life,
): Promise<void> {
  const required = w.sc.requiredWinc ?? 3_000n;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const r = await owners.ensureStorageCredit({
      stack: w.stack,
      account: w.account,
      plan: w.plan,
      requiredWinc: required,
      ports: life.ports,
    });
    guard(w);
    if (r.kind === "ok") return;
    if (r.kind === "refused") {
      if (r.cause === "wallet_rejected") throw new UserRetry(r.cause);
      throw new Error(
        `ensureStorageCredit refused: ${r.cause}${r.detail ? ` (${r.detail})` : ""}`,
      );
    }
    // `pending` (wait) and `retry` (re-decide after a negative clear) both loop.
    if (!w.funded && w.sc.fundAfterFirstPassWinc != null) {
      w.funded = true;
      creditSimulatedDeposit(
        w.turbo,
        w.plan.paymentToken,
        w.payer,
        w.sc.fundAfterFirstPassWinc / w.turbo.config.netWincPerBase,
      );
    }
    advance(w, 1);
  }
  throw new Error("ensureStorageCredit still pending after the pass bound");
}

async function driveJob(
  w: PortWorld,
  owners: PortOwners,
  life: Life,
): Promise<void> {
  const startedAt = nowMs(w);
  const depositWaitMs =
    (w.sc.depositWaitBlocks ?? DEFAULT_DEPOSIT_WAIT_BLOCKS) * BLOCK_MS;
  let sleeps = 0;
  try {
    w.result = await owners.runStorageUploadJob({
      session: {
        stack: w.stack,
        plan: w.plan,
        account: w.account,
        depositPorts: life.ports,
      },
      photos: w.sc.metaOnly ? [] : PHOTOS,
      buildItems: (photoUris) => [
        storageItemFromJson({ name: "listing", photos: photoUris }),
      ],
      onProgress: (p) => {
        w.progress.push(p);
      },
      ports: {
        sleep: async () => {
          guard(w);
          sleeps += 1;
          if (sleeps > MAX_SLEEPS) {
            throw new Error(`job still waiting after ${MAX_SLEEPS} sleeps`);
          }
          advance(w, 1);
        },
        now: () => nowMs(w),
        createSigner: async () => {
          guard(w);
          return { ok: true, signer: userSigner(w) };
        },
        depositWaitMs,
      },
    });
  } catch (err) {
    if (w.crash.dead) throw err;
    const c = causeOf(err);
    if (c.deposit === "wallet_rejected") throw new UserRetry("wallet_rejected");
    if (c.upload === "deposit_wait_timeout") {
      const waited = nowMs(w) - startedAt;
      if (waited >= depositWaitMs) throw new UserRetry("deposit_wait_timeout");
      throw new Error(
        `job gave up on a pending deposit after ${waited} ms, before the ${depositWaitMs} ms wait it owes`,
      );
    }
    throw err;
  }
  guard(w);
}

async function runLife(w: PortWorld, owners: PortOwners): Promise<void> {
  const mutex = createMutex();
  const tabs = w.sc.tabs ?? 1;
  const runTab = async (): Promise<void> => {
    const life = makeLife(w, owners, mutex);
    if (w.sc.kind === "credit") await driveCredit(w, owners, life);
    else await driveJob(w, owners, life);
  };
  const settled = await Promise.allSettled(
    Array.from({ length: tabs }, () => runTab()),
  );
  for (const s of settled) if (s.status === "rejected") throw s.reason;
}

/** Quiesce: the chain and the service settle, then two resolve-only passes. */
async function settleAll(w: PortWorld, owners: PortOwners): Promise<void> {
  // A wallet that still holds a signed transaction broadcasts it eventually.
  for (let i = 0; i < 1_000 && w.chain.txs.some((t) => t.status === "held"); i++) {
    advance(w, 1);
  }
  advance(w, 200);
  for (let i = 0; i < 2; i++) {
    const life = makeLife(w, owners, createMutex());
    await owners.ensureStorageCredit({
      stack: w.stack,
      account: w.account,
      plan: w.plan,
      requiredWinc: 0n,
      ports: life.ports,
    });
    advance(w, 20);
  }
}

export type RunReport = {
  scenario: string;
  crashAt: number;
  /** Blocks that pass between the crash and the restart. */
  restartBlocks: number;
  mutations: number;
  crashes: number;
  violations: Violation[];
  /** What the world looked like at the end. */
  summary: string;
};

export async function runScenario(
  owners: PortOwners,
  sc: Scenario,
  crashAt: number,
  restartBlocks = 0,
): Promise<RunReport> {
  const w = createPortWorld(sc, crashAt);
  let userRetries = 0;
  for (let life = 0; life < MAX_LIVES + MAX_USER_RETRIES; life++) {
    w.life = life;
    // The payer gets free bytes once the first life is over.
    if (life > 0 && w.sc.freeAfterFirst && !w.freeAppliedLater) {
      w.freeAppliedLater = true;
      w.freeAdvertised = null;
      w.turbo.freeRemaining.set(w.payer.toLowerCase(), FREE_BYTES_LATER);
    }
    try {
      await runLife(w, owners);
      guard(w);
      break;
    } catch (err) {
      if (w.crash.dead) {
        w.crash.dead = false;
        // An injected crash is spent; a closed tab leaves the injection armed.
        if (!w.tabClosed) w.crash.at = -1;
        w.tabClosed = false;
        w.crashes += 1;
        w.approvals = 0;
        advance(w, restartBlocks);
        continue;
      }
      if (err instanceof UserRetry && userRetries < MAX_USER_RETRIES) {
        userRetries += 1;
        advance(w, 2);
        continue;
      }
      w.failure = err instanceof Error ? err.message : String(err);
      break;
    }
  }
  w.crash.at = -1;
  w.crash.dead = false;
  try {
    await settleAll(w, owners);
  } catch (err) {
    w.integrity.push(`settle failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    scenario: sc.name,
    crashAt,
    restartBlocks,
    mutations: w.crash.count,
    crashes: w.crashes,
    violations: checkProperties(w),
    summary: summarize(w),
  };
}

function summarize(w: PortWorld): string {
  const mined = w.chain.txs.filter((t) => isDepositTx(w, t) && t.status === "mined");
  return [
    `deposits mined ${mined.length}`,
    `credited ${mined.filter((t) => w.turbo.credited.has(t.id)).length}`,
    `items charged ${w.turbo.charged.size}`,
    `lives ${w.crashes + 1}`,
    w.failure != null ? `failure: ${w.failure}` : "done",
  ].join(", ");
}

// ---------------------------------------------------------------- properties

export function checkProperties(w: PortWorld): Violation[] {
  const v: Violation[] = [];
  const add = (property: PropertyId, message: string): void => {
    v.push({ property, message });
  };
  for (const m of w.integrity) add("P0", m);
  if (w.sc.walletOnOtherChain && w.switchCalls === 0) {
    add("P0", "the wallet was on another network and the owner never asked to switch");
  }

  // P1: no deposit sent while an earlier one was still open, both ending mined.
  for (const d of w.deposits) {
    if (d.replacementOf != null) continue;
    if (w.chain.get(d.id)?.status !== "mined") continue;
    for (const h of d.openBefore) {
      if (w.chain.get(h)?.status === "mined") {
        add("P1", `double payment: ${h} was open when ${d.id} was sent; both mined`);
      }
    }
  }

  // P2: every mined deposit is credited, and credits what it was approved for.
  for (const tx of w.chain.txs) {
    if (isDepositTx(w, tx) && tx.status === "mined" && !w.turbo.credited.has(tx.id)) {
      add("P2", `lost funds: ${tx.id} mined, never credited`);
    }
  }
  for (const d of w.deposits) {
    const credit = d.amountBaseUnits * w.turbo.config.netWincPerBase;
    if (d.replacementOf == null && d.shortfallWinc > 0n && credit < d.shortfallWinc) {
      add(
        "P2",
        `deposit ${d.id} credits ${credit} winc, below the ${d.shortfallWinc} winc shortfall it was approved for`,
      );
    }
  }

  // P3: no item charged twice.
  for (const [id, n] of w.turbo.charged) {
    if (n > 1) add("P3", `double charge: ${id} charged ${n} times`);
  }

  // P4: liveness.
  if (w.failure != null) add("P4", `not done: ${w.failure}`);

  // P5: signed ids stay stable and resolve.
  const idsByItem = new Map<string, Set<string>>();
  for (const p of w.posts) {
    const key = `${p.life}|${p.owner}|${p.dataHash}`;
    const ids = idsByItem.get(key) ?? new Set<string>();
    ids.add(p.id);
    idsByItem.set(key, ids);
  }
  for (const [key, ids] of idsByItem) {
    if (ids.size > 1) {
      add(
        "P5",
        `one item posted under ${ids.size} ids in life ${key.split("|")[0]}: ${[...ids].join(", ")}`,
      );
    }
  }
  if (w.sc.kind === "job") {
    const items = w.sc.metaOnly ? 1 : 2;
    const bound = items * (w.sc.tabs ?? 1);
    w.signCalls.forEach((n, life) => {
      if (n > bound) {
        add("P5", `life ${life} signed ${n} times; the job has ${items} items in ${w.sc.tabs ?? 1} tab(s)`);
      }
    });
    if (w.failure == null && w.result != null) {
      const bare = (u: string): string => u.replace(/^ar:\/\//, "");
      for (const id of [...w.result.photoUris, ...w.result.uris].map(bare)) {
        if (!w.turbo.stored.has(id) && !w.turbo.served.has(id)) {
          add("P5", `returned id ${id} is not held by the service`);
        }
      }
      const metaUri = w.result.uris[0];
      const meta = metaUri != null ? w.turbo.served.get(bare(metaUri)) : undefined;
      if (meta == null) {
        add("P5", "metadata item is not served");
      } else {
        const refs = (
          JSON.parse(new TextDecoder().decode(meta.data)) as { photos: string[] }
        ).photos;
        if (JSON.stringify(refs) !== JSON.stringify(w.result.photoUris)) {
          add(
            "P5",
            `metadata references ${refs.join(",")}, job returned ${w.result.photoUris.join(",")}`,
          );
        }
        for (const ref of refs) {
          if (!w.turbo.served.has(bare(ref))) {
            add("P5", `metadata references ${ref}, which the service does not serve`);
          }
        }
      }
      // Baseline (no crash restart): creditPath must match the scenario's path.
      // After a crash, a later life may meet paid winc from credit already on
      // the service from a deposit sent before the restart.
      const expected = w.sc.expectCreditPath;
      if (
        expected != null &&
        w.crashes === 0 &&
        w.result.creditPath !== expected
      ) {
        add(
          "P5",
          `creditPath=${w.result.creditPath}, expected ${expected}`,
        );
      }
      // Background credit: ordered credit_wait sequence while the deposit
      // confirms on-chain, then while the service acknowledges/credits.
      if (
        w.crashes === 0 &&
        w.sc.kind === "job" &&
        (w.sc.creditMode ?? "resubmit") === "background" &&
        (w.sc.expectCreditPath ?? "deposited") === "deposited" &&
        !w.sc.metaOnly &&
        (w.sc.initialBalanceWinc ?? 0n) === 0n
      ) {
        const waits = w.progress.filter((p) => p.kind === "credit_wait");
        if (waits.length === 0) {
          add(
            "P4",
            "background credit emitted no credit_wait progress while the deposit was pending",
          );
        } else {
          if (waits.some((p) => p.txId == null || p.txId.length === 0)) {
            add("P4", "credit_wait after send must carry the deposit tx id");
          }
          // Ordered sequence: chain_confirmation* then optional service_*.
          // Background may credit in the same tick as confirmation (no service
          // wait); service-lag / slow submit must not reverse the order.
          const seq = waits.map((p) => p.awaited);
          let phase: "chain" | "service" = "chain";
          for (const a of seq) {
            if (phase === "chain") {
              if (a === "chain_confirmation") continue;
              if (
                a === "service_acknowledgement" ||
                a === "service_not_seen"
              ) {
                phase = "service";
                continue;
              }
              add("P4", `credit_wait sequence unexpected awaited ${a} (${seq.join("→")})`);
              break;
            }
            if (
              a !== "service_acknowledgement" &&
              a !== "service_not_seen"
            ) {
              add(
                "P4",
                `credit_wait sequence reversed after service: ${seq.join("→")}`,
              );
              break;
            }
          }
        }
      }
    }
  }

  // P6: deposit bound.
  const minedDeposits = w.chain.txs.filter(
    (t) => isDepositTx(w, t) && t.status === "mined",
  ).length;
  const bound = (w.sc.maxDeposits ?? 1) + (w.chargedBeforeCrash ? 1 : 0);
  if (minedDeposits > bound) {
    add("P6", `too many deposits: ${minedDeposits} mined, bound ${bound}`);
  }
  return v;
}

/** Throws an AssertionError listing the violations — the suite's red signal. */
export function assertNoViolations(report: RunReport): void {
  if (report.violations.length === 0) return;
  // One line per violated property: its first violation and how many there were.
  const byProperty = new Map<PropertyId, Violation[]>();
  for (const x of report.violations) {
    byProperty.set(x.property, [...(byProperty.get(x.property) ?? []), x]);
  }
  const shown = [...byProperty].map(
    ([property, list]) =>
      `${property} ${list[0]!.message}${list.length > 1 ? ` (+${list.length - 1})` : ""}`,
  );
  const err = new Error(
    `${report.scenario} crash@${report.crashAt}+${report.restartBlocks}blocks: ${shown.join("; ")}`,
  );
  err.name = "AssertionError";
  throw err;
}

// ---------------------------------------------------------------- scenarios

/** The model's BASE: the service needs 3 confirmations and sees a transaction at once. */
const BASE: Pick<Scenario, "serviceConfirmations" | "serviceLag"> = {
  serviceConfirmations: 3,
  serviceLag: 0,
};

/** What each model slug changes on top of BASE, in the port's terms. */
const SLUG_CONFIG: Record<
  (typeof COMMON_SLUGS)[number] | (typeof EVM_ONLY_SLUGS)[number],
  Partial<Scenario>
> = {
  plain: { expectCreditPath: "deposited" },
  "service-lag": { serviceLag: 2 },
  "submit-5xx": { submitFailures: 3 },
  "partial-balance": { initialBalanceWinc: 100n },
  "enough-balance": {
    initialBalanceWinc: 10_000n,
    maxDeposits: 0,
    expectCreditPath: "credit",
  },
  "reject-then-ok": { sendEvents: ["reject"] },
  "tab-closed-in-prompt": { sendEvents: ["hold-short"] },
  "tab-closed-never-sent": { sendEvents: ["hold-never"] },
  // Both tabs must reach the deposit lock together, which signing a job would
  // desynchronize; so this row drives the deposit owner directly. Two jobs
  // sharing one balance are not the model's question (each tops up what it saw).
  "two-tabs": { kind: "credit", tabs: 2, maxDeposits: 2 },
  "free-after-first": { freeAfterFirst: true },
  "upload-lost-ack": { uploadFailures: ["after"] },
  "upload-lost-ack-dupcharge": { uploadFailures: ["after"], dupCharges: true },
  "upload-net-before": { uploadFailures: ["before", "before"] },
  "free-tier-revoked": { freeAdvertised: 10_000, freeBytes: 0, maxDeposits: 2 },
  "meta-only-free": {
    metaOnly: true,
    freeBytes: 10_000,
    maxDeposits: 0,
    expectCreditPath: "free",
  },
  // The service needs longer than the job waits; free bytes arrive meanwhile.
  "slow-service-then-free": {
    serviceConfirmations: 60,
    depositWaitBlocks: 20,
    metaOnly: true,
    freeAfterFirst: true,
  },
  "tab-closed-mid": { sendEvents: ["hold-mid"] },
  speedup: { sendEvents: ["speedup"] },
  cancel: { sendEvents: ["cancel"] },
  "cancel-then-reorg": { sendEvents: ["cancel-reorg"] },
  "closed-with-wallet-queued-tx": {
    walletQueuedOther: true,
    sendEvents: ["hold-short"],
  },
};

function modelScenario(
  vm: "evm" | "svm",
  creditMode: "resubmit" | "background",
  slug: keyof typeof SLUG_CONFIG,
): Scenario {
  return {
    name: `${vm}/${creditMode}/${slug}`,
    vm,
    // The model drives every row through its upload session, so every row runs the upload job.
    kind: "job",
    creditMode,
    ...BASE,
    ...SLUG_CONFIG[slug],
  };
}

/** The ADR model's matrix under the model's names: 76 scenarios. */
export const MODEL_SCENARIOS: Scenario[] = MODEL_CHAINS.flatMap((vm) =>
  MODEL_CREDIT_MODES.flatMap((creditMode) =>
    ([...COMMON_SLUGS, ...(vm === "evm" ? EVM_ONLY_SLUGS : [])] as const).map((slug) =>
      modelScenario(vm, creditMode, slug),
    ),
  ),
);

/** Scenarios of the port's own seams, which the model has no counterpart for. */
export const PORT_ONLY_SCENARIOS: Scenario[] = [
  {
    name: "evm/port/wallet-on-another-network",
    vm: "evm",
    kind: "credit",
    ...BASE,
    walletOnOtherChain: true,
  },
  ...(["evm", "svm"] as const).map(
    (vm): Scenario => ({
      name: `${vm}/port/enough-after-open-deposit`,
      vm,
      kind: "credit",
      ...BASE,
      fundAfterFirstPassWinc: 10_000n,
    }),
  ),
];

/** Design scenarios: the model's matrix plus the port's own seams. */
export const SCENARIOS: Scenario[] = [...MODEL_SCENARIOS, ...PORT_ONLY_SCENARIOS];

/**
 * Residual risk the design does not close: the wallet holds a signed EVM
 * transaction and broadcasts it after the abandon window, next to the deposit
 * sent in between. Reported red (P1), never design-green.
 */
export const RESIDUAL_SCENARIOS: Scenario[] = [
  {
    ...modelScenario("evm", "resubmit", "plain"),
    name: "evm/resubmit/tab-closed-late-broadcast(residual)",
    sendEvents: ["hold-long"],
    maxDeposits: 2,
  },
];

// ---------------------------------------------------------------- sweep

export type SweepResult = {
  scenario: string;
  runs: number;
  red: RunReport[];
};

/**
 * One baseline run counts the mutations, then one run per crash point.
 * `stopWhen` ends the sweep at the first red run it accepts (mutant kill).
 */
export async function sweepScenario(
  owners: PortOwners,
  sc: Scenario,
  stopWhen?: (report: RunReport) => boolean,
): Promise<SweepResult> {
  const out: SweepResult = { scenario: sc.name, runs: 0, red: [] };
  const baseline = await runScenario(owners, sc, -1);
  out.runs += 1;
  if (baseline.violations.length > 0) {
    out.red.push(baseline);
    if (stopWhen?.(baseline)) return out;
  }
  for (let at = 1; at <= baseline.mutations; at++) {
    for (const restartBlocks of RESTART_BLOCKS) {
      const r = await runScenario(owners, sc, at, restartBlocks);
      out.runs += 1;
      if (r.violations.length > 0) {
        out.red.push(r);
        if (stopWhen?.(r)) return out;
      }
    }
  }
  return out;
}

/**
 * The first red run that shows `property`: every scenario without a crash
 * first, then the crash sweeps. `null` means the defect survived.
 */
export async function findRedRun(
  owners: PortOwners,
  property: PropertyId,
): Promise<RunReport | null> {
  const shows = (r: RunReport): boolean =>
    r.violations.some((v) => v.property === property);
  for (const sc of SCENARIOS) {
    const r = await runScenario(owners, sc, -1);
    if (shows(r)) return r;
  }
  for (const sc of SCENARIOS) {
    const swept = await sweepScenario(owners, sc, shows);
    const hit = swept.red.find(shows);
    if (hit != null) return hit;
  }
  return null;
}
