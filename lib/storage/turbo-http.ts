/**
 * Sole Turbo HTTP transport — the eight payment/upload endpoints.
 * Typed unions; never throws on HTTP status. Injectable fetch.
 */

import type { StoragePaymentToken } from "@/lib/storage/storage-upload-plan";

export type TurboFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
  },
) => Promise<{
  status: number;
  text: () => Promise<string>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}>;

export type TurboBalanceResult =
  | { kind: "balance"; winc: bigint }
  | { kind: "zero" }
  | { kind: "unavailable" };

export type TurboFreeResult =
  | { kind: "free"; bytes: bigint }
  | { kind: "unavailable" };

export type TurboBytesPriceResult =
  | { kind: "price"; winc: bigint }
  | { kind: "unavailable" };

export type TurboTokenPriceResult =
  | { kind: "price"; winc: bigint }
  | { kind: "unavailable" };

export type TurboInfoResult =
  | {
      kind: "info";
      addresses: Partial<Record<StoragePaymentToken, string>>;
    }
  | { kind: "unavailable" };

export type TurboSubmitResult =
  | { kind: "creditedTransaction" }
  | { kind: "pendingTransaction" }
  | { kind: "failedTransaction" }
  | { kind: "notFound" }
  | { kind: "unavailable" };

export type TurboPostResult =
  | { kind: "ok"; status: 200; body: string }
  | { kind: "accepted"; status: 202; body: string }
  | { kind: "paymentRequired"; status: 402 }
  | { kind: "tooLarge"; status: 413 }
  | { kind: "other"; status: number; body: string }
  | { kind: "unavailable" };

export type TurboStatusResult =
  | { kind: "exists"; status: string }
  | { kind: "absent" }
  | { kind: "unavailable" };

function joinBase(base: string, path: string): string {
  const b = base.replace(/\/$/, "");
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${b}${p}`;
}

async function readText(
  res: { status: number; text: () => Promise<string> },
): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function parseWincField(raw: unknown): bigint | null {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return BigInt(Math.trunc(raw));
  }
  if (typeof raw === "string" && /^-?\d+$/.test(raw)) {
    return BigInt(raw);
  }
  return null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (text.length === 0) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function turboGetBalance(args: {
  paymentBase: string;
  token: StoragePaymentToken;
  address: string;
  fetchImpl?: TurboFetch;
}): Promise<TurboBalanceResult> {
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as TurboFetch);
  const url = joinBase(
    args.paymentBase,
    `/account/balance/${encodeURIComponent(args.token)}?address=${encodeURIComponent(args.address)}`,
  );
  try {
    const res = await fetchImpl(url, { method: "GET" });
    if (res.status === 404) return { kind: "zero" };
    if (res.status < 200 || res.status >= 300) return { kind: "unavailable" };
    const obj = parseJsonObject(await readText(res));
    if (obj == null) return { kind: "unavailable" };
    const winc =
      parseWincField(obj.winc) ??
      parseWincField(obj.balance) ??
      parseWincField(obj.balanceAtomic);
    if (winc == null) return { kind: "unavailable" };
    return { kind: "balance", winc };
  } catch {
    return { kind: "unavailable" };
  }
}

export async function turboGetFree(args: {
  paymentBase: string;
  address: string;
  fetchImpl?: TurboFetch;
}): Promise<TurboFreeResult> {
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as TurboFetch);
  const url = joinBase(
    args.paymentBase,
    `/account/free?address=${encodeURIComponent(args.address)}`,
  );
  try {
    const res = await fetchImpl(url, { method: "GET" });
    if (res.status < 200 || res.status >= 300) return { kind: "unavailable" };
    const obj = parseJsonObject(await readText(res));
    if (obj == null) return { kind: "unavailable" };
    const bytes =
      parseWincField(obj.bytes) ??
      parseWincField(obj.freeBytes) ??
      parseWincField(obj.remaining);
    if (bytes == null) return { kind: "unavailable" };
    return { kind: "free", bytes };
  } catch {
    return { kind: "unavailable" };
  }
}

export async function turboGetPriceBytes(args: {
  paymentBase: string;
  bytes: number;
  fetchImpl?: TurboFetch;
}): Promise<TurboBytesPriceResult> {
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as TurboFetch);
  const url = joinBase(
    args.paymentBase,
    `/price/bytes/${encodeURIComponent(String(args.bytes))}`,
  );
  try {
    const res = await fetchImpl(url, { method: "GET" });
    if (res.status < 200 || res.status >= 300) return { kind: "unavailable" };
    const text = await readText(res);
    const asDirect = parseWincField(text.trim());
    if (asDirect != null) return { kind: "price", winc: asDirect };
    const obj = parseJsonObject(text);
    if (obj == null) return { kind: "unavailable" };
    const winc =
      parseWincField(obj.winc) ??
      parseWincField(obj.price) ??
      parseWincField(obj.cost);
    if (winc == null) return { kind: "unavailable" };
    return { kind: "price", winc };
  } catch {
    return { kind: "unavailable" };
  }
}

export async function turboGetPriceToken(args: {
  paymentBase: string;
  token: StoragePaymentToken;
  amountBaseUnits: bigint;
  fetchImpl?: TurboFetch;
}): Promise<TurboTokenPriceResult> {
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as TurboFetch);
  const url = joinBase(
    args.paymentBase,
    `/price/${encodeURIComponent(args.token)}/${encodeURIComponent(args.amountBaseUnits.toString())}`,
  );
  try {
    const res = await fetchImpl(url, { method: "GET" });
    if (res.status < 200 || res.status >= 300) return { kind: "unavailable" };
    const text = await readText(res);
    const asDirect = parseWincField(text.trim());
    if (asDirect != null) return { kind: "price", winc: asDirect };
    const obj = parseJsonObject(text);
    if (obj == null) return { kind: "unavailable" };
    const winc =
      parseWincField(obj.winc) ??
      parseWincField(obj.price) ??
      parseWincField(obj.cost);
    if (winc == null) return { kind: "unavailable" };
    return { kind: "price", winc };
  } catch {
    return { kind: "unavailable" };
  }
}

export async function turboGetInfo(args: {
  paymentBase: string;
  fetchImpl?: TurboFetch;
}): Promise<TurboInfoResult> {
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as TurboFetch);
  const url = joinBase(args.paymentBase, "/info");
  try {
    const res = await fetchImpl(url, { method: "GET" });
    if (res.status < 200 || res.status >= 300) return { kind: "unavailable" };
    const obj = parseJsonObject(await readText(res));
    if (obj == null) return { kind: "unavailable" };
    const rawAddresses = obj.addresses;
    if (rawAddresses == null || typeof rawAddresses !== "object") {
      return { kind: "unavailable" };
    }
    const addresses: Partial<Record<StoragePaymentToken, string>> = {};
    for (const token of ["base-eth", "ethereum", "solana"] as const) {
      const v = (rawAddresses as Record<string, unknown>)[token];
      if (typeof v === "string" && v.length > 0) {
        addresses[token] = v;
      }
    }
    return { kind: "info", addresses };
  } catch {
    return { kind: "unavailable" };
  }
}

export async function turboSubmitDeposit(args: {
  paymentBase: string;
  token: StoragePaymentToken;
  txId: string;
  fetchImpl?: TurboFetch;
}): Promise<TurboSubmitResult> {
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as TurboFetch);
  const url = joinBase(
    args.paymentBase,
    `/account/balance/${encodeURIComponent(args.token)}`,
  );
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tx_id: args.txId }),
    });
    if (res.status === 404) return { kind: "notFound" };
    if (res.status >= 500) return { kind: "unavailable" };
    if (res.status < 200 || res.status >= 300) return { kind: "unavailable" };
    const obj = parseJsonObject(await readText(res));
    if (obj == null) return { kind: "unavailable" };
    const status =
      typeof obj.status === "string"
        ? obj.status
        : typeof obj.transactionStatus === "string"
          ? obj.transactionStatus
          : null;
    if (status === "creditedTransaction" || status === "credited") {
      return { kind: "creditedTransaction" };
    }
    if (status === "pendingTransaction" || status === "pending") {
      return { kind: "pendingTransaction" };
    }
    if (status === "failedTransaction" || status === "failed") {
      return { kind: "failedTransaction" };
    }
    // Some responses nest under a key named after the variant.
    if ("creditedTransaction" in obj) return { kind: "creditedTransaction" };
    if ("pendingTransaction" in obj) return { kind: "pendingTransaction" };
    if ("failedTransaction" in obj) return { kind: "failedTransaction" };
    return { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

export async function turboPostDataItem(args: {
  uploadBase: string;
  token: StoragePaymentToken;
  bytes: Uint8Array;
  fetchImpl?: TurboFetch;
}): Promise<TurboPostResult> {
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as TurboFetch);
  const url = joinBase(
    args.uploadBase,
    `/tx/${encodeURIComponent(args.token)}`,
  );
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: args.bytes,
    });
    if (res.status === 402) return { kind: "paymentRequired", status: 402 };
    if (res.status === 413) return { kind: "tooLarge", status: 413 };
    const body = await readText(res);
    if (res.status === 200) return { kind: "ok", status: 200, body };
    if (res.status === 202) return { kind: "accepted", status: 202, body };
    if (res.status >= 500) return { kind: "unavailable" };
    return { kind: "other", status: res.status, body };
  } catch {
    return { kind: "unavailable" };
  }
}

export async function turboGetTxStatus(args: {
  uploadBase: string;
  id: string;
  fetchImpl?: TurboFetch;
}): Promise<TurboStatusResult> {
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as TurboFetch);
  const url = joinBase(
    args.uploadBase,
    `/tx/${encodeURIComponent(args.id)}/status`,
  );
  try {
    const res = await fetchImpl(url, { method: "GET" });
    if (res.status === 404) return { kind: "absent" };
    if (res.status < 200 || res.status >= 300) return { kind: "unavailable" };
    const text = (await readText(res)).trim();
    const obj = parseJsonObject(text);
    const status =
      (obj != null && typeof obj.status === "string" && obj.status) ||
      text ||
      "CONFIRMED";
    return { kind: "exists", status };
  } catch {
    return { kind: "unavailable" };
  }
}
