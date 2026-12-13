/**
 * Pure Turbo service / namespace table — no commercial-active or RPC imports.
 * Owned with storage-upload-plan; next-image reads gateways from here at build.
 * (Loaded via next.config — no package imports that need `@/`.)
 *
 * Pin presence is guaranteed by {@link PinnedDepositAddresses}. Well-formedness
 * of the constant pins is proven in tests via protocol-address / viem owners —
 * not re-checked at module load.
 */

import { LOCALHOST_CHAIN_ID } from "../web3/local-chain";

export type StoragePaymentToken = "base-eth" | "ethereum" | "solana";

export type StorageServiceId = "turbo-ardrive" | "turbo-ario-sandbox";

export type StorageDataRetention = "permanent" | "ephemeral";

/**
 * Every payment token a service accepts has a pinned deposit address —
 * required by type (no Partial).
 */
export type PinnedDepositAddresses = Readonly<
  Record<StoragePaymentToken, string>
>;

export type StorageServiceRow = {
  id: StorageServiceId;
  /**
   * User-facing name of the party that holds Turbo credit after a deposit
   * (disclosure + refusal / notice copy). Not a Kargain support desk.
   */
  creditHolderName: string;
  uploadBase: string;
  paymentBase: string;
  /** Ordered read gateways; first is the service-declared gateway. */
  readGateways: readonly string[];
  /**
   * Whether the service keeps data for good. `ephemeral` rows purge after
   * {@link retentionMs}; `permanent` rows keep data indefinitely.
   */
  dataRetention: StorageDataRetention;
  /**
   * Purge window for an `ephemeral` row (ADR 0017 Context 15). `null` when
   * `dataRetention` is `permanent` — absence is named, not invented as zero.
   */
  retentionMs: number | null;
  maxSingleRequestBytes: number;
  pinnedDepositAddresses: PinnedDepositAddresses;
};

/** ~3 days — ar.io sandbox retention (ADR 0017 Context 15). */
export const STORAGE_EPHEMERAL_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;

export type StorageNamespaceRow = {
  serviceId: StorageServiceId;
  paymentToken: StoragePaymentToken;
};

/** 10 MiB — refuse before signing (ADR 0017 Decision 8). */
export const STORAGE_MAX_SINGLE_REQUEST_BYTES = 10 * 1024 * 1024;

/** Solana Devnet commercial namespace (LayerZero EID 40168 → reserved band). */
export const STORAGE_SOLANA_DEVNET_NAMESPACE = 2_000_040_168;

const TURBO_ARDRIVE: StorageServiceRow = {
  id: "turbo-ardrive",
  creditHolderName: "Turbo",
  uploadBase: "https://upload.ardrive.io/v1",
  paymentBase: "https://payment.ardrive.io/v1",
  readGateways: ["https://turbo-gateway.com", "https://arweave.net"],
  dataRetention: "permanent",
  retentionMs: null,
  maxSingleRequestBytes: STORAGE_MAX_SINGLE_REQUEST_BYTES,
  pinnedDepositAddresses: {
    ethereum: "0x6A0A10FFD285c971B841bee8892878c0d583Bf67",
    "base-eth": "0x6A0A10FFD285c971B841bee8892878c0d583Bf67",
    solana: "HepiT2k93CFQaSB7i3ZNXhybZKn5MeWiv3UkLsaJKk4i",
  },
};

const TURBO_ARIO_SANDBOX: StorageServiceRow = {
  id: "turbo-ario-sandbox",
  creditHolderName: "Turbo",
  uploadBase: "https://upload.services.ar-io.dev/v1",
  paymentBase: "https://payment.services.ar-io.dev/v1",
  readGateways: ["https://ar-io.dev"],
  dataRetention: "ephemeral",
  retentionMs: STORAGE_EPHEMERAL_RETENTION_MS,
  maxSingleRequestBytes: STORAGE_MAX_SINGLE_REQUEST_BYTES,
  pinnedDepositAddresses: {
    ethereum: "0x9B13eb5096264B12532b8C648Eba4A662b4078ce",
    "base-eth": "0x9B13eb5096264B12532b8C648Eba4A662b4078ce",
    solana: "Bg5HnSVtgHVXEGqJYWqxWad9Vrcgva9JrKw3XFSEGvaB",
  },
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
  /**
   * Hardhat localhost is not commercial; the e2e stack is the sandbox stand, so
   * pending URIs there age against the sandbox retention (ADR 0020 amendment).
   */
  [LOCALHOST_CHAIN_ID]: {
    serviceId: "turbo-ario-sandbox",
    paymentToken: "base-eth",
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
