/**
 * Sole storage upload job (ADR 0017 Decision 4).
 *
 * One job per user action:
 * 1. Refuse any item over the plan's single-request ceiling — before signing.
 * 2. Sign photos as top-level items under one throwaway ed25519 key (each must
 *    fit the upload-service per-item free limit; photos are never paid), then
 *    every user-signed top-level item. Photo ids are known after the throwaway
 *    signs, so the caller builds the metadata from them before anything is posted.
 * 3. Quote the exact signed sizes (`/price/bytes`, summed).
 * 4. Free decision for user-signed items only (upload `/info` limit +
 *    `bytesRemaining`); deposit once for those paid items' winc. Photo items
 *    never enter the paid sum.
 * 5. Post photos, then user items. On 402 for a user-signed item, deposit for
 *    the remaining paid items at full price and post the same bytes again. A
 *    402 for a throwaway-signed photo is a named refusal. After any ambiguous
 *    answer ask `/status` first and post the same bytes only when the service
 *    does not hold them.
 * 6. While a deposit is still resolving the job waits, holding its signed
 *    bytes, with backoff — it does not end as a failure.
 *
 * The signed bytes never change after step 2: the accepted ids equal the
 * signed ids.
 */

import {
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
import { METADATA_DOCUMENT_MAX_BYTES } from "@/lib/storage/read-metadata-document";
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
import { PASSPORT_IMAGE_TARGET_MAX_BYTES } from "@/lib/passport/passport-image-encode-plan";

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
  | "photo_over_free_limit"
  | "signing_failed"
  | "quote_unavailable"
  | "payment_required"
  | "photo_payment_required"
  | "upload_rejected"
  | "upload_unavailable"
  | "upload_id_mismatch"
  | "deposit_wait_timeout"
  | "aborted";

export class StorageUploadRefusal extends Error {
  readonly uploadCause: StorageUploadCause;
  readonly detail?: string;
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
    if (opts?.detail != null) this.detail = opts.detail;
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
    case "photo_over_free_limit": {
      const limit = refusal.detail;
      return limit != null && limit.length > 0
        ? `A photo is larger than the storage free-item limit (${limit} bytes). Choose a smaller photo.`
        : "A photo is larger than the storage free-item limit. Choose a smaller photo.";
    }
    case "signing_failed":
      return dataItemSignerRefusalMessage(
        refusal.signerCause ?? "wallet_returned_bad_signature",
      );
    case "quote_unavailable":
      return "The storage service could not quote this upload. Nothing was sent. Try again in a minute.";
    case "payment_required":
      return "The storage service still asks for payment after a deposit. Try again in a minute.";
    case "photo_payment_required":
      return "The storage service asked for payment on a photo that must be free. Nothing was deposited.";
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

/** Caller tags preserved in order; `Content-Type` added when the caller has none. */
export function buildStorageItemTags(item: StorageUploadItem): StorageTag[] {
  const tags = (item.tags ?? []).map((t) => ({ name: t.name, value: t.value }));
  const has = tags.some(
    (t) => t.name.toLowerCase() === CONTENT_TYPE_TAG.toLowerCase(),
  );
  if (!has) tags.unshift({ name: CONTENT_TYPE_TAG, value: item.contentType });
  return tags;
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

/**
 * Max signed byte length of a passport photo at the encoder ceiling — same tags
 * and signer path as {@link signPhotoItems}.
 */
export async function maxSignedPassportPhotoBytes(): Promise<number> {
  const photo: StorageUploadItem = {
    data: new Uint8Array(PASSPORT_IMAGE_TARGET_MAX_BYTES),
    contentType: "image/webp",
    tags: kargainStorageTags({ type: "passport-photo" }),
  };
  const throwaway = await createThrowawayDataItemSigner();
  if (!throwaway.ok) {
    throw new StorageUploadRefusal("signing_failed", {
      signerCause: throwaway.cause,
    });
  }
  try {
    const dataItem = createData(photo.data, throwaway.value.signer, {
      tags: buildStorageItemTags(photo),
    });
    await signWith(() => dataItem.sign(throwaway.value.signer));
    return dataItem.getRaw().byteLength;
  } finally {
    throwaway.value.dispose();
  }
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

/**
 * Passport / KarPro metadata JSON item — same 64 KiB ceiling the capture
 * service enforces on stored documents (ADR 0020 §c).
 */
export function storageMetadataItemFromJson(
  value: unknown,
  tags?: readonly StorageTag[],
): StorageUploadItem {
  const item = storageItemFromJson(value, tags);
  if (item.data.byteLength > METADATA_DOCUMENT_MAX_BYTES) {
    throw new StorageUploadRefusal("item_too_large");
  }
  return item;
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
  /**
   * Top-level photo items signed by one throwaway key. Empty / absent → none.
   * Each must fit the upload-service per-item free limit; never paid.
   */
  photos?: readonly StorageUploadItem[];
  /** User-signed top-level items; receives the photo URIs in order. */
  buildItems: (photoUris: string[]) => readonly StorageUploadItem[];
  onProgress?: (progress: StorageUploadProgress) => void;
  onDepositNotice?: (notice: StorageDepositNotice) => void;
  signal?: AbortSignal;
  ports?: StorageUploadJobPorts;
};

/**
 * How the job covered storage cost (ADR 0017 free-tier / deposit).
 * - `free` — every user-signed item fit the per-item free limit and wallet free bytes
 * - `credit` — paid user-signed items covered by existing Turbo `winc` (no chain deposit)
 * - `deposited` — the deposit owner sent native for the paid user-signed items
 * Photo items are free by construction and never move this path.
 */
export type StorageUploadCreditPath = "free" | "credit" | "deposited";

export type StorageUploadJobResult = {
  /** Photo ids as `ar://…`, in input order. */
  photoUris: string[];
  /** User-signed item ids as `ar://…`, in `buildItems` order. */
  uris: string[];
  creditPath: StorageUploadCreditPath;
};

type SignedItem = {
  /** `photo` = throwaway-signed (never paid); `item` = user-signed. */
  kind: "photo" | "item";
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

/**
 * Photos → top-level items under one throwaway key. Each signed item must fit
 * `freeUploadLimitBytes` (checked against unsigned size before sign, and the
 * signed bytes after). Never paid.
 */
async function signPhotoItems(
  photos: readonly StorageUploadItem[],
  freeUploadLimitBytes: number,
): Promise<{ photoIds: string[]; items: SignedItem[] }> {
  const throwaway = await createThrowawayDataItemSigner();
  if (!throwaway.ok) {
    throw new StorageUploadRefusal("signing_failed", {
      signerCause: throwaway.cause,
    });
  }
  try {
    const photoIds: string[] = [];
    const items: SignedItem[] = [];
    for (const photo of photos) {
      // Before signing: raw payload alone must not exceed the free ceiling.
      if (photo.data.byteLength > freeUploadLimitBytes) {
        throw new StorageUploadRefusal("photo_over_free_limit", {
          detail: String(freeUploadLimitBytes),
        });
      }
      const dataItem = createData(photo.data, throwaway.value.signer, {
        tags: buildStorageItemTags(photo),
      });
      await signWith(() => dataItem.sign(throwaway.value.signer));
      const bytes = dataItem.getRaw();
      if (bytes.byteLength > freeUploadLimitBytes) {
        throw new StorageUploadRefusal("photo_over_free_limit", {
          detail: String(freeUploadLimitBytes),
        });
      }
      photoIds.push(dataItem.id);
      items.push({
        kind: "photo",
        id: dataItem.id,
        bytes,
        priceWinc: 0n,
      });
    }
    return { photoIds, items };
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

  // Upload `/info` first: photo free ceiling is required before signing photos.
  const uploadInfo = await turboGetUploadInfo({
    uploadBase: plan.uploadBase,
    fetchImpl,
  });
  if (uploadInfo.kind !== "info") {
    throw new StorageUploadRefusal("quote_unavailable", {
      detail: "upload_info",
    });
  }
  const freeUploadLimitBytes = uploadInfo.freeUploadLimitBytes;

  // 2. Sign everything first (photos under one throwaway, then user items).
  checkAbort();
  const signed: SignedItem[] = [];
  let photoIds: string[] = [];
  if (photos.length > 0) {
    const photosSigned = await signPhotoItems(photos, freeUploadLimitBytes);
    photoIds = photosSigned.photoIds;
    signed.push(...photosSigned.items);
  }
  const photoUris = photoIds.map(storageArUri);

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
  // 4. Free tier for user-signed items only. Photos never enter the paid sum.
  //    A 402 on a user-signed item still deposits for remaining paid items.
  const payer = storagePayerAddress(session.account);
  const free = await turboGetFree({
    paymentBase: plan.paymentBase,
    address: payer,
    fetchImpl,
  });
  const userSigned = signed.filter((i) => i.kind === "item");
  const paidWinc = paidWincForSignedItems(userSigned, uploadInfo, free);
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
        if (result.cause === "deposit_record_unreadable") {
          throw new StorageDepositRefusal("deposit_record_unreadable", {
            creditHolderName: result.creditHolderName,
            ...(result.detail != null ? { detail: result.detail } : {}),
            ...(result.guard != null ? { guard: result.guard } : {}),
            ...(result.txId != null ? { txId: result.txId } : {}),
          });
        }
        if (result.cause === "deposit_ack_protocol") {
          throw new StorageDepositRefusal("deposit_ack_protocol", {
            creditHolderName: result.creditHolderName,
            txId: result.txId!,
            ...(result.detail != null ? { detail: result.detail } : {}),
            ...(result.guard != null ? { guard: result.guard } : {}),
          });
        }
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

  // 5. Post photos, then user-signed items.
  let photoIndex = 0;
  let announcedUser = false;
  for (let index = 0; index < signed.length; index++) {
    const item = signed[index]!;
    if (item.kind === "photo") {
      args.onProgress?.({
        kind: "photos",
        current: photoIndex,
        total: photos.length,
        batch: photos.length > 1,
      });
    } else if (!announcedUser) {
      announcedUser = true;
      args.onProgress?.({ kind: "metadata" });
    }
    await postSignedItem({
      item,
      remainingWinc: () =>
        signed
          .slice(index)
          .filter((i) => i.kind === "item")
          .reduce((sum, i) => sum + i.priceWinc, 0n),
      plan,
      fetchImpl,
      sleep,
      checkAbort,
      ensureCredit,
    });
    if (item.kind === "photo") {
      photoIndex++;
      args.onProgress?.({
        kind: "photos",
        current: photoIndex,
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
 * Sum winc for user-signed items that are not free.
 * An item is free only when its size ≤ upload `freeUploadLimitBytes` and the
 * free items together fit wallet `bytesRemaining` (`null` = unlimited).
 * Unknown upload info or free status → nothing is free (paid path).
 * Callers must pass only user-signed items — photo items are free by
 * construction and never appear here.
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
        // Throwaway-signed photos are free by construction — never deposit for them.
        if (item.kind === "photo") {
          throw new StorageUploadRefusal("photo_payment_required", {
            status: 402,
          });
        }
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
