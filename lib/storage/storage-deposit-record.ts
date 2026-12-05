/**
 * Pending storage-deposit record — v2 key by Turbo balance identity.
 *
 * Key: serviceId + vm + payer (Base and Ethereum share one winc balance).
 * Each entry carries its own namespace and token for chain resolution.
 * Production store = localStorage. Injectable for tests.
 *
 * Reader answers three states: absent | record | unreadable.
 * Storage read failure is unreadable (never conflated with absent).
 * v1 `kargain:irys-deposit:` keys are deleted on probe / ensure.
 */

import { isHash } from "viem";

import { isWalletStandardSignatureBase58 } from "@/lib/web3/svm-write-adapter";
import type { StoragePaymentToken } from "@/lib/storage/storage-upload-plan";

export type StorageDepositEvmIntent = {
  kind: "intent";
  vm: "evm";
  namespace: number;
  token: StoragePaymentToken;
  amountBaseUnits: string;
  pendingNonce: number;
  createdAt: number;
};

export type StorageDepositSvmIntent = {
  kind: "intent";
  vm: "svm";
  namespace: number;
  token: StoragePaymentToken;
  amountBaseUnits: string;
  blockhash: string;
  lastValidBlockHeight: string;
  createdAt: number;
};

export type StorageDepositEvmSent = {
  kind: "sent";
  vm: "evm";
  namespace: number;
  token: StoragePaymentToken;
  amountBaseUnits: string;
  txHash: `0x${string}`;
  pendingNonce: number;
  createdAt: number;
};

export type StorageDepositSvmSent = {
  kind: "sent";
  vm: "svm";
  namespace: number;
  token: StoragePaymentToken;
  amountBaseUnits: string;
  signature: string;
  blockhash: string;
  lastValidBlockHeight: string;
  createdAt: number;
};

/** Non-blocking EVM watch after 30 min with empty pending view. */
export type StorageDepositEvmWatch = {
  kind: "watch";
  vm: "evm";
  namespace: number;
  token: StoragePaymentToken;
  amountBaseUnits: string;
  pendingNonce: number;
  createdAt: number;
  watchStartedAt: number;
};

export type StorageDepositRecord =
  | StorageDepositEvmIntent
  | StorageDepositSvmIntent
  | StorageDepositEvmSent
  | StorageDepositSvmSent
  | StorageDepositEvmWatch;

export type StorageDepositRecordRead =
  | { kind: "absent" }
  | { kind: "record"; record: StorageDepositRecord }
  | { kind: "unreadable" };

export type StorageDepositStoreGetResult =
  | { kind: "absent" }
  | { kind: "value"; value: string };

export type StorageDepositRecordStore = {
  /** Throws on storage failure — never swallows into absent. */
  getItem: (key: string) => StorageDepositStoreGetResult;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
  /** Optional enumeration for v1 key deletion (localStorage / memory). */
  keys?: () => string[];
};

const V2_PREFIX = "kargain:storage-deposit:v2:";
const V1_PREFIX = "kargain:irys-deposit:";
const PROBE_KEY = `${V2_PREFIX}__probe__`;

/** EVM intent becomes a non-blocking watch after this (ms). */
export const STORAGE_DEPOSIT_EVM_ABANDON_MS = 30 * 60 * 1000;

/** Watch entries pruned after this (ms). */
export const STORAGE_DEPOSIT_WATCH_PRUNE_MS = 30 * 24 * 60 * 60 * 1000;

export function storageDepositRecordKey(args: {
  serviceId: string;
  vm: "evm" | "svm";
  payer: string;
}): string {
  return `${V2_PREFIX}${args.serviceId}|${args.vm}:${args.payer}`;
}

export function createMemoryStorageDepositRecordStore(): StorageDepositRecordStore {
  const map = new Map<string, string>();
  return {
    getItem: (key) => {
      const value = map.get(key);
      if (value == null || value.length === 0) return { kind: "absent" };
      return { kind: "value", value };
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    keys: () => [...map.keys()],
  };
}

export function createLocalStorageStorageDepositRecordStore(): StorageDepositRecordStore {
  return {
    getItem: (key) => {
      if (typeof localStorage === "undefined") {
        throw new Error("deposit_record_storage_unavailable");
      }
      const value = localStorage.getItem(key);
      if (value == null || value.length === 0) return { kind: "absent" };
      return { kind: "value", value };
    },
    setItem: (key, value) => {
      if (typeof localStorage === "undefined") {
        throw new Error("deposit_record_unavailable");
      }
      localStorage.setItem(key, value);
    },
    removeItem: (key) => {
      try {
        if (typeof localStorage === "undefined") return;
        localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
    },
    keys: () => {
      if (typeof localStorage === "undefined") return [];
      const out: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k != null) out.push(k);
      }
      return out;
    },
  };
}

/**
 * Delete all v1 Irys deposit keys. Safe to call repeatedly.
 */
export function deleteV1IrysDepositKeys(store: StorageDepositRecordStore): void {
  const keys = store.keys?.() ?? [];
  for (const key of keys) {
    if (key.startsWith(V1_PREFIX)) {
      try {
        store.removeItem(key);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Prove the store can round-trip before any payment.
 * Also deletes leftover v1 keys.
 */
export function probeStorageDepositRecordStoreWritable(
  store: StorageDepositRecordStore,
): boolean {
  deleteV1IrysDepositKeys(store);
  const token = `probe:${Date.now()}`;
  try {
    store.setItem(PROBE_KEY, token);
    const read = store.getItem(PROBE_KEY);
    store.removeItem(PROBE_KEY);
    return read.kind === "value" && read.value === token;
  } catch {
    try {
      store.removeItem(PROBE_KEY);
    } catch {
      /* ignore */
    }
    return false;
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isPaymentToken(v: unknown): v is StoragePaymentToken {
  return v === "base-eth" || v === "ethereum" || v === "solana";
}

function parseRecord(parsed: unknown): StorageDepositRecord | null {
  if (parsed == null || typeof parsed !== "object") return null;
  const rec = parsed as Record<string, unknown>;
  if (
    !isNonEmptyString(rec.amountBaseUnits) ||
    typeof rec.createdAt !== "number" ||
    !Number.isFinite(rec.createdAt) ||
    typeof rec.namespace !== "number" ||
    !Number.isInteger(rec.namespace) ||
    !isPaymentToken(rec.token)
  ) {
    return null;
  }

  const kind = rec.kind;
  const vm = rec.vm;

  if (kind === "intent" && vm === "evm") {
    if (typeof rec.pendingNonce !== "number" || !Number.isInteger(rec.pendingNonce)) {
      return null;
    }
    return {
      kind: "intent",
      vm: "evm",
      namespace: rec.namespace,
      token: rec.token,
      amountBaseUnits: rec.amountBaseUnits,
      pendingNonce: rec.pendingNonce,
      createdAt: rec.createdAt,
    };
  }

  if (kind === "intent" && vm === "svm") {
    if (
      !isNonEmptyString(rec.blockhash) ||
      !isNonEmptyString(rec.lastValidBlockHeight) ||
      !/^\d+$/.test(rec.lastValidBlockHeight)
    ) {
      return null;
    }
    return {
      kind: "intent",
      vm: "svm",
      namespace: rec.namespace,
      token: rec.token,
      amountBaseUnits: rec.amountBaseUnits,
      blockhash: rec.blockhash,
      lastValidBlockHeight: rec.lastValidBlockHeight,
      createdAt: rec.createdAt,
    };
  }

  if (kind === "sent" && vm === "evm") {
    if (
      !isNonEmptyString(rec.txHash) ||
      !isHash(rec.txHash) ||
      typeof rec.pendingNonce !== "number" ||
      !Number.isInteger(rec.pendingNonce)
    ) {
      return null;
    }
    return {
      kind: "sent",
      vm: "evm",
      namespace: rec.namespace,
      token: rec.token,
      amountBaseUnits: rec.amountBaseUnits,
      txHash: rec.txHash,
      pendingNonce: rec.pendingNonce,
      createdAt: rec.createdAt,
    };
  }

  if (kind === "sent" && vm === "svm") {
    if (
      !isNonEmptyString(rec.signature) ||
      !isWalletStandardSignatureBase58(rec.signature) ||
      !isNonEmptyString(rec.blockhash) ||
      !isNonEmptyString(rec.lastValidBlockHeight) ||
      !/^\d+$/.test(rec.lastValidBlockHeight)
    ) {
      return null;
    }
    return {
      kind: "sent",
      vm: "svm",
      namespace: rec.namespace,
      token: rec.token,
      amountBaseUnits: rec.amountBaseUnits,
      signature: rec.signature,
      blockhash: rec.blockhash,
      lastValidBlockHeight: rec.lastValidBlockHeight,
      createdAt: rec.createdAt,
    };
  }

  if (kind === "watch" && vm === "evm") {
    if (
      typeof rec.pendingNonce !== "number" ||
      !Number.isInteger(rec.pendingNonce) ||
      typeof rec.watchStartedAt !== "number" ||
      !Number.isFinite(rec.watchStartedAt)
    ) {
      return null;
    }
    return {
      kind: "watch",
      vm: "evm",
      namespace: rec.namespace,
      token: rec.token,
      amountBaseUnits: rec.amountBaseUnits,
      pendingNonce: rec.pendingNonce,
      createdAt: rec.createdAt,
      watchStartedAt: rec.watchStartedAt,
    };
  }

  return null;
}

/**
 * Three-state reader. Only `absent` (or non-blocking watch alone) permits a new deposit.
 * Unparseable, invalid, or storage throw → `unreadable`.
 */
export function readStorageDepositRecord(
  store: StorageDepositRecordStore,
  key: string,
): StorageDepositRecordRead {
  let got: StorageDepositStoreGetResult;
  try {
    got = store.getItem(key);
  } catch {
    return { kind: "unreadable" };
  }
  if (got.kind === "absent") return { kind: "absent" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(got.value) as unknown;
  } catch {
    return { kind: "unreadable" };
  }
  const record = parseRecord(parsed);
  if (record == null) return { kind: "unreadable" };
  return { kind: "record", record };
}

export function writeStorageDepositRecord(
  store: StorageDepositRecordStore,
  key: string,
  record: StorageDepositRecord,
): boolean {
  try {
    store.setItem(key, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

export function clearStorageDepositRecord(
  store: StorageDepositRecordStore,
  key: string,
): void {
  try {
    store.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function isBlockingStorageDepositRecord(
  record: StorageDepositRecord,
): boolean {
  return record.kind === "intent" || record.kind === "sent";
}
