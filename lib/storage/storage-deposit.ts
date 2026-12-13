/**
 * Sole storage-deposit owner (ADR 0017 Decision 5).
 *
 * The user's wallet signs and sends a native transfer straight to the pinned
 * Turbo deposit address; this module only prepares it, records it, resolves it
 * and reports the user's own tx id to Turbo (a free POST that moves no money).
 *
 * Rules enforced here:
 * - Entries are keyed by service + vm + payer (the Turbo balance identity);
 *   each entry carries its own namespace and token.
 * - Critical section runs under Web Locks; without Web Locks it refuses.
 * - Intent is written before the wallet prompt (EVM pending nonce; SVM
 *   blockhash + lastValidBlockHeight, injected into the transfer).
 * - Negative decisions (cancelled, diverted, expired) are made only on
 *   finalized evidence — the ports own that contract.
 * - Submit answers: credited → clear; failed → clear + notice naming the
 *   plan-row credit holder and full tx id; protocol → keep + refuse;
 *   pending / not found / unavailable → keep and resubmit. Balance never
 *   clears an entry.
 * - Amount = ceil(shortfall × 11/10 / net rate) with a forward quote that must
 *   return at least the shortfall; the deposit target must equal the pinned
 *   address.
 * - No SDK fund(), no topUp, no x-paid-by, no silent payment: the user
 *   approves every deposit through {@link StorageDepositPorts.approveDeposit}.
 *
 * Chain access (EVM + SVM) comes only from injected ports.
 */

import { getAddress, isAddress, isAddressEqual } from "viem";

import {
  clearStorageDepositRecord,
  createLocalStorageStorageDepositRecordStore,
  isBlockingStorageDepositRecord,
  probeStorageDepositRecordStoreWritable,
  readStorageDepositRecord,
  STORAGE_DEPOSIT_EVM_ABANDON_MS,
  STORAGE_DEPOSIT_WATCH_PRUNE_MS,
  storageDepositRecordKey,
  writeStorageDepositRecord,
  type StorageDepositEvmIntent,
  type StorageDepositEvmSent,
  type StorageDepositEvmWatch,
  type StorageDepositRecord,
  type StorageDepositRecordStore,
  type StorageDepositSvmIntent,
  type StorageDepositSvmSent,
} from "@/lib/storage/storage-deposit-record";
import type { StorageUploadPlan } from "@/lib/storage/storage-upload-plan";
import type { StoragePaymentToken } from "@/lib/storage/storage-service-rows";
import { storageServiceRow } from "@/lib/storage/storage-service-rows";
import {
  turboGetBalance,
  turboGetInfo,
  turboGetPriceToken,
  turboSubmitDeposit,
  type TurboFetch,
} from "@/lib/storage/turbo-http";
import {
  evmSwitchChainAvailability,
  type ActiveAccount,
} from "@/lib/web3/active-account";
import {
  evmChainOf,
  requireEvmCommercialActive,
  type CommercialActiveStack,
  type Eip155ChainId,
  type SvmCommercialActiveStack,
} from "@/lib/web3/commercial-active";
import type {
  FetchSvmLatestBlockhashResult,
} from "@/lib/web3/svm-rpc";
import {
  sendSvmNativeTransfer,
  type SvmSignAndSendPort,
} from "@/lib/web3/svm-write-adapter";
import type {
  SvmConfirmOutcome,
  SvmTxConfirmPort,
} from "@/lib/web3/svm-tx-confirm";
import {
  txWriteAvailability,
  txWriteGuardRefusalCopy,
  type TxWriteGuardPayload,
} from "@/lib/web3/tx-write-availability";
import {
  isWalletRejection,
  walletRejectionCopy,
} from "@/lib/web3/wallet-rejection";
import {
  readAccountKind,
  type ReadAccountKindResult,
} from "@/lib/web3/wallet-account";

/** Deposit amount buffer: shortfall × 11/10 (ADR 0017 Decision 5). */
export const STORAGE_DEPOSIT_AMOUNT_NUMERATOR = 11n;
export const STORAGE_DEPOSIT_AMOUNT_DENOMINATOR = 10n;

/** Reference amounts for the net-rate probe (base units of the chain's native token). */
export const EVM_REFERENCE_AMOUNT_BASE_UNITS = 10n ** 15n;
export const SVM_REFERENCE_AMOUNT_BASE_UNITS = 10n ** 8n;

/** Forward-quote correction rounds before the owner refuses by name. */
const QUOTE_MAX_ROUNDS = 6;

/** Replacement hops followed in one resolve pass. */
const EVM_REPLACEMENT_MAX_HOPS = 4;

// ---------------------------------------------------------------- causes

/** Refusals — the deposit did not start (or could not be tracked). */
export type StorageDepositCause =
  | "deposit_record_unavailable"
  | "deposit_record_unreadable"
  | "deposit_lock_unavailable"
  | "deposit_contract_wallet"
  | "deposit_write_unavailable"
  | "deposit_send_failed"
  | "deposit_target_mismatch"
  | "deposit_service_unavailable"
  | "deposit_quote_unavailable"
  | "deposit_disclosure_missing"
  | "deposit_declined"
  | "wallet_rejected"
  /** Submit acknowledgement was not a recognised Turbo shape; entry kept. */
  | "deposit_ack_protocol";

/** Non-blocking outcomes of resolving an earlier entry. */
export type StorageDepositNoticeCause =
  | "deposit_cancelled"
  | "deposit_expired"
  | "deposit_landed_error"
  | "deposit_failed";

export type StorageDepositNotice =
  | {
      cause: Exclude<StorageDepositNoticeCause, "deposit_failed">;
      txId?: string;
    }
  | {
      cause: "deposit_failed";
      txId: string;
      /** Plan-row credit holder (`StorageServiceRow.creditHolderName`). */
      creditHolderName: string;
    };

/** Causes whose copy names the plan-row credit holder. */
type StorageDepositCreditHolderCause =
  | "deposit_record_unreadable"
  | "deposit_ack_protocol";

export function storageDepositCauseCopy(
  cause: "deposit_record_unreadable",
  opts: { creditHolderName: string; txId?: string },
): string;
export function storageDepositCauseCopy(
  cause: "deposit_ack_protocol",
  opts: { creditHolderName: string; txId: string },
): string;
export function storageDepositCauseCopy(
  cause: Exclude<StorageDepositCause, StorageDepositCreditHolderCause>,
  opts?: { txId?: string },
): string;
export function storageDepositCauseCopy(
  cause: StorageDepositCause,
  opts?: { txId?: string; creditHolderName?: string },
): string {
  switch (cause) {
    case "deposit_record_unavailable":
      return "Storage deposit could not be tracked in this browser. Enable site storage and try again.";
    case "deposit_record_unreadable": {
      const holder = opts!.creditHolderName!;
      if (opts?.txId != null && opts.txId.length > 0) {
        return `The previous storage deposit's status cannot be read. Take transaction ${opts.txId} to ${holder}. Do not deposit again until this is resolved.`;
      }
      return `The previous storage deposit's status cannot be read. Take the deposit details to ${holder}. Do not deposit again until this is resolved.`;
    }
    case "deposit_lock_unavailable":
      return "This browser cannot coordinate storage deposits across tabs. Use a current browser to upload.";
    case "deposit_contract_wallet":
      return "Smart contract wallets cannot deposit for storage. Switch to a standard wallet (EOA) for upload.";
    case "deposit_write_unavailable":
      return "Connect a wallet on a supported network to pay for storage.";
    case "deposit_send_failed":
      return "The storage deposit transaction could not be sent. Try again.";
    case "deposit_target_mismatch":
      return "The storage service reported a deposit address that differs from the one this app trusts. Nothing was sent.";
    case "deposit_service_unavailable":
      return "The storage service is not answering. Nothing was sent. Try again in a minute.";
    case "deposit_quote_unavailable":
      return "The storage service could not quote this deposit. Nothing was sent. Try again in a minute.";
    case "deposit_disclosure_missing":
      return "The deposit cannot be shown for approval here. Nothing was sent.";
    case "deposit_declined":
      return "Storage deposit was not approved. Nothing was sent.";
    case "wallet_rejected":
      return walletRejectionCopy();
    case "deposit_ack_protocol": {
      const holder = opts!.creditHolderName!;
      const txId = opts!.txId!;
      return `${holder} gave an unexpected answer for this deposit. The deposit was sent; do not send another. Take transaction ${txId} to ${holder}.`;
    }
    default: {
      const _exhaustive: never = cause;
      return _exhaustive;
    }
  }
}

export function storageDepositNoticeCopy(notice: StorageDepositNotice): string {
  switch (notice.cause) {
    case "deposit_cancelled":
      return "The previous storage deposit was cancelled or replaced in the wallet. Nothing was credited.";
    case "deposit_expired":
      return "The previous storage deposit did not land. Nothing was charged except the network fee.";
    case "deposit_landed_error":
      return "The previous storage deposit failed on-chain. Nothing was credited.";
    case "deposit_failed": {
      const { creditHolderName: holder, txId } = notice;
      return `${holder} could not credit a deposit. Take transaction ${txId} to ${holder}.`;
    }
    default: {
      const _exhaustive: never = notice;
      return _exhaustive;
    }
  }
}

export class StorageDepositRefusal extends Error {
  readonly depositCause: StorageDepositCause;
  readonly guard?: TxWriteGuardPayload;
  readonly txId?: string;
  readonly creditHolderName?: string;

  constructor(
    depositCause: "deposit_record_unreadable",
    opts: {
      creditHolderName: string;
      txId?: string;
      detail?: string;
      guard?: TxWriteGuardPayload;
    },
  );
  constructor(
    depositCause: "deposit_ack_protocol",
    opts: {
      creditHolderName: string;
      txId: string;
      detail?: string;
      guard?: TxWriteGuardPayload;
    },
  );
  constructor(
    depositCause: Exclude<StorageDepositCause, StorageDepositCreditHolderCause>,
    opts?: {
      detail?: string;
      guard?: TxWriteGuardPayload;
      txId?: string;
      creditHolderName?: string;
    },
  );
  constructor(
    depositCause: StorageDepositCause,
    opts?: {
      detail?: string;
      guard?: TxWriteGuardPayload;
      txId?: string;
      creditHolderName?: string;
    },
  ) {
    super(opts?.detail ?? depositCause);
    this.name = "StorageDepositRefusal";
    this.depositCause = depositCause;
    if (opts?.guard != null) this.guard = opts.guard;
    if (opts?.txId != null) this.txId = opts.txId;
    if (opts?.creditHolderName != null) {
      this.creditHolderName = opts.creditHolderName;
    }
  }
}

export function isStorageDepositRefusal(
  err: unknown,
): err is StorageDepositRefusal {
  return err instanceof StorageDepositRefusal;
}

/**
 * Thrown by a send port when the failure provably happened before the wallet
 * signed or broadcast anything (e.g. gas estimation). The owner then clears
 * the intent. Any other non-rejection error leaves the intent open: the wallet
 * may have broadcast.
 */
export class StorageDepositNotBroadcast extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "StorageDepositNotBroadcast";
  }
}

export function formatStorageDepositError(err: unknown): string | null {
  if (isWalletRejection(err)) return walletRejectionCopy();
  if (isStorageDepositRefusal(err)) {
    if (err.depositCause === "deposit_write_unavailable" && err.guard != null) {
      return txWriteGuardRefusalCopy(err.guard);
    }
    if (err.depositCause === "deposit_record_unreadable") {
      return storageDepositCauseCopy("deposit_record_unreadable", {
        creditHolderName: err.creditHolderName!,
        ...(err.txId != null ? { txId: err.txId } : {}),
      });
    }
    if (err.depositCause === "deposit_ack_protocol") {
      return storageDepositCauseCopy("deposit_ack_protocol", {
        creditHolderName: err.creditHolderName!,
        txId: err.txId!,
      });
    }
    return storageDepositCauseCopy(err.depositCause, {
      ...(err.txId != null ? { txId: err.txId } : {}),
    });
  }
  return null;
}

// ---------------------------------------------------------------- ports

/** What the user must see before the wallet prompt (ADR 0017 Decision 10). */
export type StorageDepositDisclosure = {
  serviceId: StorageUploadPlan["serviceId"];
  vm: "evm" | "svm";
  namespace: number;
  token: StoragePaymentToken;
  payer: string;
  /** The pinned deposit address — the Turbo recipient. */
  recipient: string;
  /** Native-token base units that will leave the wallet. */
  amountBaseUnits: bigint;
  /** Credit still missing for this job, in winc. */
  shortfallWinc: bigint;
  /** Credit is held by Turbo under the payer's own address. */
  creditHeldByService: true;
  /** Turbo credits are not refundable or exchangeable. */
  refundable: false;
};

export type StorageDepositLockPort = {
  request: <T>(name: string, run: () => Promise<T>) => Promise<T>;
};

export type EvmDepositIntentSearch =
  | { kind: "found"; hash: `0x${string}` }
  | {
      kind: "none";
      /** True only when the RPC pending view has nothing for the payer. */
      pendingViewEmpty: boolean;
    }
  | { kind: "unavailable" };

export type EvmDepositConfirm =
  | { kind: "landed"; hash: `0x${string}` }
  | { kind: "pending" }
  /** Finalized replacement still paying the pinned target ≥ amount. */
  | { kind: "replaced"; hash: `0x${string}` }
  /** Finalized tx at the nonce is not a matching deposit. */
  | { kind: "cancelled" }
  /** Finalized receipt with failed status. */
  | { kind: "reverted" };

export type StorageDepositEvmPorts = {
  switchChain: (chainId: Eip155ChainId) => Promise<void>;
  readAccountKind?: (
    chainId: number,
    address: `0x${string}`,
  ) => Promise<ReadAccountKindResult>;
  /** RPC `pending` transaction count of the payer. */
  readPendingNonce: (args: {
    chainId: number;
    payer: `0x${string}`;
  }) => Promise<number>;
  /** Wallet send of a native transfer. Rejection throws a wallet rejection. */
  sendNative: (args: {
    chainId: number;
    to: `0x${string}`;
    value: bigint;
  }) => Promise<`0x${string}`>;
  /**
   * Payer's tx at nonce ≥ `fromNonce` with `to` and `value` equal, not in `excluded`.
   * Implementation: binary search on `getTransactionCount` by block, then that block's txs.
   */
  findDepositTx: (args: {
    chainId: number;
    payer: `0x${string}`;
    fromNonce: number;
    to: `0x${string}`;
    value: bigint;
    excluded: readonly `0x${string}`[];
  }) => Promise<EvmDepositIntentSearch>;
  /**
   * `landed`: receipt success at one confirmation. `replaced` / `cancelled` /
   * `reverted`: only when the deciding tx is in a `finalized` block.
   */
  confirm: (args: {
    chainId: number;
    payer: `0x${string}`;
    txHash: `0x${string}`;
    to: `0x${string}`;
    minValue: bigint;
  }) => Promise<EvmDepositConfirm>;
};

export type SvmDepositIntentSearch =
  | { kind: "found"; signature: string }
  | { kind: "none" }
  | { kind: "unavailable" };

export type StorageDepositSvmPorts = {
  signAndSend: SvmSignAndSendPort;
  /** Blockhash + lastValidBlockHeight for the intent; injected into the transfer. */
  fetchBlockhash: () => Promise<FetchSvmLatestBlockhashResult>;
  /** Success only at `finalized`. */
  confirmFinalized: SvmTxConfirmPort;
  /** Block height at `finalized` commitment. */
  readFinalizedBlockHeight: () => Promise<bigint>;
  /** Payer signature whose transaction used `blockhash` and transfers `lamports` to `to`. */
  findDepositSignature: (args: {
    payer: string;
    blockhash: string;
    to: string;
    lamports: bigint;
    excluded: readonly string[];
  }) => Promise<SvmDepositIntentSearch>;
};

export type StorageDepositPorts = {
  evm?: StorageDepositEvmPorts;
  svm?: StorageDepositSvmPorts;
  /** Required: no deposit is ever sent without the user approving this disclosure. */
  approveDeposit?: (disclosure: StorageDepositDisclosure) => Promise<boolean>;
  store?: StorageDepositRecordStore;
  /** Defaults to Web Locks; absent Web Locks → `deposit_lock_unavailable`. */
  locks?: StorageDepositLockPort;
  fetchImpl?: TurboFetch;
  now?: () => number;
};

/** Web Locks adapter, or null when the browser has none. */
export function defaultStorageDepositLock(): StorageDepositLockPort | null {
  if (typeof navigator === "undefined" || navigator.locks == null) return null;
  const locks = navigator.locks;
  return {
    request: async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      let result: { value: T } | null = null;
      await locks.request(name, { mode: "exclusive" }, async () => {
        result = { value: await run() };
      });
      if (result == null) throw new Error("lock callback did not run");
      return (result as { value: T }).value;
    },
  };
}

// ---------------------------------------------------------------- results

/**
 * How `ensureStorageCredit` met the required winc on an `ok` pass.
 * - `balance` — existing Turbo credit already covered the requirement
 * - `deposit` — this payer sent a deposit this call, or resolve credited an
 *   open entry during the call (`creditedTransaction`)
 */
export type StorageCreditMetBy = "balance" | "deposit";

/**
 * Why a `pending` credit result is still open — the upload job surfaces this
 * as a credit-wait progress state (ADR 0017: wait holding signed bytes).
 */
export type StorageCreditAwaited =
  | "chain_confirmation"
  | "service_acknowledgement"
  | "service_not_seen";

export type StorageCreditResult =
  | { kind: "ok"; notices: StorageDepositNotice[]; metBy: StorageCreditMetBy }
  | {
      kind: "pending";
      notices: StorageDepositNotice[];
      /** An earlier deposit is still resolving; the caller waits and asks again. */
      txId?: string;
      /** What must happen before credit can be treated as met. */
      awaited: StorageCreditAwaited;
    }
  | {
      /**
       * This call already sent once; the entry then cleared without credit.
       * The upload job calls `ensureStorageCredit` again (fresh disclosure) —
       * never a second send inside the same call.
       */
      kind: "retry";
      notices: StorageDepositNotice[];
    }
  | {
      kind: "refused";
      cause: StorageDepositCause;
      detail?: string;
      guard?: TxWriteGuardPayload;
      txId?: string;
      creditHolderName: string;
      notices: StorageDepositNotice[];
    };

// ---------------------------------------------------------------- math

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

export function depositTargetAddressesEqual(
  pinned: string,
  reported: string,
): boolean {
  return isAddress(pinned) && isAddress(reported)
    ? isAddressEqual(pinned, reported)
    : pinned === reported;
}

/** ceil(shortfall × 11/10) in winc. */
export function bufferedShortfallWinc(shortfallWinc: bigint): bigint {
  return ceilDiv(
    shortfallWinc * STORAGE_DEPOSIT_AMOUNT_NUMERATOR,
    STORAGE_DEPOSIT_AMOUNT_DENOMINATOR,
  );
}

type QuoteResult =
  | { ok: true; amountBaseUnits: bigint }
  | { ok: false; cause: "deposit_service_unavailable" | "deposit_quote_unavailable" };

/**
 * ceil(buffered shortfall / net rate), where the net rate is the service's own
 * quote after fees. A forward quote of the final amount must return at least
 * the shortfall; otherwise the amount is corrected, within a bounded number of
 * rounds.
 */
export async function quoteStorageDepositAmount(args: {
  paymentBase: string;
  token: StoragePaymentToken;
  vm: "evm" | "svm";
  shortfallWinc: bigint;
  fetchImpl?: TurboFetch;
}): Promise<QuoteResult> {
  if (args.shortfallWinc <= 0n) {
    return { ok: false, cause: "deposit_quote_unavailable" };
  }
  const reference =
    args.vm === "evm"
      ? EVM_REFERENCE_AMOUNT_BASE_UNITS
      : SVM_REFERENCE_AMOUNT_BASE_UNITS;
  const refQuote = await turboGetPriceToken({
    paymentBase: args.paymentBase,
    token: args.token,
    amountBaseUnits: reference,
    fetchImpl: args.fetchImpl,
  });
  if (refQuote.kind === "unavailable" || refQuote.kind === "protocol") {
    return { ok: false, cause: "deposit_service_unavailable" };
  }
  if (refQuote.winc <= 0n) {
    return { ok: false, cause: "deposit_quote_unavailable" };
  }

  const target = bufferedShortfallWinc(args.shortfallWinc);
  let amount = ceilDiv(target * reference, refQuote.winc);
  if (amount <= 0n) amount = 1n;

  for (let round = 0; round < QUOTE_MAX_ROUNDS; round++) {
    const forward = await turboGetPriceToken({
      paymentBase: args.paymentBase,
      token: args.token,
      amountBaseUnits: amount,
      fetchImpl: args.fetchImpl,
    });
    if (forward.kind === "unavailable" || forward.kind === "protocol") {
      return { ok: false, cause: "deposit_service_unavailable" };
    }
    if (forward.winc >= args.shortfallWinc) {
      return { ok: true, amountBaseUnits: amount };
    }
    const scaled =
      forward.winc > 0n ? ceilDiv(amount * target, forward.winc) : amount * 2n;
    amount = scaled > amount ? scaled : amount + 1n;
  }
  return { ok: false, cause: "deposit_quote_unavailable" };
}

// ---------------------------------------------------------------- entries

/** Store-loaded entry before resolve — no keep reason yet. */
type LoadedSlot = { key: string; record: StorageDepositRecord };

/**
 * Kept entry after resolve. `awaited` comes from `Resolved.keep` so a
 * `pending` result always names its reason from an open slot (by construction).
 */
type Slot = {
  key: string;
  record: StorageDepositRecord;
  awaited: StorageCreditAwaited;
};

type Ctx = {
  stack: CommercialActiveStack;
  plan: StorageUploadPlan;
  payer: string;
  primaryKey: string;
  store: StorageDepositRecordStore;
  ports: StorageDepositPorts;
  now: number;
  notices: StorageDepositNotice[];
  /** Tx ids already owned by an entry — an intent never claims one twice. */
  claimed: Set<string>;
  /** True when resolve cleared an entry via `creditedTransaction` this call. */
  creditedThisCall: boolean;
};

function recordTxId(record: StorageDepositRecord): string | null {
  if (record.kind !== "sent") return null;
  return record.vm === "evm" ? record.txHash : record.signature;
}

function watchSlotKey(
  primaryKey: string,
  record: StorageDepositEvmWatch,
): string {
  return `${primaryKey}|watch|${record.createdAt}|${record.pendingNonce}`;
}

/** Every service token has a pin (PinnedDepositAddresses); never null. */
function pinnedFor(plan: StorageUploadPlan, token: StoragePaymentToken): string {
  return storageServiceRow(plan.serviceId).pinnedDepositAddresses[token];
}

/** User-facing name of who holds credit after a deposit (plan service row). */
function creditHolderNameFor(plan: StorageUploadPlan): string {
  return storageServiceRow(plan.serviceId).creditHolderName;
}

function persist(
  store: StorageDepositRecordStore,
  key: string,
  record: StorageDepositRecord,
): void {
  if (!writeStorageDepositRecord(store, key, record)) {
    throw new StorageDepositRefusal("deposit_record_unavailable");
  }
}

function loadSlots(
  store: StorageDepositRecordStore,
  primaryKey: string,
  creditHolderName: string,
): LoadedSlot[] {
  const slots: LoadedSlot[] = [];
  const primary = readStorageDepositRecord(store, primaryKey);
  if (primary.kind === "unreadable") {
    throw new StorageDepositRefusal("deposit_record_unreadable", {
      creditHolderName,
    });
  }
  if (primary.kind === "record") {
    slots.push({ key: primaryKey, record: primary.record });
  }
  let keys: string[];
  try {
    keys = store.keys?.() ?? [];
  } catch {
    throw new StorageDepositRefusal("deposit_record_unreadable", {
      creditHolderName,
    });
  }
  const prefix = `${primaryKey}|watch|`;
  for (const key of keys.filter((k) => k.startsWith(prefix)).sort()) {
    const read = readStorageDepositRecord(store, key);
    if (read.kind === "unreadable") {
      throw new StorageDepositRefusal("deposit_record_unreadable", {
        creditHolderName,
      });
    }
    if (read.kind === "record") slots.push({ key, record: read.record });
  }
  return slots;
}

type Resolved =
  | {
      kind: "keep";
      record: StorageDepositRecord;
      awaited: StorageCreditAwaited;
    }
  | { kind: "clear" };

/** Intent / watch → sent when the chain shows the deposit; otherwise a decision. */
async function resolveIntent(
  ctx: Ctx,
  record:
    | StorageDepositEvmIntent
    | StorageDepositEvmWatch
    | StorageDepositSvmIntent,
  commit: (next: StorageDepositRecord) => void,
): Promise<Resolved> {
  const to = pinnedFor(ctx.plan, record.token);

  if (record.vm === "evm") {
    const evm = ctx.ports.evm;
    // Missing ports: this session cannot observe the chain — keep.
    // Pinned `to` is type-guaranteed at the service-row boundary.
    if (evm == null || !isAddress(ctx.payer)) {
      return { kind: "keep", record, awaited: "chain_confirmation" };
    }
    let search: EvmDepositIntentSearch;
    try {
      search = await evm.findDepositTx({
        chainId: record.namespace,
        payer: getAddress(ctx.payer),
        fromNonce: record.pendingNonce,
        to: getAddress(to),
        value: BigInt(record.amountBaseUnits),
        excluded: [...ctx.claimed] as `0x${string}`[],
      });
    } catch {
      return { kind: "keep", record, awaited: "chain_confirmation" };
    }
    if (search.kind === "found") {
      ctx.claimed.add(search.hash);
      const sent: StorageDepositEvmSent = {
        kind: "sent",
        vm: "evm",
        namespace: record.namespace,
        token: record.token,
        amountBaseUnits: record.amountBaseUnits,
        txHash: search.hash,
        pendingNonce: record.pendingNonce,
        createdAt: record.createdAt,
      };
      commit(sent);
      return resolveSent(ctx, sent, commit);
    }
    if (
      search.kind === "none" &&
      record.kind === "intent" &&
      search.pendingViewEmpty &&
      ctx.now - record.createdAt > STORAGE_DEPOSIT_EVM_ABANDON_MS
    ) {
      return {
        kind: "keep",
        record: {
          kind: "watch",
          vm: "evm",
          namespace: record.namespace,
          token: record.token,
          amountBaseUnits: record.amountBaseUnits,
          pendingNonce: record.pendingNonce,
          createdAt: record.createdAt,
          watchStartedAt: ctx.now,
        },
        awaited: "chain_confirmation",
      };
    }
    return { kind: "keep", record, awaited: "chain_confirmation" };
  }

  // SVM intent: not-sent only when the finalized height is past lastValid.
  const svm = ctx.ports.svm;
  if (svm == null || record.namespace !== Number(ctx.stack.namespace)) {
    return { kind: "keep", record, awaited: "chain_confirmation" };
  }
  let height: bigint;
  let search: SvmDepositIntentSearch;
  try {
    height = await svm.readFinalizedBlockHeight();
    search = await svm.findDepositSignature({
      payer: ctx.payer,
      blockhash: record.blockhash,
      to,
      lamports: BigInt(record.amountBaseUnits),
      excluded: [...ctx.claimed],
    });
  } catch {
    return { kind: "keep", record, awaited: "chain_confirmation" };
  }
  if (search.kind === "found") {
    ctx.claimed.add(search.signature);
    const sent: StorageDepositSvmSent = {
      kind: "sent",
      vm: "svm",
      namespace: record.namespace,
      token: record.token,
      amountBaseUnits: record.amountBaseUnits,
      signature: search.signature,
      blockhash: record.blockhash,
      lastValidBlockHeight: record.lastValidBlockHeight,
      createdAt: record.createdAt,
    };
    commit(sent);
    return resolveSent(ctx, sent, commit);
  }
  if (
    search.kind === "none" &&
    height > BigInt(record.lastValidBlockHeight)
  ) {
    return { kind: "clear" };
  }
  return { kind: "keep", record, awaited: "chain_confirmation" };
}

/** Submit the user's own tx id; decide the entry's fate from the service's answer. */
async function submitSent(
  ctx: Ctx,
  record: StorageDepositEvmSent | StorageDepositSvmSent,
): Promise<Resolved> {
  const txId = record.vm === "evm" ? record.txHash : record.signature;
  const answer = await turboSubmitDeposit({
    paymentBase: ctx.plan.paymentBase,
    token: record.token,
    txId,
    creditAddress: ctx.payer,
    fetchImpl: ctx.ports.fetchImpl,
  });
  if (answer.kind === "creditedTransaction") {
    ctx.creditedThisCall = true;
    return { kind: "clear" };
  }
  if (answer.kind === "failedTransaction") {
    ctx.notices.push({
      cause: "deposit_failed",
      txId,
      creditHolderName: creditHolderNameFor(ctx.plan),
    });
    return { kind: "clear" };
  }
  if (answer.kind === "protocol") {
    // Entry stays: funds were sent. The job must not wait silently.
    const evidence =
      answer.status != null
        ? `HTTP ${answer.status}: ${answer.detail}`
        : answer.detail;
    throw new StorageDepositRefusal("deposit_ack_protocol", {
      txId,
      detail: evidence,
      creditHolderName: creditHolderNameFor(ctx.plan),
    });
  }
  // pending / notFound / unavailable → keep and retry
  if (answer.kind === "notFound") {
    return { kind: "keep", record, awaited: "service_not_seen" };
  }
  // pendingTransaction or unavailable (incl. timeout): still waiting on Turbo.
  return { kind: "keep", record, awaited: "service_acknowledgement" };
}

async function resolveSent(
  ctx: Ctx,
  start: StorageDepositEvmSent | StorageDepositSvmSent,
  commit: (next: StorageDepositRecord) => void,
): Promise<Resolved> {
  if (start.vm === "evm") {
    const evm = ctx.ports.evm;
    const to = pinnedFor(ctx.plan, start.token);
    // Missing ports: this session cannot observe the chain — keep.
    if (evm == null || !isAddress(ctx.payer)) {
      return { kind: "keep", record: start, awaited: "chain_confirmation" };
    }
    let record = start;
    for (let hop = 0; hop <= EVM_REPLACEMENT_MAX_HOPS; hop++) {
      let outcome: EvmDepositConfirm;
      try {
        outcome = await evm.confirm({
          chainId: record.namespace,
          payer: getAddress(ctx.payer),
          txHash: record.txHash,
          to: getAddress(to),
          minValue: BigInt(record.amountBaseUnits),
        });
      } catch {
        return { kind: "keep", record, awaited: "chain_confirmation" };
      }
      if (outcome.kind === "pending") {
        return { kind: "keep", record, awaited: "chain_confirmation" };
      }
      if (outcome.kind === "cancelled") {
        ctx.notices.push({ cause: "deposit_cancelled", txId: record.txHash });
        return { kind: "clear" };
      }
      if (outcome.kind === "reverted") {
        ctx.notices.push({
          cause: "deposit_landed_error",
          txId: record.txHash,
        });
        return { kind: "clear" };
      }
      if (outcome.kind === "replaced") {
        ctx.claimed.add(outcome.hash);
        record = { ...record, txHash: outcome.hash };
        commit(record);
        continue;
      }
      if (outcome.hash !== record.txHash) {
        record = { ...record, txHash: outcome.hash };
        commit(record);
      }
      return submitSent(ctx, record);
    }
    return { kind: "keep", record, awaited: "chain_confirmation" };
  }

  const svm = ctx.ports.svm;
  if (svm == null || start.namespace !== Number(ctx.stack.namespace)) {
    return { kind: "keep", record: start, awaited: "chain_confirmation" };
  }
  let outcome: SvmConfirmOutcome;
  try {
    outcome = await svm.confirmFinalized.confirmSubmission({
      vm: "svm",
      signature: start.signature,
      lastValidBlockHeight: BigInt(start.lastValidBlockHeight),
    });
  } catch {
    return { kind: "keep", record: start, awaited: "chain_confirmation" };
  }
  if (outcome.kind === "status_unknown") {
    return { kind: "keep", record: start, awaited: "chain_confirmation" };
  }
  if (outcome.kind === "landed_with_error") {
    ctx.notices.push({ cause: "deposit_landed_error", txId: start.signature });
    return { kind: "clear" };
  }
  if (outcome.kind === "expired") {
    // Negative decision: only on the finalized height.
    try {
      const finalized = await svm.readFinalizedBlockHeight();
      if (finalized <= BigInt(start.lastValidBlockHeight)) {
        return { kind: "keep", record: start, awaited: "chain_confirmation" };
      }
    } catch {
      return { kind: "keep", record: start, awaited: "chain_confirmation" };
    }
    ctx.notices.push({ cause: "deposit_expired", txId: start.signature });
    return { kind: "clear" };
  }
  return submitSent(ctx, start);
}

async function resolveRecord(
  ctx: Ctx,
  record: StorageDepositRecord,
  commit: (next: StorageDepositRecord) => void,
): Promise<Resolved> {
  if (record.kind === "watch") {
    if (ctx.now - record.watchStartedAt > STORAGE_DEPOSIT_WATCH_PRUNE_MS) {
      return { kind: "clear" };
    }
    return resolveIntent(ctx, record, commit);
  }
  if (record.kind === "intent") return resolveIntent(ctx, record, commit);
  return resolveSent(ctx, record, commit);
}

/**
 * Resolve every entry of this balance identity (primary slot + watch slots).
 * Every transition is persisted before the next effect. Kept slots carry the
 * keep reason from `Resolved.keep` so pending never invents an awaited value.
 */
async function resolveAll(
  ctx: Ctx,
  slots: readonly LoadedSlot[],
): Promise<Slot[]> {
  for (const slot of slots) {
    const id = recordTxId(slot.record);
    if (id != null) ctx.claimed.add(id);
  }
  const out: Slot[] = [];
  for (const slot of slots) {
    let current = slot.record;
    const commit = (next: StorageDepositRecord): void => {
      persist(ctx.store, slot.key, next);
      current = next;
    };
    const resolved = await resolveRecord(ctx, current, commit);
    if (resolved.kind === "clear") {
      clearStorageDepositRecord(ctx.store, slot.key);
      continue;
    }
    const next = resolved.record;
    if (next.kind === "watch" && slot.key === ctx.primaryKey) {
      // Non-blocking entries live beside the primary slot, never in it.
      const key = watchSlotKey(ctx.primaryKey, next);
      persist(ctx.store, key, next);
      clearStorageDepositRecord(ctx.store, slot.key);
      out.push({ key, record: next, awaited: resolved.awaited });
      continue;
    }
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      persist(ctx.store, slot.key, next);
    }
    out.push({ key: slot.key, record: next, awaited: resolved.awaited });
  }
  return out;
}

// ---------------------------------------------------------------- send

function writeGuardRefusal(
  cause: "wrong_vm",
  wanted: "evm" | "svm",
): StorageDepositRefusal {
  return new StorageDepositRefusal("deposit_write_unavailable", {
    guard: {
      guard: "write_availability",
      refusal: { available: false, cause, wanted },
    },
  });
}

/** Pinned address must equal what the service itself reports for the token. */
async function verifyDepositTarget(
  ctx: Ctx,
  token: StoragePaymentToken,
): Promise<string> {
  const pinned = pinnedFor(ctx.plan, token);
  const info = await turboGetInfo({
    paymentBase: ctx.plan.paymentBase,
    fetchImpl: ctx.ports.fetchImpl,
  });
  if (info.kind === "unavailable" || info.kind === "protocol") {
    throw new StorageDepositRefusal("deposit_service_unavailable", {
      detail: info.kind === "protocol" ? "info_protocol" : "info_unavailable",
    });
  }
  const reported = info.addresses[token];
  const same =
    reported != null && depositTargetAddressesEqual(pinned, reported);
  if (!same) {
    throw new StorageDepositRefusal("deposit_target_mismatch", {
      detail: reported == null ? "token_missing_in_info" : "address_differs",
    });
  }
  return pinned;
}

async function sendEvmDeposit(args: {
  ctx: Ctx;
  account: Extract<ActiveAccount, { vm: "evm" }>;
  to: string;
  amount: bigint;
  shortfallWinc: bigint;
}): Promise<void> {
  const { ctx, account } = args;
  const ns = Number(ctx.stack.namespace);
  const evm = ctx.ports.evm;
  if (evm == null) {
    throw new StorageDepositRefusal("deposit_send_failed", {
      detail: "missing_evm_ports",
    });
  }
  if (!isAddress(args.to)) {
    throw new StorageDepositRefusal("deposit_target_mismatch", {
      detail: "address_unusable",
    });
  }
  const avail = txWriteAvailability(account, ns);
  if (!avail.available) {
    throw new StorageDepositRefusal("deposit_write_unavailable", {
      guard: { guard: "write_availability", refusal: avail },
    });
  }
  if (avail.vm !== "evm") throw writeGuardRefusal("wrong_vm", "evm");

  if (avail.walletChainId !== ns) {
    const switchAvail = evmSwitchChainAvailability(account);
    if (!switchAvail.available) {
      throw new StorageDepositRefusal("deposit_write_unavailable", {
        guard: { guard: "switch_chain", refusal: switchAvail },
      });
    }
    // EVM-by-construction after avail.vm === "evm" — branded Eip155 for ActiveAccount.
    await evm.switchChain(evmChainOf(requireEvmCommercialActive(ns)));
  }

  const kindReader = evm.readAccountKind ?? readAccountKind;
  const kind = await kindReader(ns, account.address);
  if (!kind.ok) {
    throw new StorageDepositRefusal("deposit_send_failed", { detail: kind.cause });
  }
  if (kind.kind === "contract") {
    throw new StorageDepositRefusal("deposit_contract_wallet");
  }

  const pendingNonce = await evm.readPendingNonce({
    chainId: ns,
    payer: account.address,
  });
  await approveOrRefuse(ctx, {
    vm: "evm",
    amount: args.amount,
    recipient: args.to,
    shortfallWinc: args.shortfallWinc,
  });

  const createdAt = ctx.now;
  const token = ctx.plan.paymentToken;
  const intent: StorageDepositEvmIntent = {
    kind: "intent",
    vm: "evm",
    namespace: ns,
    token,
    amountBaseUnits: args.amount.toString(),
    pendingNonce,
    createdAt,
  };
  persist(ctx.store, ctx.primaryKey, intent);

  let txHash: `0x${string}`;
  try {
    txHash = await evm.sendNative({
      chainId: ns,
      to: getAddress(args.to),
      value: args.amount,
    });
  } catch (err) {
    if (isWalletRejection(err)) {
      clearStorageDepositRecord(ctx.store, ctx.primaryKey);
      throw new StorageDepositRefusal("wallet_rejected");
    }
    if (err instanceof StorageDepositNotBroadcast) {
      clearStorageDepositRecord(ctx.store, ctx.primaryKey);
      throw new StorageDepositRefusal("deposit_send_failed", {
        detail: err.message,
      });
    }
    // Ambiguous: the wallet may have broadcast. The intent stays and resolves.
    throw new StorageDepositRefusal("deposit_send_failed", {
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  const sent: StorageDepositEvmSent = {
    kind: "sent",
    vm: "evm",
    namespace: ns,
    token,
    amountBaseUnits: args.amount.toString(),
    txHash,
    pendingNonce,
    createdAt,
  };
  persist(ctx.store, ctx.primaryKey, sent);
}

async function sendSvmDeposit(args: {
  ctx: Ctx;
  account: Extract<ActiveAccount, { vm: "svm" }>;
  to: string;
  amount: bigint;
  shortfallWinc: bigint;
}): Promise<void> {
  const { ctx, account } = args;
  const ns = Number(ctx.stack.namespace);
  const svm = ctx.ports.svm;
  if (svm == null || ctx.stack.vm !== "svm") {
    throw new StorageDepositRefusal("deposit_send_failed", {
      detail: "missing_svm_ports",
    });
  }
  const stack: SvmCommercialActiveStack = ctx.stack;
  const avail = txWriteAvailability(account, ns);
  if (!avail.available) {
    throw new StorageDepositRefusal("deposit_write_unavailable", {
      guard: { guard: "write_availability", refusal: avail },
    });
  }
  if (avail.vm !== "svm") throw writeGuardRefusal("wrong_vm", "svm");

  const fetched = await svm.fetchBlockhash();
  if (!fetched.ok) {
    throw new StorageDepositRefusal("deposit_send_failed", {
      detail: fetched.cause,
    });
  }
  await approveOrRefuse(ctx, {
    vm: "svm",
    amount: args.amount,
    recipient: args.to,
    shortfallWinc: args.shortfallWinc,
  });

  const { blockhash, lastValidBlockHeight } = fetched.value;
  const createdAt = ctx.now;
  const token = ctx.plan.paymentToken;
  const intent: StorageDepositSvmIntent = {
    kind: "intent",
    vm: "svm",
    namespace: ns,
    token,
    amountBaseUnits: args.amount.toString(),
    blockhash,
    lastValidBlockHeight: lastValidBlockHeight.toString(),
    createdAt,
  };
  persist(ctx.store, ctx.primaryKey, intent);

  const sent = await sendSvmNativeTransfer({
    stack,
    from: account.address,
    to: args.to,
    lamports: args.amount,
    port: svm.signAndSend,
    // The intent's blockhash is the one the transfer uses.
    fetchBlockhash: async () => fetched,
  });
  if (!sent.ok) {
    if (sent.cause === "wallet_rejected") {
      clearStorageDepositRecord(ctx.store, ctx.primaryKey);
      throw new StorageDepositRefusal("wallet_rejected");
    }
    if (sent.cause === "wallet_send_failed") {
      // Ambiguous: the wallet may have submitted. Found by blockhash later.
      throw new StorageDepositRefusal("deposit_send_failed", {
        detail: "wallet_send_failed",
      });
    }
    if (
      sent.cause === "wallet_returned_no_signature" ||
      sent.cause === "signature_not_64_bytes"
    ) {
      throw new StorageDepositRefusal("deposit_send_failed", {
        detail: sent.cause,
      });
    }
    // Refused before the wallet saw a transaction.
    clearStorageDepositRecord(ctx.store, ctx.primaryKey);
    throw new StorageDepositRefusal("deposit_send_failed", {
      detail: sent.cause,
    });
  }

  const sentRecord: StorageDepositSvmSent = {
    kind: "sent",
    vm: "svm",
    namespace: ns,
    token,
    amountBaseUnits: args.amount.toString(),
    signature: sent.submission.signature,
    blockhash,
    lastValidBlockHeight: lastValidBlockHeight.toString(),
    createdAt,
  };
  persist(ctx.store, ctx.primaryKey, sentRecord);
}

async function approveOrRefuse(
  ctx: Ctx,
  args: {
    vm: "evm" | "svm";
    amount: bigint;
    recipient: string;
    shortfallWinc: bigint;
  },
): Promise<void> {
  const approve = ctx.ports.approveDeposit;
  if (approve == null) {
    throw new StorageDepositRefusal("deposit_disclosure_missing");
  }
  const ok = await approve({
    serviceId: ctx.plan.serviceId,
    vm: args.vm,
    namespace: Number(ctx.stack.namespace),
    token: ctx.plan.paymentToken,
    payer: ctx.payer,
    recipient: args.recipient,
    amountBaseUnits: args.amount,
    shortfallWinc: args.shortfallWinc,
    creditHeldByService: true,
    refundable: false,
  });
  if (!ok) throw new StorageDepositRefusal("deposit_declined");
}

// ---------------------------------------------------------------- owner

/**
 * Balance read for the critical section. Never throws: while a deposit is in
 * flight the caller must wait (`pending`), not refuse on a transient stall.
 */
type BalanceRead =
  | { kind: "winc"; winc: bigint }
  | { kind: "unavailable"; detail?: "timeout" }
  | { kind: "protocol" };

async function readBalance(ctx: Ctx): Promise<BalanceRead> {
  const balance = await turboGetBalance({
    paymentBase: ctx.plan.paymentBase,
    token: ctx.plan.paymentToken,
    address: ctx.payer,
    fetchImpl: ctx.ports.fetchImpl,
  });
  if (balance.kind === "unavailable") {
    return balance.detail === "timeout"
      ? { kind: "unavailable", detail: "timeout" }
      : { kind: "unavailable" };
  }
  if (balance.kind === "protocol") return { kind: "protocol" };
  return { kind: "winc", winc: balance.kind === "zero" ? 0n : balance.winc };
}

function refuseUnreadableBalance(balance: Exclude<BalanceRead, { kind: "winc" }>): never {
  if (balance.kind === "protocol") {
    throw new StorageDepositRefusal("deposit_service_unavailable", {
      detail: "balance_protocol",
    });
  }
  throw new StorageDepositRefusal("deposit_service_unavailable", {
    detail: balance.detail === "timeout" ? "timeout" : "balance_unavailable",
  });
}

function firstBlocking(slots: readonly Slot[]): Slot | undefined {
  return slots.find((s) => isBlockingStorageDepositRecord(s.record));
}

/**
 * Pending while an entry is open. `awaited` is taken from the open slot
 * (or named as the service when the balance read is unreadable).
 */
function pendingFromOpen(
  ctx: Ctx,
  open: Slot,
  balance: BalanceRead,
): StorageCreditResult {
  return {
    kind: "pending",
    notices: ctx.notices,
    txId: recordTxId(open.record) ?? undefined,
    awaited:
      balance.kind !== "winc" ? "service_acknowledgement" : open.awaited,
  };
}

/**
 * The Turbo balance identity of a connected account — the address every
 * balance, free-tier and deposit entry is keyed by.
 */
export function storagePayerAddress(
  account: Extract<ActiveAccount, { status: "connected" }>,
): string {
  return account.vm === "evm" ? getAddress(account.address) : account.address;
}

async function criticalSection(args: {
  ctx: Ctx;
  account: Extract<ActiveAccount, { status: "connected" }>;
  requiredWinc: bigint;
}): Promise<StorageCreditResult> {
  const { ctx, account, requiredWinc } = args;

  const creditHolderName = creditHolderNameFor(ctx.plan);
  const slotsAtStart = loadSlots(ctx.store, ctx.primaryKey, creditHolderName);
  const hadOpenEntry = slotsAtStart.some((s) =>
    isBlockingStorageDepositRecord(s.record),
  );

  let slots = await resolveAll(ctx, slotsAtStart);

  const balance = await readBalance(ctx);
  if (balance.kind === "winc" && balance.winc >= requiredWinc) {
    // `balance` only when this call saw no deposit entry at all.
    const metBy: StorageCreditMetBy =
      hadOpenEntry || ctx.creditedThisCall ? "deposit" : "balance";
    return { kind: "ok", notices: ctx.notices, metBy };
  }

  const openBeforeSend = firstBlocking(slots);
  if (openBeforeSend != null) {
    // In flight: never refuse on a transient/unreadable balance — wait.
    return pendingFromOpen(ctx, openBeforeSend, balance);
  }

  // No open entry — a refusal keeps the transport detail; then we may send once.
  if (balance.kind !== "winc") {
    refuseUnreadableBalance(balance);
  }

  const shortfall = requiredWinc - balance.winc;
  const token = ctx.plan.paymentToken;
  const to = await verifyDepositTarget(ctx, token);
  const quote = await quoteStorageDepositAmount({
    paymentBase: ctx.plan.paymentBase,
    token,
    vm: account.vm,
    shortfallWinc: shortfall,
    fetchImpl: ctx.ports.fetchImpl,
  });
  if (!quote.ok) throw new StorageDepositRefusal(quote.cause);

  if (account.vm === "evm") {
    await sendEvmDeposit({
      ctx,
      account,
      to,
      amount: quote.amountBaseUnits,
      shortfallWinc: shortfall,
    });
  } else {
    await sendSvmDeposit({
      ctx,
      account,
      to,
      amount: quote.amountBaseUnits,
      shortfallWinc: shortfall,
    });
  }

  // Exactly one send this call. Resolve; do not send again if the entry clears.
  ctx.claimed.clear();
  slots = await resolveAll(
    ctx,
    loadSlots(ctx.store, ctx.primaryKey, creditHolderName),
  );
  const after = await readBalance(ctx);
  if (after.kind === "winc" && after.winc >= requiredWinc) {
    return { kind: "ok", notices: ctx.notices, metBy: "deposit" };
  }
  const openAfterSend = firstBlocking(slots);
  if (openAfterSend != null) {
    return pendingFromOpen(ctx, openAfterSend, after);
  }
  // Negative clear without credit: job's next ensure decides again.
  return { kind: "retry", notices: ctx.notices };
}

/**
 * One pass of the credit protocol: resolve earlier entries, check the service
 * balance, and — only when nothing blocks and the user approves — send one
 * deposit. Returns `pending` while a deposit is still resolving; the upload
 * job waits holding its signed bytes and asks again.
 *
 * Never throws: refusals are named results.
 */
export async function ensureStorageCredit(args: {
  stack: CommercialActiveStack;
  account: ActiveAccount;
  plan: StorageUploadPlan;
  /** Winc the job still has to pay (items beyond the free tier). */
  requiredWinc: bigint;
  ports: StorageDepositPorts;
}): Promise<StorageCreditResult> {
  const notices: StorageDepositNotice[] = [];
  const creditHolderName = creditHolderNameFor(args.plan);
  const refuse = (
    cause: StorageDepositCause,
    opts?: {
      detail?: string;
      guard?: TxWriteGuardPayload;
      txId?: string;
    },
  ): StorageCreditResult => ({
    kind: "refused",
    cause,
    creditHolderName,
    ...(opts?.detail != null ? { detail: opts.detail } : {}),
    ...(opts?.guard != null ? { guard: opts.guard } : {}),
    ...(opts?.txId != null ? { txId: opts.txId } : {}),
    notices,
  });

  const { account } = args;
  if (account.status !== "connected") {
    return refuse("deposit_write_unavailable", {
      guard: {
        guard: "write_availability",
        refusal: { available: false, cause: "disconnected" },
      },
    });
  }
  if (account.vm !== args.stack.vm) {
    return refuse("deposit_write_unavailable", {
      guard: {
        guard: "write_availability",
        refusal: { available: false, cause: "wrong_vm", wanted: args.stack.vm },
      },
    });
  }

  const store =
    args.ports.store ?? createLocalStorageStorageDepositRecordStore();
  if (!probeStorageDepositRecordStoreWritable(store)) {
    return refuse("deposit_record_unavailable");
  }
  const locks = args.ports.locks ?? defaultStorageDepositLock();
  if (locks == null) return refuse("deposit_lock_unavailable");

  const payer = storagePayerAddress(account);
  const primaryKey = storageDepositRecordKey({
    serviceId: args.plan.serviceId,
    vm: account.vm,
    payer,
  });
  const ctx: Ctx = {
    stack: args.stack,
    plan: args.plan,
    payer,
    primaryKey,
    store,
    ports: args.ports,
    now: (args.ports.now ?? Date.now)(),
    notices,
    claimed: new Set<string>(),
    creditedThisCall: false,
  };

  try {
    return await locks.request(primaryKey, () =>
      criticalSection({ ctx, account, requiredWinc: args.requiredWinc }),
    );
  } catch (err) {
    if (isWalletRejection(err)) return refuse("wallet_rejected");
    if (isStorageDepositRefusal(err)) {
      return refuse(err.depositCause, {
        detail: err.message,
        guard: err.guard,
        txId: err.txId,
      });
    }
    return refuse("deposit_send_failed", {
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}
