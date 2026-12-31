import type { StructuredPayloadDraft } from "@/lib/svm/parse-transaction-ingest";
import { parseTransactionForIngest } from "@/lib/svm/parse-transaction-ingest";
import { followedProgramsFromStack } from "@/lib/svm/ingest-config";
import { RPC_MAX_SUPPORTED_TRANSACTION_VERSION } from "@/lib/svm/rpc-max-supported-transaction-version";
import { postSolanaJsonRpc } from "@/lib/svm/solana-json-rpc";
import type { SvmCommercialActiveStack } from "@/lib/web3/commercial-active";
import type { SvmKeyedAccountSource } from "@/lib/web3/svm-keyed-read";
import {
  createSvmFundingTxConfirmPort,
  createSvmTxConfirmPort,
  type SvmTxConfirmPort,
} from "@/lib/web3/svm-tx-confirm";

/**
 * Per-request bound for product Solana JSON-RPC reads (getLatestBlockhash,
 * getBlockHeight, getMultipleAccounts, getAccountInfo, getBalance,
 * getMinimumBalanceForRentExemption, getFeeForMessage, getSignatureStatuses,
 * getTransaction).
 *
 * Bound rule: max(3_000, ceil_to_second(max(10 × p95, 3 × max))).
 * Measured on product_rpc (public Solana Devnet), n=100 per method.
 * Class bound = max derived = 5_000 (getTransaction p50=366.6 p95=463.4
 * max=477.2). Lighter methods derive to the 3_000 floor.
 */
export const SVM_PRODUCT_RPC_TIMEOUT_MS = 5_000;

type SignatureStatusRow = {
  confirmationStatus?: string | null;
  err?: unknown;
  slot?: number | bigint | null;
} | null;

type GetTransactionResult = {
  slot?: number;
  meta?: {
    err?: unknown;
    logMessages?: string[] | null;
  } | null;
} | null;

type GetLatestBlockhashRpcValue = {
  blockhash?: string;
  lastValidBlockHeight?: number | string;
} | null;

type GetAccountInfoRpcValue = {
  data?: [string, string] | string;
  executable?: boolean;
  lamports?: number;
  owner?: string;
} | null;

/**
 * Browser/public Solana RPC for product writes and confirms.
 * Fail closed when unset — no silent public Devnet invent in the owner.
 */
export function productSvmRpcUrl(): string | null {
  const url = process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim();
  return url && url.length > 0 ? url : null;
}

export function productSvmRpcUrlRefusalCopy(): string {
  return "Solana RPC is not configured for this network.";
}

export type SvmLatestBlockhash = {
  blockhash: string;
  lastValidBlockHeight: bigint;
};

export type FetchSvmLatestBlockhashCause =
  | "blockhash_unavailable"
  | "blockhash_expired";

export type FetchSvmLatestBlockhashResult =
  | { ok: true; value: SvmLatestBlockhash }
  | {
      ok: false;
      cause: FetchSvmLatestBlockhashCause;
      detail: string;
    };

/**
 * Latest blockhash for product SVM writes — same transport as confirm/getTransaction.
 * No retry loop; missing/malformed/expired are named refusals.
 */
export async function fetchProductSvmLatestBlockhash(opts?: {
  /** Injected tip height for expiry checks (tests). Default: `getBlockHeight`. */
  fetchBlockHeight?: (rpcUrl: string) => Promise<bigint>;
}): Promise<FetchSvmLatestBlockhashResult> {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    return {
      ok: false,
      cause: "blockhash_unavailable",
      detail: productSvmRpcUrlRefusalCopy(),
    };
  }
  let value: GetLatestBlockhashRpcValue;
  try {
    const result = await postSolanaJsonRpc<{ value: GetLatestBlockhashRpcValue }>(
      rpcUrl,
      "getLatestBlockhash",
      [{ commitment: "confirmed" }],
      SVM_PRODUCT_RPC_TIMEOUT_MS,
    );
    value = result.value;
  } catch (err) {
    return {
      ok: false,
      cause: "blockhash_unavailable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const blockhash =
    typeof value?.blockhash === "string" ? value.blockhash.trim() : "";
  if (blockhash.length === 0) {
    return {
      ok: false,
      cause: "blockhash_unavailable",
      detail: "getLatestBlockhash returned no blockhash",
    };
  }
  let lastValidBlockHeight: bigint;
  try {
    lastValidBlockHeight = BigInt(value?.lastValidBlockHeight ?? "");
  } catch {
    return {
      ok: false,
      cause: "blockhash_unavailable",
      detail: "getLatestBlockhash returned no lastValidBlockHeight",
    };
  }

  const fetchHeight =
    opts?.fetchBlockHeight ??
    (async (url: string) => {
      const height = await postSolanaJsonRpc<number | string>(
        url,
        "getBlockHeight",
        [{ commitment: "confirmed" }],
        SVM_PRODUCT_RPC_TIMEOUT_MS,
      );
      return BigInt(height);
    });

  let tip: bigint;
  try {
    tip = await fetchHeight(rpcUrl);
  } catch (err) {
    return {
      ok: false,
      cause: "blockhash_unavailable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  if (tip > lastValidBlockHeight) {
    return {
      ok: false,
      cause: "blockhash_expired",
      detail: `tip ${tip} > lastValidBlockHeight ${lastValidBlockHeight}`,
    };
  }

  return {
    ok: true,
    value: { blockhash, lastValidBlockHeight },
  };
}

export type FetchSvmAccountDataCause =
  | "rpc_unavailable"
  | "account_not_found"
  | "malformed_response";

/**
 * One Solana account from product RPC — data bytes plus the program that owns
 * the account (wire `owner`). Required for Core AssetV1 refuse-by-program.
 */
export type SvmAccountData = {
  data: Uint8Array;
  owner: string;
  /** Account lamports from the same `getAccountInfo` / `getMultipleAccounts` read. */
  lamports: bigint;
};

/** Bytes from a fetch / keyed success value (never invents empty). */
export function svmAccountDataBytes(account: SvmAccountData): Uint8Array {
  return account.data;
}

/** Type guard for keyed-multicall SVM success payloads. */
export function isSvmAccountData(value: unknown): value is SvmAccountData {
  if (value == null || typeof value !== "object") return false;
  const v = value as { data?: unknown; owner?: unknown; lamports?: unknown };
  return (
    v.data instanceof Uint8Array &&
    typeof v.owner === "string" &&
    typeof v.lamports === "bigint"
  );
}

/** Wrap raw account bytes with a program owner (tests / injects). */
export function svmAccountData(
  data: Uint8Array,
  owner: string,
  lamports: bigint = 0n,
): SvmAccountData {
  return { data, owner, lamports };
}

function lamportsFromWire(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  return null;
}

export type FetchSvmAccountDataResult =
  | { ok: true; value: SvmAccountData }
  | {
      ok: false;
      cause: FetchSvmAccountDataCause;
      detail: string;
    };

/** Per-account result from {@link fetchProductSvmAccountsData} (order matches input). */
export type FetchSvmAccountsDataResult =
  | { ok: true; values: FetchSvmAccountDataResult[] }
  | {
      ok: false;
      cause: "rpc_unavailable";
      detail: string;
    };

function decodeAccountInfoValue(
  value: GetAccountInfoRpcValue,
  accountLabel: string,
): FetchSvmAccountDataResult {
  if (value == null) {
    return {
      ok: false,
      cause: "account_not_found",
      detail: `account read returned null for ${accountLabel}`,
    };
  }
  const owner =
    typeof value.owner === "string" && value.owner.length > 0
      ? value.owner
      : null;
  if (owner == null) {
    return {
      ok: false,
      cause: "malformed_response",
      detail: `account owner missing for ${accountLabel}`,
    };
  }
  const data = value.data;
  if (!Array.isArray(data) || data.length < 2) {
    return {
      ok: false,
      cause: "malformed_response",
      detail: "account data is not a base64 tuple",
    };
  }
  const [b64, encoding] = data;
  if (encoding !== "base64" || typeof b64 !== "string") {
    return {
      ok: false,
      cause: "malformed_response",
      detail: `account unexpected encoding: ${String(encoding)}`,
    };
  }
  const lamports = lamportsFromWire(value.lamports);
  if (lamports == null) {
    return {
      ok: false,
      cause: "malformed_response",
      detail: `account lamports missing for ${accountLabel}`,
    };
  }
  try {
    const binary =
      typeof atob === "function"
        ? Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
        : Uint8Array.from(Buffer.from(b64, "base64"));
    return { ok: true, value: { data: binary, owner, lamports } };
  } catch (err) {
    return {
      ok: false,
      cause: "malformed_response",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Batch account data for product SVM keyed reads — one `getMultipleAccounts`.
 * Absent accounts are named per slot (`account_not_found`); never empty buffers.
 * Deduplicates the wire list; results are remapped to the caller's order.
 */
export async function fetchProductSvmAccountsData(
  accounts: readonly string[],
): Promise<FetchSvmAccountsDataResult> {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    return {
      ok: false,
      cause: "rpc_unavailable",
      detail: productSvmRpcUrlRefusalCopy(),
    };
  }
  if (accounts.length === 0) {
    return { ok: true, values: [] };
  }

  const unique: string[] = [];
  const firstIndex = new Map<string, number>();
  for (const account of accounts) {
    if (!firstIndex.has(account)) {
      firstIndex.set(account, unique.length);
      unique.push(account);
    }
  }

  let wireValues: GetAccountInfoRpcValue[];
  try {
    const result = await postSolanaJsonRpc<{
      value: GetAccountInfoRpcValue[];
    }>(
      rpcUrl,
      "getMultipleAccounts",
      [unique, { encoding: "base64", commitment: "confirmed" }],
      SVM_PRODUCT_RPC_TIMEOUT_MS,
    );
    if (!Array.isArray(result.value) || result.value.length !== unique.length) {
      return {
        ok: false,
        cause: "rpc_unavailable",
        detail: "getMultipleAccounts returned malformed value array",
      };
    }
    wireValues = result.value;
  } catch (err) {
    return {
      ok: false,
      cause: "rpc_unavailable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const decodedUnique = unique.map((account, i) =>
    decodeAccountInfoValue(wireValues[i] ?? null, account),
  );
  return {
    ok: true,
    values: accounts.map((account) => {
      const idx = firstIndex.get(account);
      return idx == null
        ? {
            ok: false as const,
            cause: "malformed_response" as const,
            detail: `missing unique index for ${account}`,
          }
        : decodedUnique[idx]!;
    }),
  };
}

/**
 * Single-account convenience — same decode path as the batch door (length-1).
 * Write-path freshness (AppendRecord etc.) uses this; keyed batches use the multi door.
 */
export async function fetchProductSvmAccountData(
  account: string,
): Promise<FetchSvmAccountDataResult> {
  const batch = await fetchProductSvmAccountsData([account]);
  if (!batch.ok) {
    return { ok: false, cause: batch.cause, detail: batch.detail };
  }
  return (
    batch.values[0] ?? {
      ok: false,
      cause: "malformed_response",
      detail: "empty batch result for single account",
    }
  );
}

/**
 * Product {@link SvmKeyedAccountSource}: one `getMultipleAccounts` per batch.
 * Not-found → null slot (keyed-read names the miss). Other refusals keep typed causes.
 */
export function createProductSvmKeyedAccountSource(): SvmKeyedAccountSource {
  return {
    getAccountsData: async (accounts: readonly string[]) => {
      const batch = await fetchProductSvmAccountsData(accounts);
      if (!batch.ok) {
        return { ok: false, cause: batch.cause, detail: batch.detail };
      }
      const values: (SvmAccountData | null)[] = [];
      for (const result of batch.values) {
        if (result.ok) {
          values.push(result.value);
          continue;
        }
        if (result.cause === "account_not_found") {
          values.push(null);
          continue;
        }
        return { ok: false, cause: result.cause, detail: result.detail };
      }
      return { ok: true, values };
    },
  };
}

/**
 * Product getSignatureStatuses — transport for {@link createProductSvmTxConfirmPort}.
 */
export async function fetchProductSvmSignatureStatuses(
  signatures: string[],
): Promise<ReadonlyArray<SignatureStatusRow>> {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    throw new Error(productSvmRpcUrlRefusalCopy());
  }
  const result = await postSolanaJsonRpc<{ value: SignatureStatusRow[] }>(
    rpcUrl,
    "getSignatureStatuses",
    [signatures],
    SVM_PRODUCT_RPC_TIMEOUT_MS,
  );
  return result.value;
}

async function fetchProductSvmBlockHeight(rpcUrl: string): Promise<bigint> {
  const height = await postSolanaJsonRpc<number | string>(
    rpcUrl,
    "getBlockHeight",
    [{ commitment: "confirmed" }],
    SVM_PRODUCT_RPC_TIMEOUT_MS,
  );
  return BigInt(height);
}

/** Block height at `finalized` commitment — storage-deposit "not sent" decisions. */
export async function fetchProductSvmFinalizedBlockHeight(): Promise<bigint> {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    throw new Error(productSvmRpcUrlRefusalCopy());
  }
  const height = await postSolanaJsonRpc<number | string>(
    rpcUrl,
    "getBlockHeight",
    [{ commitment: "finalized" }],
    SVM_PRODUCT_RPC_TIMEOUT_MS,
  );
  return BigInt(height);
}

type ParsedTransferInstruction = {
  program?: string;
  parsed?: {
    type?: string;
    info?: { source?: string; destination?: string; lamports?: number | string };
  };
};

type SignaturesForAddressRow = { signature?: string; err?: unknown } | null;

type GetParsedTransactionResult = {
  transaction?: {
    message?: {
      recentBlockhash?: string;
      instructions?: ParsedTransferInstruction[];
    };
  };
} | null;

export type FindSvmDepositSignatureResult =
  | { kind: "found"; signature: string }
  | { kind: "none" }
  | { kind: "unavailable" };

/** Recent payer signatures scanned for a deposit by blockhash. */
const SVM_DEPOSIT_SCAN_LIMIT = 50;

/**
 * Payer signature whose transaction used `blockhash` and transfers exactly
 * `lamports` to `to` (system program). Never throws.
 */
export async function findProductSvmDepositSignature(args: {
  payer: string;
  blockhash: string;
  to: string;
  lamports: bigint;
  excluded: readonly string[];
}): Promise<FindSvmDepositSignatureResult> {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) return { kind: "unavailable" };
  try {
    const rows = await postSolanaJsonRpc<SignaturesForAddressRow[]>(
      rpcUrl,
      "getSignaturesForAddress",
      [args.payer, { limit: SVM_DEPOSIT_SCAN_LIMIT, commitment: "confirmed" }],
      SVM_PRODUCT_RPC_TIMEOUT_MS,
    );
    for (const row of rows) {
      const signature = row?.signature;
      if (typeof signature !== "string" || args.excluded.includes(signature)) {
        continue;
      }
      const tx = await postSolanaJsonRpc<GetParsedTransactionResult>(
        rpcUrl,
        "getTransaction",
        [
          signature,
          {
            commitment: "confirmed",
            encoding: "jsonParsed",
            maxSupportedTransactionVersion: RPC_MAX_SUPPORTED_TRANSACTION_VERSION,
          },
        ],
        SVM_PRODUCT_RPC_TIMEOUT_MS,
      );
      const message = tx?.transaction?.message;
      if (message?.recentBlockhash !== args.blockhash) continue;
      for (const ix of message.instructions ?? []) {
        const info = ix.parsed?.info;
        if (
          ix.program === "system" &&
          ix.parsed?.type === "transfer" &&
          info?.source === args.payer &&
          info.destination === args.to &&
          info.lamports != null &&
          BigInt(info.lamports) === args.lamports
        ) {
          return { kind: "found", signature };
        }
      }
    }
    return { kind: "none" };
  } catch {
    return { kind: "unavailable" };
  }
}

async function fetchProductSvmTransactionLogMessages(
  rpcUrl: string,
  signature: string,
): Promise<readonly string[] | null> {
  const tx = await postSolanaJsonRpc<GetTransactionResult>(
    rpcUrl,
    "getTransaction",
    [
      signature,
      {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: RPC_MAX_SUPPORTED_TRANSACTION_VERSION,
      },
    ],
    SVM_PRODUCT_RPC_TIMEOUT_MS,
  );
  return tx?.meta?.logMessages ?? null;
}

/**
 * JSON-RPC confirm port at owner commitment.
 * Uses plain fetch to stay outside wallet-adapter and Solana SDK graph rules.
 */
export function createProductSvmTxConfirmPort(
  stack: SvmCommercialActiveStack,
): SvmTxConfirmPort {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    throw new Error(productSvmRpcUrlRefusalCopy());
  }
  return createSvmTxConfirmPort({
    stack,
    getSignatureStatuses: fetchProductSvmSignatureStatuses,
    getBlockHeight: () => fetchProductSvmBlockHeight(rpcUrl),
    getTransactionLogMessages: (signature) =>
      fetchProductSvmTransactionLogMessages(rpcUrl, signature),
  });
}

/**
 * JSON-RPC confirm port for storage funding — success only at `finalized`.
 */
export function createProductSvmFundingTxConfirmPort(
  stack: SvmCommercialActiveStack,
): SvmTxConfirmPort {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    throw new Error(productSvmRpcUrlRefusalCopy());
  }
  return createSvmFundingTxConfirmPort({
    stack,
    getSignatureStatuses: fetchProductSvmSignatureStatuses,
    getBlockHeight: () => fetchProductSvmBlockHeight(rpcUrl),
    getTransactionLogMessages: (signature) =>
      fetchProductSvmTransactionLogMessages(rpcUrl, signature),
  });
}

/**
 * Fetch and parse D-28 structured payloads for one confirmed SVM transaction.
 * This reuses the ingest parser instead of inventing a second program-log decoder.
 */
export async function fetchSvmTransactionStructuredPayloads(args: {
  stack: SvmCommercialActiveStack;
  signature: string;
  slotHint?: bigint;
}): Promise<StructuredPayloadDraft[]> {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    throw new Error(productSvmRpcUrlRefusalCopy());
  }
  const tx = await postSolanaJsonRpc<GetTransactionResult>(
    rpcUrl,
    "getTransaction",
    [
      args.signature,
      {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: RPC_MAX_SUPPORTED_TRANSACTION_VERSION,
      },
    ],
    SVM_PRODUCT_RPC_TIMEOUT_MS,
  );
  if (!tx) {
    throw new Error("Solana transaction could not be loaded after confirmation.");
  }
  const slot =
    typeof tx.slot === "number"
      ? tx.slot
      : typeof args.slotHint === "bigint"
        ? Number(args.slotHint)
        : 0;
  const parsed = parseTransactionForIngest({
    namespace: Number(args.stack.namespace),
    slot,
    txIndexInBlock: 0,
    txSignature: args.signature,
    logMessages: tx.meta?.logMessages,
    metaErr: tx.meta?.err ?? null,
    followedPrograms: followedProgramsFromStack(args.stack),
  });
  return parsed.payloads;
}

export type FetchSvmLamportsCause = "rpc_unavailable" | "malformed_response";

export type FetchSvmLamportsResult =
  | { ok: true; lamports: bigint }
  | { ok: false; cause: FetchSvmLamportsCause; detail: string };

/** Product `getBalance` — lamports of one account. Missing account is 0. */
export async function fetchProductSvmBalance(
  account: string,
): Promise<FetchSvmLamportsResult> {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    return {
      ok: false,
      cause: "rpc_unavailable",
      detail: productSvmRpcUrlRefusalCopy(),
    };
  }
  try {
    const result = await postSolanaJsonRpc<{ value?: unknown }>(
      rpcUrl,
      "getBalance",
      [account, { commitment: "confirmed" }],
      SVM_PRODUCT_RPC_TIMEOUT_MS,
    );
    const raw = result?.value;
    if (typeof raw !== "number" && typeof raw !== "string" && typeof raw !== "bigint") {
      return {
        ok: false,
        cause: "malformed_response",
        detail: "getBalance returned no value",
      };
    }
    return { ok: true, lamports: BigInt(raw) };
  } catch (err) {
    return {
      ok: false,
      cause: "rpc_unavailable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export type FetchSvmRentCause = "rpc_unavailable" | "malformed_response";

export type FetchSvmRentResult =
  | { ok: true; lamports: bigint }
  | { ok: false; cause: FetchSvmRentCause; detail: string };

/** Product `getMinimumBalanceForRentExemption` for a given account space. */
export async function fetchProductSvmRentExemption(
  space: number,
): Promise<FetchSvmRentResult> {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    return {
      ok: false,
      cause: "rpc_unavailable",
      detail: productSvmRpcUrlRefusalCopy(),
    };
  }
  if (!Number.isInteger(space) || space < 0) {
    return {
      ok: false,
      cause: "malformed_response",
      detail: "rent space must be a non-negative integer",
    };
  }
  try {
    const result = await postSolanaJsonRpc<unknown>(
      rpcUrl,
      "getMinimumBalanceForRentExemption",
      [space],
      SVM_PRODUCT_RPC_TIMEOUT_MS,
    );
    if (
      typeof result !== "number" &&
      typeof result !== "string" &&
      typeof result !== "bigint"
    ) {
      return {
        ok: false,
        cause: "malformed_response",
        detail: "getMinimumBalanceForRentExemption returned no lamports",
      };
    }
    return { ok: true, lamports: BigInt(result) };
  } catch (err) {
    return {
      ok: false,
      cause: "rpc_unavailable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export type FetchSvmFeeCause = "rpc_unavailable" | "malformed_response";

export type FetchSvmFeeResult =
  | { ok: true; lamports: bigint }
  | { ok: false; cause: FetchSvmFeeCause; detail: string };

/**
 * Product `getFeeForMessage`. `messageBase64` is the compiled message bytes,
 * base64-encoded — never a constant fee.
 */
export async function fetchProductSvmFeeForMessage(
  messageBase64: string,
): Promise<FetchSvmFeeResult> {
  const rpcUrl = productSvmRpcUrl();
  if (!rpcUrl) {
    return {
      ok: false,
      cause: "rpc_unavailable",
      detail: productSvmRpcUrlRefusalCopy(),
    };
  }
  if (messageBase64.trim().length === 0) {
    return {
      ok: false,
      cause: "malformed_response",
      detail: "fee message is empty",
    };
  }
  try {
    const result = await postSolanaJsonRpc<{ value?: unknown }>(
      rpcUrl,
      "getFeeForMessage",
      [messageBase64, { commitment: "confirmed" }],
      SVM_PRODUCT_RPC_TIMEOUT_MS,
    );
    const raw = result?.value;
    if (raw == null) {
      return {
        ok: false,
        cause: "malformed_response",
        detail: "getFeeForMessage returned no fee",
      };
    }
    if (typeof raw !== "number" && typeof raw !== "string" && typeof raw !== "bigint") {
      return {
        ok: false,
        cause: "malformed_response",
        detail: "getFeeForMessage returned a non-numeric fee",
      };
    }
    return { ok: true, lamports: BigInt(raw) };
  } catch (err) {
    return {
      ok: false,
      cause: "rpc_unavailable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
