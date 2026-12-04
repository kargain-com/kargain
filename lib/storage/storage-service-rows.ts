/**
 * Pure Turbo service / namespace table — no commercial-active or RPC imports.
 * Owned with storage-upload-plan; next-image reads gateways from here at build.
 * (Loaded via next.config — package imports only, no `@/` aliases.)
 */

import { getAddress, isAddress } from "viem";

export type StoragePaymentToken = "base-eth" | "ethereum" | "solana";

export type StorageServiceId = "turbo-ardrive" | "turbo-ario-sandbox";

/**
 * Every payment token a service accepts has a pinned, well-formed deposit
 * address — required by type; validated once when the row is built.
 */
export type PinnedDepositAddresses = Readonly<
  Record<StoragePaymentToken, string>
>;

export type StorageServiceRow = {
  id: StorageServiceId;
  uploadBase: string;
  paymentBase: string;
  /** Ordered read gateways; first is the service-declared gateway. */
  readGateways: readonly string[];
  maxSingleRequestBytes: number;
  pinnedDepositAddresses: PinnedDepositAddresses;
};

export type StorageNamespaceRow = {
  serviceId: StorageServiceId;
  paymentToken: StoragePaymentToken;
};

/** 10 MiB — refuse before signing (ADR 0017 Decision 8). */
export const STORAGE_MAX_SINGLE_REQUEST_BYTES = 10 * 1024 * 1024;

/** Solana Devnet commercial namespace (LayerZero EID 40168 → reserved band). */
export const STORAGE_SOLANA_DEVNET_NAMESPACE = 2_000_040_168;

const EVM_TOKENS = ["base-eth", "ethereum"] as const;

/**
 * Plausible SVM pin shape for the row boundary (length + no 0/O/I/l).
 * Canonical base58 encode/decode stays in lib/web3/protocol-address.ts.
 */
function isPlausibleSvmPin(address: string): boolean {
  const s = address.trim();
  if (s.length < 32 || s.length > 44) return false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "0" || ch === "O" || ch === "I" || ch === "l") return false;
    const c = ch.charCodeAt(0);
    const ok =
      (c >= 49 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122);
    if (!ok) return false;
  }
  return true;
}

/**
 * One check at the row boundary: every token is present and well-formed.
 * EVM pins are checksummed via viem; Solana pins must be plausible pubkeys.
 */
export function requirePinnedDepositAddresses(
  raw: PinnedDepositAddresses,
): PinnedDepositAddresses {
  const out = { ...raw };
  for (const token of EVM_TOKENS) {
    const addr = raw[token];
    if (!isAddress(addr, { strict: true })) {
      throw new Error(
        `storage service pin for ${token} is not a well-formed EVM address`,
      );
    }
    out[token] = getAddress(addr);
  }
  if (!isPlausibleSvmPin(raw.solana)) {
    throw new Error(
      "storage service pin for solana is not a well-formed SVM pubkey",
    );
  }
  return out;
}

const TURBO_ARDRIVE: StorageServiceRow = {
  id: "turbo-ardrive",
  uploadBase: "https://upload.ardrive.io/v1",
  paymentBase: "https://payment.ardrive.io/v1",
  readGateways: ["https://turbo-gateway.com", "https://arweave.net"],
  maxSingleRequestBytes: STORAGE_MAX_SINGLE_REQUEST_BYTES,
  pinnedDepositAddresses: requirePinnedDepositAddresses({
    ethereum: "0x6A0A10FFD285c971B841bee8892878c0d583Bf67",
    "base-eth": "0x6A0A10FFD285c971B841bee8892878c0d583Bf67",
    solana: "HepiT2k93CFQaSB7i3ZNXhybZKn5MeWiv3UkLsaJKk4i",
  }),
};

const TURBO_ARIO_SANDBOX: StorageServiceRow = {
  id: "turbo-ario-sandbox",
  uploadBase: "https://upload.services.ar-io.dev/v1",
  paymentBase: "https://payment.services.ar-io.dev/v1",
  readGateways: ["https://ar-io.dev"],
  maxSingleRequestBytes: STORAGE_MAX_SINGLE_REQUEST_BYTES,
  pinnedDepositAddresses: requirePinnedDepositAddresses({
    ethereum: "0x9B13eb5096264B12532b8C648Eba4A662b4078ce",
    "base-eth": "0x9B13eb5096264B12532b8C648Eba4A662b4078ce",
    solana: "Bg5HnSVtgHVXEGqJYWqxWad9Vrcgva9JrKw3XFSEGvaB",
  }),
};

export const STORAGE_SERVICES: Readonly<
  Record<StorageServiceId, StorageServiceRow>
> = {
  "turbo-ardrive": TURBO_ARDRIVE,
  "turbo-ario-sandbox": TURBO_ARIO_SANDBOX,
};

export const STORAGE_BY_NAMESPACE: Readonly<
  Record<number, StorageNamespaceRow>
> = {
  84532: { serviceId: "turbo-ario-sandbox", paymentToken: "base-eth" },
  11155111: { serviceId: "turbo-ario-sandbox", paymentToken: "ethereum" },
  [STORAGE_SOLANA_DEVNET_NAMESPACE]: {
    serviceId: "turbo-ario-sandbox",
    paymentToken: "solana",
  },
};

export function storageServiceRow(
  serviceId: StorageServiceId,
): StorageServiceRow {
  return STORAGE_SERVICES[serviceId];
}

export function storageNamespaceRow(
  namespace: number,
): StorageNamespaceRow | null {
  return STORAGE_BY_NAMESPACE[namespace] ?? null;
}

/** All distinct read-gateway bases from every service row (for next/image). */
export function allStorageReadGatewayBases(): string[] {
  const bases = new Set<string>();
  for (const row of Object.values(STORAGE_SERVICES)) {
    for (const g of row.readGateways) {
      bases.add(g.replace(/\/$/, ""));
    }
  }
  return [...bases].sort();
}

/**
 * Bridge-connected namespaces must share one storage service (URI portability).
 */
export function bridgeConnectedNamespacesShareService(
  namespaces: readonly number[],
): boolean {
  const services = new Set<StorageServiceId>();
  for (const ns of namespaces) {
    const row = STORAGE_BY_NAMESPACE[ns];
    if (row == null) continue;
    services.add(row.serviceId);
  }
  return services.size <= 1;
}
