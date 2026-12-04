/**
 * Sole Turbo HTTP transport — the eight payment/upload endpoints.
 * Decoders follow the pinned Turbo payment shapes (ADR 0017 › Context). No alias chains.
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

/** Transport / 5xx / network → unavailable. Unknown body shape → protocol. */
export type TurboBalanceResult =
  | { kind: "balance"; winc: bigint }
  | { kind: "zero" }
  | { kind: "unavailable" }
  | { kind: "protocol" };

export type TurboFreeResult =
  | { kind: "free"; bytes: bigint }
  | { kind: "unlimited" }
  | { kind: "unavailable" }
  | { kind: "protocol" };

export type TurboBytesPriceResult =
  | { kind: "price"; winc: bigint }
  | { kind: "unavailable" }
  | { kind: "protocol" };

export type TurboTokenPriceResult =
  | { kind: "price"; winc: bigint }
  | { kind: "unavailable" }
  | { kind: "protocol" };

export type TurboInfoResult =
  | {
      kind: "info";
      addresses: Partial<Record<StoragePaymentToken, string>>;
    }
  | { kind: "unavailable" }
  | { kind: "protocol" };

/** Upload-service `/info` — per-item free ceiling (ADR 0017 › Context). */
export type TurboUploadInfoResult =
  | { kind: "info"; freeUploadLimitBytes: number }
  | { kind: "unavailable" }
  | { kind: "protocol" };

/** Bound excerpt kept on a protocol refusal (HTTP body evidence). */
export const TURBO_PROTOCOL_BODY_EXCERPT_CHARS = 500;

export type TurboSubmitResult =
  | { kind: "creditedTransaction" }
  | { kind: "pendingTransaction" }
  | { kind: "failedTransaction" }
  | { kind: "notFound" }
  | { kind: "unavailable" }
  | {
      kind: "protocol";
      /** HTTP status when known (decode-only paths may omit). */
      status?: number;
      /** Bounded body excerpt for support / refusal detail. */
      detail: string;
    };

function protocolDetailFromBody(bodyText: string): string {
  const t = bodyText.trim();
  if (t.length === 0) return "(empty body)";
  return t.length <= TURBO_PROTOCOL_BODY_EXCERPT_CHARS
    ? t
    : `${t.slice(0, TURBO_PROTOCOL_BODY_EXCERPT_CHARS)}…`;
}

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
  | { kind: "unavailable" }
  | { kind: "protocol" };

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

/** Compare deposit destinations: EVM checksum-insensitive; SVM exact. */
export function turboAddressesEqual(a: string, b: string): boolean {
  if (a.startsWith("0x") && b.startsWith("0x")) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

const SUBMIT_VARIANTS = [
  "creditedTransaction",
  "pendingTransaction",
  "failedTransaction",
] as const;

/** Top-level keys the sandbox may send beside the variant (recorded 2026-12-04). */
const SUBMIT_ADVISORY_KEYS = new Set(["message"]);

type SubmitVariant = (typeof SUBMIT_VARIANTS)[number];

/**
 * Decode a Turbo POST /account/balance/{token} JSON body.
 * Recorded sandbox shape: one variant key (`creditedTransaction` | …) plus an
 * optional advisory `message`. The variant's `destinationAddress` is the
 * **payer** (Turbo credit owner), not the on-chain deposit pin.
 */
export function decodeTurboSubmitBody(
  bodyText: string,
  args: { txId: string; creditAddress: string },
): Exclude<TurboSubmitResult, { kind: "notFound" | "unavailable" }> {
  const protocol = (): { kind: "protocol"; detail: string } => ({
    kind: "protocol",
    detail: protocolDetailFromBody(bodyText),
  });
  const obj = parseJsonObject(bodyText);
  if (obj == null) return protocol();

  const present = SUBMIT_VARIANTS.filter((k) => k in obj);
  if (present.length !== 1) return protocol();
  for (const key of Object.keys(obj)) {
    if (
      !(SUBMIT_VARIANTS as readonly string[]).includes(key) &&
      !SUBMIT_ADVISORY_KEYS.has(key)
    ) {
      return protocol();
    }
  }
  const variant = present[0]!;
  const payload = obj[variant];
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
    return protocol();
  }
  const row = payload as Record<string, unknown>;
  if (typeof row.transactionId !== "string" || row.transactionId.length === 0) {
    return protocol();
  }
  if (
    typeof row.destinationAddress !== "string" ||
    row.destinationAddress.length === 0
  ) {
    return protocol();
  }
  if (row.transactionId !== args.txId) return protocol();
  // Credited / pending: destinationAddress is the credit owner (payer).
  // failedTransaction may name a different destination.
  if (
    variant !== "failedTransaction" &&
    !turboAddressesEqual(row.destinationAddress, args.creditAddress)
  ) {
    return protocol();
  }
  return { kind: variant satisfies SubmitVariant };
}

/**
 * Spendable Turbo credit is `winc` (SDK getBalance primary; ADR 0017 credit unit).
 * `controlledWinc` / `effectiveBalance` are approval machinery — unused here.
 */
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
    if (obj == null) return { kind: "protocol" };
    const winc = parseWincField(obj.winc);
    if (winc == null) return { kind: "protocol" };
    return { kind: "balance", winc };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Free tier: SDK `bytesRemaining` (`null` = unlimited). */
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
    if (res.status === 404) return { kind: "free", bytes: 0n };
    if (res.status < 200 || res.status >= 300) return { kind: "unavailable" };
    const obj = parseJsonObject(await readText(res));
    if (obj == null) return { kind: "protocol" };
    if (!("bytesRemaining" in obj)) return { kind: "protocol" };
    if (obj.bytesRemaining === null) return { kind: "unlimited" };
    const bytes = parseWincField(obj.bytesRemaining);
    if (bytes == null) return { kind: "protocol" };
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
    const obj = parseJsonObject(await readText(res));
    if (obj == null) return { kind: "protocol" };
    const winc = parseWincField(obj.winc);
    if (winc == null) return { kind: "protocol" };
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
    const obj = parseJsonObject(await readText(res));
    if (obj == null) return { kind: "protocol" };
    const winc = parseWincField(obj.winc);
    if (winc == null) return { kind: "protocol" };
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
    if (obj == null) return { kind: "protocol" };
    const rawAddresses = obj.addresses;
    if (rawAddresses == null || typeof rawAddresses !== "object") {
      return { kind: "protocol" };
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

/**
 * Upload-service free-tier ceiling: `freeUploadLimitBytes` from `/info`
 * (sandbox capture; equals `freeTier.maxItemBytes`).
 */
export async function turboGetUploadInfo(args: {
  uploadBase: string;
  fetchImpl?: TurboFetch;
}): Promise<TurboUploadInfoResult> {
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as TurboFetch);
  const url = joinBase(args.uploadBase, "/info");
  try {
    const res = await fetchImpl(url, { method: "GET" });
    if (res.status < 200 || res.status >= 300) return { kind: "unavailable" };
    const obj = parseJsonObject(await readText(res));
    if (obj == null) return { kind: "protocol" };
    const limit = parseWincField(obj.freeUploadLimitBytes);
    if (limit == null || limit < 0n) return { kind: "protocol" };
    if (limit > BigInt(Number.MAX_SAFE_INTEGER)) return { kind: "protocol" };
    return { kind: "info", freeUploadLimitBytes: Number(limit) };
  } catch {
    return { kind: "unavailable" };
  }
}

export async function turboSubmitDeposit(args: {
  paymentBase: string;
  token: StoragePaymentToken;
  txId: string;
  /** Payer address whose Turbo balance the deposit credits. */
  creditAddress: string;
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
    const text = await readText(res);
    const decoded = decodeTurboSubmitBody(text, {
      txId: args.txId,
      creditAddress: args.creditAddress,
    });
    if (decoded.kind === "protocol") {
      return { kind: "protocol", status: res.status, detail: decoded.detail };
    }
    return decoded;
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
    if (text.length === 0) return { kind: "protocol" };
    const obj = parseJsonObject(text);
    if (obj != null) {
      if (typeof obj.status !== "string" || obj.status.length === 0) {
        return { kind: "protocol" };
      }
      return { kind: "exists", status: obj.status };
    }
    return { kind: "exists", status: text };
  } catch {
    return { kind: "unavailable" };
  }
}
