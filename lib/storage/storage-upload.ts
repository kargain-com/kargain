/**
 * Sole storage upload job (ADR 0017 Decision 4).
 *
 * One job per user action:
 * 1. Refuse any item over the plan's single-request ceiling — before signing.
 * 2. Sign everything first: photos as one bundle data item (inner items signed
 *    by a throwaway ed25519 key, outer item signed by the user), then every
 *    top-level item. Photo ids are known after the throwaway key signs, so the
 *    caller builds the metadata from them before anything is posted.
 * 3. Quote the exact signed sizes (`/price/bytes`, summed).
 * 4. Free decision per signed item (upload `/info` limit + `bytesRemaining`);
 *    deposit once for the paid items' winc.
 * 5. Post in order. On 402 deposit for the remaining items at full price and
 *    post the same bytes again. After any ambiguous answer ask `/status`
 *    first and post the same bytes only when the service does not hold them.
 * 6. While a deposit is still resolving the job waits, holding its signed
 *    bytes, with backoff — it does not end as a failure.
 *
 * The signed bytes never change after step 2: the accepted ids equal the
 * signed ids.
 */

import {
  bundleAndSignData,
  createData,
  type DataItem,
} from "@dha-team/arbundles/web";
import type { Wallet } from "@wallet-standard/base";

import {
  createEvmDataItemSigner,
  createSvmDataItemSigner,
  createThrowawayDataItemSigner,
  dataItemSignerCauseOf,
  dataItemSignerRefusalMessage,
  type DataItemSignerCause,
  type DataItemSignerResult,
  type EvmRawSignMessage,
  type StorageDataItemSigner,
} from "@/lib/storage/data-item-signers";
import { createSvmSignMessagePort } from "@/lib/web3/svm-sign-and-send-port";
import {
  ensureStorageCredit,
  formatStorageDepositError,
  StorageDepositRefusal,
  storagePayerAddress,
  type StorageCreditAwaited,
  type StorageDepositNotice,
  type StorageDepositPorts,
} from "@/lib/storage/storage-deposit";

export type { StorageCreditAwaited };
import {
  planStorageUpload,
  storageUploadPlanRefusalMessage,
  type StorageUploadPlan,
  type StorageUploadPlanCause,
} from "@/lib/storage/storage-upload-plan";
import {
  turboGetFree,
  turboGetPriceBytes,
  turboGetTxStatus,
  turboGetUploadInfo,
  turboPostDataItem,
  type TurboFetch,
} from "@/lib/storage/turbo-http";
import {
  commercialNamespaceOf,
  type ActiveAccount,
} from "@/lib/web3/active-account";
import {
  commercialActive,
  type CommercialActiveStack,
} from "@/lib/web3/commercial-active";
import {
  isWalletRejection,
  walletRejectionCopy,
} from "@/lib/web3/wallet-rejection";

// ---------------------------------------------------------------- types

export type StorageTag = { name: string; value: string };

export type { EvmRawSignMessage, StorageDataItemSigner };

/** One thing to store. `Content-Type` is always set on the signed item. */
export type StorageUploadItem = {
  data: Uint8Array;
  contentType: string;
  /** Preserved as given; a caller `Content-Type` tag wins over `contentType`. */
  tags?: readonly StorageTag[];
};

export type StorageUploadProgress =
  | { kind: "photos"; current: number; total: number; batch?: boolean }
  | { kind: "metadata" }
  | {
      kind: "credit_wait";
      /** Deposit tx id when known (sent entry); omitted while still an intent. */
      txId?: string;
      awaited: StorageCreditAwaited;
      elapsedMs: number;
    };

export type StorageUploadWalletArgs = {
  account: ActiveAccount;
  /** EVM `personal_sign` over raw bytes (viem / wagmi `signMessage`). */
  evmSignMessage?: EvmRawSignMessage;
  svmWallet?: Wallet | null;
  /** From `useStorageDepositPorts` — required for paid upload. */
  depositPorts: StorageDepositPorts;
};

export type StorageUploadSession = {
  stack: CommercialActiveStack;
  plan: StorageUploadPlan;
  account: Extract<ActiveAccount, { status: "connected" }>;
  evmSignMessage?: EvmRawSignMessage;
  svmWallet?: Wallet | null;
  depositPorts: StorageDepositPorts;
};

export type StorageUploadCause =
  | "wallet_not_connected"
  | "network_unresolved"
  | "plan_refused"
  | "item_too_large"
  | "signing_failed"
  | "quote_unavailable"
  | "payment_required"
  | "upload_rejected"
  | "upload_unavailable"
  | "upload_id_mismatch"
  | "deposit_wait_timeout"
  | "aborted";

export class StorageUploadRefusal extends Error {
  readonly uploadCause: StorageUploadCause;
  readonly planCause?: StorageUploadPlanCause;
  readonly signerCause?: DataItemSignerCause;
  readonly status?: number;

  constructor(
    uploadCause: StorageUploadCause,
    opts?: {
      detail?: string;
      planCause?: StorageUploadPlanCause;
      signerCause?: DataItemSignerCause;
      status?: number;
    },
  ) {
    super(opts?.detail ?? uploadCause);
    this.name = "StorageUploadRefusal";
    this.uploadCause = uploadCause;
    if (opts?.planCause != null) this.planCause = opts.planCause;
    if (opts?.signerCause != null) this.signerCause = opts.signerCause;
    if (opts?.status != null) this.status = opts.status;
  }
}

export function isStorageUploadRefusal(
  err: unknown,
): err is StorageUploadRefusal {
  return err instanceof StorageUploadRefusal;
}

export function storageUploadCauseCopy(refusal: StorageUploadRefusal): string {
  switch (refusal.uploadCause) {
    case "wallet_not_connected":
      return "Connect your wallet to continue.";
    case "network_unresolved":
      return "Commercial network for this wallet is unresolved.";
    case "plan_refused":
      return storageUploadPlanRefusalMessage(
        refusal.planCause ?? "unsupported_network",
      );
    case "item_too_large":
      return "A file is larger than the storage service accepts in one request (10 MB). Choose a smaller file.";
    case "signing_failed":
      return dataItemSignerRefusalMessage(
        refusal.signerCause ?? "wallet_returned_bad_signature",
      );
    case "quote_unavailable":
      return "The storage service could not quote this upload. Nothing was sent. Try again in a minute.";
    case "payment_required":
      return "The storage service still asks for payment after a deposit. Try again in a minute.";
    case "upload_rejected":
      return "The storage service rejected the upload. Try again.";
    case "upload_unavailable":
      return "The storage service is not answering. Try again in a minute.";
    case "upload_id_mismatch":
      return "The storage service stored different data than was signed. Nothing was used. Try again.";
    case "deposit_wait_timeout":
      return "The storage deposit is still confirming. It will not be charged twice — try again in a few minutes.";
    case "aborted":
      return "Upload cancelled.";
  }
}

/** Sole upload-error sentence owner for wizards and panels. */
export function formatStorageUploadError(err: unknown): string {
  if (isWalletRejection(err)) return walletRejectionCopy();
  const deposit = formatStorageDepositError(err);
  if (deposit != null) return deposit;
  if (isStorageUploadRefusal(err)) return storageUploadCauseCopy(err);
  return "Upload failed. Please try again.";
}

// ---------------------------------------------------------------- tags

const CONTENT_TYPE_TAG = "Content-Type";
const BUNDLE_TAGS: readonly StorageTag[] = [
  { name: "Bundle-Format", value: "binary" },
  { name: "Bundle-Version", value: "2.0.0" },
];

/** Caller tags preserved in order; `Content-Type` added when the caller has none. */
export function buildStorageItemTags(item: StorageUploadItem): StorageTag[] {
  const tags = (item.tags ?? []).map((t) => ({ name: t.name, value: t.value }));
  const has = tags.some(
    (t) => t.name.toLowerCase() === CONTENT_TYPE_TAG.toLowerCase(),
  );
  if (!has) tags.unshift({ name: CONTENT_TYPE_TAG, value: item.contentType });
  return tags;
}

/** Tags of the outer photo bundle item (ANS-104 nested bundle). */
export function storageBundleTags(): StorageTag[] {
  return BUNDLE_TAGS.map((t) => ({ ...t }));
}

export function kargainStorageTags(args: {
  type: string;
  version?: string;
}): StorageTag[] {
  return [
    { name: "app", value: "kargain" },
    { name: "type", value: args.type },
    ...(args.version != null ? [{ name: "version", value: args.version }] : []),
  ];
}

// ---------------------------------------------------------------- item helpers

export async function storageItemFromFile(
  file: File,
  tags?: readonly StorageTag[],
): Promise<StorageUploadItem> {
  return {
    data: new Uint8Array(await file.arrayBuffer()),
    contentType: file.type.length > 0 ? file.type : "application/octet-stream",
    ...(tags != null ? { tags } : {}),
  };
}

export function storageItemFromJson(
  value: unknown,
  tags?: readonly StorageTag[],
): StorageUploadItem {
  return {
    data: new TextEncoder().encode(JSON.stringify(value)),
    contentType: "application/json",
    ...(tags != null ? { tags } : {}),
  };
}

export function storageArUri(id: string): string {
  return `ar://${id}`;
}

// ---------------------------------------------------------------- session

/**
 * Commercial stack + plan + payer handles for one upload action.
 * Stack comes from {@link commercialNamespaceOf} — never an invented SVM chain id.
 */
export function resolveStorageUploadSession(
  args: StorageUploadWalletArgs,
): StorageUploadSession {
  const { account } = args;
  if (account.status !== "connected") {
    throw new StorageUploadRefusal("wallet_not_connected");
  }
  const ns = commercialNamespaceOf(account);
  if (!ns.ok) {
    throw new StorageUploadRefusal(
      ns.cause === "disconnected" ? "wallet_not_connected" : "network_unresolved",
    );
  }
  const stack = commercialActive(Number(ns.namespace));
  if (stack == null) {
    throw new StorageUploadRefusal("plan_refused", { planCause: "wrong_vm" });
  }
  const planned = planStorageUpload(stack);
  if (!planned.ok) {
    throw new StorageUploadRefusal("plan_refused", { planCause: planned.cause });
  }
  return {
    stack,
    plan: planned.plan,
    account,
    evmSignMessage: args.evmSignMessage,
    svmWallet: args.svmWallet,
    depositPorts: args.depositPorts,
  };
}

async function createSessionSigner(
  session: StorageUploadSession,
): Promise<DataItemSignerResult> {
  const { account } = session;
  if (account.vm === "evm") {
    if (session.evmSignMessage == null) {
      return { ok: false, cause: "wallet_cannot_sign_message" };
    }
    return createEvmDataItemSigner({
      address: account.address,
      namespace: Number(session.stack.namespace),
      signMessage: session.evmSignMessage,
    });
  }
  if (session.svmWallet == null) {
    return { ok: false, cause: "no_connected_account" };
  }
  const bound = createSvmSignMessagePort(session.svmWallet, account.address);
  if (!bound.ok) {
    return {
      ok: false,
      cause:
        bound.cause === "no_connected_account"
          ? "no_connected_account"
          : "wallet_cannot_sign_message",
      detail: bound.detail,
    };
  }
  return createSvmDataItemSigner(bound.port);
}

// ---------------------------------------------------------------- job

export type StorageUploadJobPorts = {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Test seam; defaults to the session's wallet signer. */
  createSigner?: () => Promise<DataItemSignerResult>;
  /** Max wait for an earlier deposit to resolve. Default 30 min. */
  depositWaitMs?: number;
};

export type StorageUploadJobArgs = {
  session: StorageUploadSession;
  /** Bundled into one user-signed item. Empty / absent → no bundle. */
  photos?: readonly StorageUploadItem[];
  /** Top-level user-signed items; receives the inner photo URIs in order. */
  buildItems: (photoUris: string[]) => readonly StorageUploadItem[];
  onProgress?: (progress: StorageUploadProgress) => void;
  onDepositNotice?: (notice: StorageDepositNotice) => void;
  signal?: AbortSignal;
  ports?: StorageUploadJobPorts;
};

/**
 * How the job covered storage cost (ADR 0017 free-tier / deposit).
 * - `free` — every signed item fit the per-item free limit and wallet free bytes
 * - `credit` — paid items covered by existing Turbo `winc` (no chain deposit)
 * - `deposited` — the deposit owner sent native for the paid items
 */
export type StorageUploadCreditPath = "free" | "credit" | "deposited";

export type StorageUploadJobResult = {
  /** Inner photo ids as `ar://…`, in input order. */
  photoUris: string[];
  /** Top-level ids as `ar://…`, in `buildItems` order. */
  uris: string[];
  creditPath: StorageUploadCreditPath;
};

type SignedItem = {
  kind: "bundle" | "item";
  id: string;
  bytes: Uint8Array;
  priceWinc: bigint;
};

const DEFAULT_DEPOSIT_WAIT_MS = 30 * 60_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 15_000;
const QUOTE_ATTEMPTS = 3;
const POST_UNAVAILABLE_ATTEMPTS = 8;
const PAYMENT_REQUIRED_ROUNDS = 3;

export function storageBackoffMs(attempt: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Throws when an item is over the ceiling — runs before any signing. */
export function refuseOversizedItems(
  items: readonly StorageUploadItem[],
  maxBytes: number,
): void {
  for (const item of items) {
    if (item.data.byteLength > maxBytes) {
      throw new StorageUploadRefusal("item_too_large");
    }
  }
}

async function signWith<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const cause = dataItemSignerCauseOf(err);
    if (cause != null) {
      throw new StorageUploadRefusal("signing_failed", { signerCause: cause });
    }
    throw err;
  }
}

async function signTopLevel(
  item: StorageUploadItem,
  signer: StorageDataItemSigner,
): Promise<DataItem> {
  const dataItem = createData(item.data, signer, {
    tags: buildStorageItemTags(item),
  });
  await signWith(() => dataItem.sign(signer));
  return dataItem;
}

/** Photos → inner items signed by a throwaway key → one outer item signed by the user. */
async function signPhotoBundle(
  photos: readonly StorageUploadItem[],
  signer: StorageDataItemSigner,
): Promise<{ outer: DataItem; photoIds: string[] }> {
  const throwaway = await createThrowawayDataItemSigner();
  if (!throwaway.ok) {
    throw new StorageUploadRefusal("signing_failed", {
      signerCause: throwaway.cause,
    });
  }
  try {
    const inner = photos.map((photo) =>
      createData(photo.data, throwaway.value.signer, {
        tags: buildStorageItemTags(photo),
      }),
    );
    const bundle = await bundleAndSignData(inner, throwaway.value.signer);
    const photoIds = inner.map((d) => d.id);
    const outer = createData(bundle.getRaw(), signer, {
      tags: storageBundleTags(),
    });
    await signWith(() => outer.sign(signer));
    return { outer, photoIds };
  } finally {
    throwaway.value.dispose();
  }
}

/**
 * The upload job. Resolves with the signed ids once every item is held by the
 * service; throws a named refusal otherwise. Never signs twice: a retry of the
 * posts re-sends the same bytes.
 */
export async function runStorageUploadJob(
  args: StorageUploadJobArgs,
): Promise<StorageUploadJobResult> {
  const { session } = args;
  const { plan } = session;
  const sleep = args.ports?.sleep ?? defaultSleep;
  const now = args.ports?.now ?? Date.now;
  const depositWaitMs = args.ports?.depositWaitMs ?? DEFAULT_DEPOSIT_WAIT_MS;
  const fetchImpl: TurboFetch | undefined = session.depositPorts.fetchImpl;
  const photos = args.photos ?? [];

  const checkAbort = (): void => {
    if (args.signal?.aborted) throw new StorageUploadRefusal("aborted");
  };

  // 1. Refuse oversized input before signing anything.
  refuseOversizedItems(photos, plan.maxSingleRequestBytes);
  const photoBytes = photos.reduce((sum, p) => sum + p.data.byteLength, 0);
  if (photoBytes > plan.maxSingleRequestBytes) {
    throw new StorageUploadRefusal("item_too_large");
  }

  // 2. Sign everything first.
  checkAbort();
  const signerResult = await signWith(
    args.ports?.createSigner ?? (() => createSessionSigner(session)),
  );
  if (!signerResult.ok) {
    throw new StorageUploadRefusal("signing_failed", {
      signerCause: signerResult.cause,
      detail: signerResult.detail,
    });
  }
  const signer = signerResult.signer;

  const signed: SignedItem[] = [];
  let photoIds: string[] = [];
  if (photos.length > 0) {
    const bundle = await signPhotoBundle(photos, signer);
    photoIds = bundle.photoIds;
    signed.push({
      kind: "bundle",
      id: bundle.outer.id,
      bytes: bundle.outer.getRaw(),
      priceWinc: 0n,
    });
  }
  const photoUris = photoIds.map(storageArUri);

  const topLevel = args.buildItems(photoUris);
  refuseOversizedItems(topLevel, plan.maxSingleRequestBytes);
  for (const item of topLevel) {
    checkAbort();
    const dataItem = await signTopLevel(item, signer);
    signed.push({
      kind: "item",
      id: dataItem.id,
      bytes: dataItem.getRaw(),
      priceWinc: 0n,
    });
  }
  for (const item of signed) {
    if (item.bytes.byteLength > plan.maxSingleRequestBytes) {
      throw new StorageUploadRefusal("item_too_large");
    }
  }

  // 3. Quote the exact signed sizes.
  for (const item of signed) {
    item.priceWinc = await quoteSignedItem(item, plan, fetchImpl, sleep, checkAbort);
  }
  // 4. Free tier is per signed item (upload `/info` ceiling + wallet
  //    `bytesRemaining`). Only paid items need Turbo credit / a deposit.
  //    A 402 still deposits for the remaining items at full price.
  const payer = storagePayerAddress(session.account);
  const uploadInfo = await turboGetUploadInfo({
    uploadBase: plan.uploadBase,
    fetchImpl,
  });
  const free = await turboGetFree({
    paymentBase: plan.paymentBase,
    address: payer,
    fetchImpl,
  });
  const paidWinc = paidWincForSignedItems(signed, uploadInfo, free);
  let creditPath: StorageUploadCreditPath = "free";
  const ensureCredit = async (requiredWinc: bigint): Promise<void> => {
    if (requiredWinc <= 0n) return;
    const startedAt = now();
    for (let attempt = 0; ; attempt++) {
      checkAbort();
      const result = await ensureStorageCredit({
        stack: session.stack,
        account: session.account,
        plan,
        requiredWinc,
        ports: session.depositPorts,
      });
      for (const notice of result.notices) args.onDepositNotice?.(notice);
      if (result.kind === "ok") {
        // Owner names how credit was met; a later deposit upgrades the path.
        if (result.metBy === "deposit") creditPath = "deposited";
        else if (creditPath === "free") creditPath = "credit";
        return;
      }
      if (result.kind === "refused") {
        throw new StorageDepositRefusal(result.cause, {
          detail: result.detail,
          guard: result.guard,
          txId: result.txId,
          creditHolderName: result.creditHolderName,
        });
      }
      // One send already ran and cleared without credit — decide again immediately.
      if (result.kind === "retry") continue;
      // pending: deposit resolving — emit a visible wait state, hold the bytes.
      const elapsedMs = now() - startedAt;
      args.onProgress?.({
        kind: "credit_wait",
        ...(result.txId != null ? { txId: result.txId } : {}),
        awaited: result.awaited,
        elapsedMs,
      });
      if (elapsedMs >= depositWaitMs) {
        throw new StorageUploadRefusal("deposit_wait_timeout", {
          detail: result.txId,
        });
      }
      await sleep(storageBackoffMs(attempt));
    }
  };
  if (paidWinc > 0n) await ensureCredit(paidWinc);

  // 5. Post in order.
  let announcedTopLevel = false;
  for (let index = 0; index < signed.length; index++) {
    const item = signed[index]!;
    if (item.kind === "bundle") {
      args.onProgress?.({
        kind: "photos",
        current: 0,
        total: photos.length,
        batch: photos.length > 1,
      });
    } else if (!announcedTopLevel) {
      announcedTopLevel = true;
      args.onProgress?.({ kind: "metadata" });
    }
    await postSignedItem({
      item,
      remainingWinc: () =>
        signed.slice(index).reduce((sum, i) => sum + i.priceWinc, 0n),
      plan,
      fetchImpl,
      sleep,
      checkAbort,
      ensureCredit,
    });
    if (item.kind === "bundle") {
      args.onProgress?.({
        kind: "photos",
        current: photos.length,
        total: photos.length,
        batch: photos.length > 1,
      });
    }
  }

  const uris = signed
    .filter((i) => i.kind === "item")
    .map((i) => storageArUri(i.id));
  return { photoUris, uris, creditPath };
}

/**
 * Sum winc for signed items that are not free.
 * An item is free only when its size ≤ upload `freeUploadLimitBytes` and the
 * free items together fit wallet `bytesRemaining` (`null` = unlimited).
 * Unknown upload info or free status → nothing is free (paid path).
 */
export function paidWincForSignedItems(
  signed: readonly { bytes: Uint8Array; priceWinc: bigint }[],
  uploadInfo: Awaited<ReturnType<typeof turboGetUploadInfo>>,
  free: Awaited<ReturnType<typeof turboGetFree>>,
): bigint {
  if (uploadInfo.kind !== "info") {
    return signed.reduce((sum, i) => sum + i.priceWinc, 0n);
  }
  const maxItem = uploadInfo.freeUploadLimitBytes;
  let remaining: bigint | null;
  if (free.kind === "unlimited") remaining = null;
  else if (free.kind === "free") remaining = free.bytes;
  else {
    return signed.reduce((sum, i) => sum + i.priceWinc, 0n);
  }

  let paid = 0n;
  for (const item of signed) {
    const size = item.bytes.byteLength;
    const withinItem = size <= maxItem;
    const fitsWallet = remaining === null || BigInt(size) <= remaining;
    if (withinItem && fitsWallet) {
      if (remaining !== null) remaining -= BigInt(size);
      continue;
    }
    paid += item.priceWinc;
  }
  return paid;
}

async function quoteSignedItem(
  item: SignedItem,
  plan: StorageUploadPlan,
  fetchImpl: TurboFetch | undefined,
  sleep: (ms: number) => Promise<void>,
  checkAbort: () => void,
): Promise<bigint> {
  for (let attempt = 0; attempt < QUOTE_ATTEMPTS; attempt++) {
    checkAbort();
    const quote = await turboGetPriceBytes({
      paymentBase: plan.paymentBase,
      bytes: item.bytes.byteLength,
      fetchImpl,
    });
    if (quote.kind === "price") return quote.winc;
    if (attempt < QUOTE_ATTEMPTS - 1) await sleep(storageBackoffMs(attempt));
  }
  throw new StorageUploadRefusal("quote_unavailable");
}

function bodyIdOf(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed != null && typeof parsed === "object" && "id" in parsed) {
      const id = (parsed as { id: unknown }).id;
      return typeof id === "string" ? id : null;
    }
  } catch {
    /* body is advisory */
  }
  return null;
}

async function postSignedItem(args: {
  item: SignedItem;
  remainingWinc: () => bigint;
  plan: StorageUploadPlan;
  fetchImpl: TurboFetch | undefined;
  sleep: (ms: number) => Promise<void>;
  checkAbort: () => void;
  ensureCredit: (requiredWinc: bigint) => Promise<void>;
}): Promise<void> {
  const { item, plan, fetchImpl, sleep, checkAbort } = args;
  // After any answer that does not prove the service holds the bytes, ask
  // `/status` before posting the same bytes again (duplicate-charge guard).
  let askStatusFirst = false;
  let unavailable = 0;
  let paymentRounds = 0;

  for (;;) {
    checkAbort();
    if (askStatusFirst) {
      const status = await turboGetTxStatus({
        uploadBase: plan.uploadBase,
        id: item.id,
        fetchImpl,
      });
      if (status.kind === "exists") return;
      if (status.kind === "unavailable" || status.kind === "protocol") {
        unavailable++;
        if (unavailable >= POST_UNAVAILABLE_ATTEMPTS) {
          throw new StorageUploadRefusal("upload_unavailable");
        }
        await sleep(storageBackoffMs(unavailable));
        continue;
      }
      // absent: the service does not hold it — the same bytes go again.
    }

    const res = await turboPostDataItem({
      uploadBase: plan.uploadBase,
      token: plan.paymentToken,
      bytes: item.bytes,
      fetchImpl,
    });

    switch (res.kind) {
      case "ok": {
        const echoed = bodyIdOf(res.body);
        if (echoed != null && echoed !== item.id) {
          throw new StorageUploadRefusal("upload_id_mismatch");
        }
        return;
      }
      case "accepted":
        // 202 can also answer a duplicate with no body — confirm via status.
        askStatusFirst = true;
        await sleep(storageBackoffMs(0));
        continue;
      case "paymentRequired":
        paymentRounds++;
        if (paymentRounds > PAYMENT_REQUIRED_ROUNDS) {
          throw new StorageUploadRefusal("payment_required", { status: 402 });
        }
        await args.ensureCredit(args.remainingWinc());
        askStatusFirst = false;
        continue;
      case "tooLarge":
        throw new StorageUploadRefusal("item_too_large", { status: 413 });
      case "other":
        throw new StorageUploadRefusal("upload_rejected", {
          status: res.status,
        });
      case "unavailable":
        unavailable++;
        if (unavailable >= POST_UNAVAILABLE_ATTEMPTS) {
          throw new StorageUploadRefusal("upload_unavailable");
        }
        askStatusFirst = true;
        await sleep(storageBackoffMs(unavailable));
        continue;
    }
  }
}
