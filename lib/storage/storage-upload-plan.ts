import {
  allStorageReadGatewayBases,
  bridgeConnectedNamespacesShareService,
  STORAGE_BY_NAMESPACE,
  STORAGE_MAX_SINGLE_REQUEST_BYTES,
  STORAGE_SERVICES,
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  storageNamespaceRow,
  storageServiceRow,
  type StorageNamespaceRow,
  type StoragePaymentToken,
  type StorageServiceId,
  type StorageServiceRow,
} from "@/lib/storage/storage-service-rows";
import {
  COMMERCIAL_ACTIVE,
  commercialActive,
  evmChainOf,
  type CommercialActiveStack,
  type CommercialRegistry,
} from "@/lib/web3/commercial-active";
import { productSvmRpcUrl } from "@/lib/web3/svm-rpc";
import { rpcUrlForChain } from "@/lib/web3/supported-chains";

/**
 * Sole storage upload plan — Turbo service rows, namespace rows, deposit pins.
 * No other module holds a storage URL, token name, gateway or deposit address.
 */

export type {
  StorageNamespaceRow,
  StoragePaymentToken,
  StorageServiceId,
  StorageServiceRow,
};

export {
  allStorageReadGatewayBases,
  bridgeConnectedNamespacesShareService,
  STORAGE_BY_NAMESPACE,
  STORAGE_MAX_SINGLE_REQUEST_BYTES,
  STORAGE_SERVICES,
  STORAGE_SOLANA_DEVNET_NAMESPACE,
  storageNamespaceRow,
  storageServiceRow,
};

export type StorageUploadPlan = {
  serviceId: StorageServiceId;
  paymentToken: StoragePaymentToken;
  uploadBase: string;
  paymentBase: string;
  readGateways: readonly string[];
  maxSingleRequestBytes: number;
  pinnedDepositAddress: string;
  rpcUrl: string;
};

export type StorageUploadPlanCause =
  | "wrong_vm"
  | "unsupported_network"
  | "no_rpc"
  | "no_deposit_token"
  | "missing_pinned_deposit";

export type StorageUploadPlanResult =
  | { ok: true; plan: StorageUploadPlan }
  | { ok: false; cause: StorageUploadPlanCause };

export function storageUploadPlanRefusalMessage(
  cause: StorageUploadPlanCause,
): string {
  switch (cause) {
    case "wrong_vm":
      return "Storage uploads are not available on this network.";
    case "unsupported_network":
      return "Storage uploads are not configured for this network.";
    case "no_rpc":
      return "No RPC is configured for storage uploads on this network.";
    case "no_deposit_token":
      return "Storage deposits are not available for this payment token on this network.";
    case "missing_pinned_deposit":
      return "Storage deposit address is not configured for this network.";
  }
}

function rpcUrlForStack(stack: CommercialActiveStack): string | null {
  if (stack.vm === "svm") {
    return productSvmRpcUrl();
  }
  try {
    return rpcUrlForChain(evmChainOf(stack));
  } catch {
    return null;
  }
}

/**
 * Fail-closed plan for a commercial stack.
 * Never throws — refusals are named causes.
 */
export function planStorageUpload(
  stack: CommercialActiveStack,
  registry: CommercialRegistry = COMMERCIAL_ACTIVE,
): StorageUploadPlanResult {
  const ns = Number(stack.namespace);
  const live = commercialActive(ns, registry);
  if (live == null || live.vm !== stack.vm) {
    return { ok: false, cause: "wrong_vm" };
  }

  const config = STORAGE_BY_NAMESPACE[ns];
  if (!config) {
    return { ok: false, cause: "unsupported_network" };
  }

  const service = STORAGE_SERVICES[config.serviceId];
  const pinned = service.pinnedDepositAddresses[config.paymentToken];
  if (pinned == null || pinned.length === 0) {
    return { ok: false, cause: "no_deposit_token" };
  }

  const rpcUrl = rpcUrlForStack(stack);
  if (rpcUrl == null || rpcUrl.length === 0) {
    return { ok: false, cause: "no_rpc" };
  }

  return {
    ok: true,
    plan: {
      serviceId: service.id,
      paymentToken: config.paymentToken,
      uploadBase: service.uploadBase,
      paymentBase: service.paymentBase,
      readGateways: service.readGateways,
      maxSingleRequestBytes: service.maxSingleRequestBytes,
      pinnedDepositAddress: pinned,
      rpcUrl,
    },
  };
}
